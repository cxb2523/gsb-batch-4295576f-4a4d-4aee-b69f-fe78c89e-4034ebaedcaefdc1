/*!
 * PerceptaForge — curveChart.js
 * ----------------------------------------------------------------------------
 * Canvas line chart for the recent-N window of rounds.
 *
 *  - left Y axis : loss  (warm red, zero-based nice domain)
 *  - right Y axis: accuracy (green, zoomed nice domain within [0,1])
 *  - X axis      : categorical ticks built by metricsStore.buildCategoryAxis
 *                  from the REMAINING visible points only, so after eviction
 *                  the tick labels always match the points actually drawn.
 *  - The whole plot (margins, scales, ticks, paths) is rebuilt every frame
 *    from the current point list; the backing bitmap is re-allocated when
 *    size/DPR changes, and the full canvas is cleared before painting.
 *
 * Browser global: PF.CurveChart. Node: require('../src/curveChart.js').
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.CurveChart = api.CurveChart;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var COLOR_LOSS = '#ff6b6b';
  var COLOR_LOSS_SOFT = 'rgba(255,107,107,0.18)';
  var COLOR_ACC = '#3fb950';
  var GRID = 'rgba(139,148,158,0.16)';
  var AXIS = 'rgba(139,148,158,0.5)';
  var MUTED = '#8b949e';

  function currentDpr() {
    try {
      if (typeof window !== 'undefined' && window.devicePixelRatio) return Math.min(2, window.devicePixelRatio || 1);
    } catch (e) { /* noop */ }
    if (typeof globalThis !== 'undefined' && globalThis.devicePixelRatio) return Math.min(2, globalThis.devicePixelRatio || 1);
    return 1;
  }

  /** Round a raw step up to a readable 1/2/5 * 10^n value. */
  function niceStep(raw) {
    if (!(raw > 0) || !isFinite(raw)) return 1;
    var pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / pow;
    var step;
    if (n <= 1) step = 1;
    else if (n <= 2) step = 2;
    else if (n <= 5) step = 5;
    else step = 10;
    return step * pow;
  }

  function niceTicks(min, max, targetCount) {
    var span = max - min;
    var step = niceStep(span / Math.max(1, targetCount - 1));
    var start = Math.ceil(min / step) * step;
    var ticks = [];
    for (var v = start; v <= max + step * 1e-6; v += step) {
      ticks.push(Math.round(v / step) * step);
      if (ticks.length > 12) break;
    }
    return { ticks: ticks, step: step };
  }

  function formatNum(v) {
    if (Math.abs(v) >= 10) return v.toFixed(1);
    if (Math.abs(v) >= 1) return v.toFixed(2);
    return v.toFixed(3);
  }

  /** Loss domain anchored at 0 with a rounded-up ceiling. */
  function niceDomainZero(values) {
    var mx = 0.5;
    for (var i = 0; i < values.length; i++) {
      if (isFinite(values[i]) && values[i] > mx) mx = values[i];
    }
    var step = niceStep(mx / 4);
    var max = Math.ceil(mx / step) * step;
    if (max < step) max = step;
    return { min: 0, max: max };
  }

  /** Accuracy domain: padded, quantised to 0.05, always within [0,1]. */
  function niceAccuracy(values) {
    var lo = 1, hi = 0;
    for (var i = 0; i < values.length; i++) {
      var v = Number(values[i]);
      if (!isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi < lo) { lo = 0; hi = 1; }
    var span = Math.max(0.2, hi - lo);
    var min = Math.max(0, Math.floor((lo - span * 0.15) * 20) / 20);
    var max = Math.min(1, Math.ceil((hi + span * 0.15) * 20) / 20);
    if (max - min < 0.2) {
      var c = (min + max) / 2;
      min = Math.max(0, c - 0.1);
      max = Math.min(1, c + 0.1);
    }
    return { min: min, max: max };
  }

  function CurveChart(canvas, options) {
    var opts = options || {};
    this.canvas = canvas;
    this.ctx = null;
    this.dpr = currentDpr();
    this.cssW = 0;
    this.cssH = 0;
    this._bitmapSig = '';
    this._axisSig = '';
    this.rebuildCount = 0;   // backing bitmap re-allocations (size/DPR)
    this.axisRebuildCount = 0; // axis layout rebuilds (visible sequence / N / width)
    this.renderCount = 0;
    this.layout = null;
    this.lastTicks = [];
    this.lastTickRounds = [];
    this.contextReleased = false;
    var rootRef = (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
    this.axisBuilder = opts.axisBuilder || (rootRef.PF && rootRef.PF.MetricsStore ? rootRef.PF.MetricsStore.buildCategoryAxis : null);
  }

  CurveChart.prototype._getCtx = function () {
    if (!this.ctx) {
      this.ctx = this.canvas.getContext ? this.canvas.getContext('2d') : null;
      this.contextReleased = false;
    }
    return this.ctx;
  };
  CurveChart.prototype.releaseContext = function () { this.ctx = null; this.contextReleased = true; };
  CurveChart.prototype.acquireContext = function () { return this._getCtx(); };

  CurveChart.prototype._measure = function () {
    var c = this.canvas;
    var w = c.clientWidth || (c.style && parseFloat(c.style.width)) || c.width || 0;
    var h = c.clientHeight || (c.style && parseFloat(c.style.height)) || c.height || 0;
    if (!w || !h) {
      var p = c.parentElement;
      if (p) { w = p.clientWidth || w; h = p.clientHeight || h; }
    }
    return { w: Math.max(0, Math.floor(w)), h: Math.max(0, Math.floor(h)) };
  };

  CurveChart.prototype._ensureBitmap = function (sig) {
    if (sig === this._bitmapSig) return false;
    this.canvas.width = Math.max(1, Math.round(this.cssW * this.dpr));
    this.canvas.height = Math.max(1, Math.round(this.cssH * this.dpr));
    this._bitmapSig = sig;
    this.rebuildCount++;
    this.ctx = null; // width reset invalidates cached state reference assumptions
    return true;
  };

  CurveChart.prototype.clear = function () {
    var ctx = this._getCtx();
    if (!ctx) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW || this.canvas.width, this.cssH || this.canvas.height);
  };

  /** Paint one polyline (and optional area fill) from point values. */
  function paintSeries(ctx, pts, key, xAt, yAt, style, baselineY) {
    var n = pts.length;
    if (n === 0) return;
    if (style.area) {
      ctx.beginPath();
      ctx.moveTo(xAt(0), baselineY);
      ctx.lineTo(xAt(0), yAt(pts[0][key]));
      for (var i = 1; i < n; i++) ctx.lineTo(xAt(i), yAt(pts[i][key]));
      ctx.lineTo(xAt(n - 1), baselineY);
      ctx.closePath();
      ctx.fillStyle = style.soft;
      ctx.fill();
    }
    ctx.beginPath();
    for (var k = 0; k < n; k++) {
      var px = xAt(k), py = yAt(pts[k][key]);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width || 2.2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (style.dash) ctx.setLineDash(style.dash);
    ctx.stroke();
    ctx.setLineDash([]);

    // Point markers (small; latest gets a halo).
    for (var m = 0; m < n; m++) {
      var mx = xAt(m), my = yAt(pts[m][key]);
      var isLast = m === n - 1;
      ctx.beginPath();
      ctx.arc(mx, my, isLast ? 4 : 2.2, 0, Math.PI * 2);
      ctx.fillStyle = style.color;
      ctx.fill();
      if (!isLast) {
        ctx.beginPath();
        ctx.arc(mx, my, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = '#0d1117';
        ctx.fill();
      }
    }
  }

  function paintChip(ctx, text, x, y, color, bounds) {
    var label = String(text);
    ctx.font = '700 10px -apple-system, "Segoe UI", Roboto, sans-serif';
    var tw = ctx.measureText(label).width;
    var bw = tw + 10, bh = 16;
    var bx = x - bw / 2;
    var by = y - bh - 8;
    // Keep chips inside the plot horizontally.
    if (bx < bounds.x0) bx = bounds.x0 + 2;
    if (bx + bw > bounds.x0 + bounds.pw) bx = bounds.x0 + bounds.pw - bw - 2;
    if (by < bounds.y0) by = y + 10; // flip below the point near the top
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(bx, by, bw, bh, 4); } else { ctx.rect(bx, by, bw, bh); }
    ctx.fillStyle = 'rgba(13,17,23,0.82)';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + bw / 2, by + bh / 2 + 0.5);
  }

  /**
   * Render the current window.
   * @param {Array<{round:number,loss:number,accuracy:number}>} points
   * @param {number} [windowN]
   */
  CurveChart.prototype.render = function (points, windowN) {
    this.renderCount++;
    var pts = Array.isArray(points) ? points : [];
    var dims = this._measure();
    if (dims.w > 0) this.cssW = dims.w;
    if (dims.h > 0) this.cssH = dims.h;
    this.dpr = currentDpr();

    var n = pts.length;
    var roundSig = pts.map(function (p) { return p.round; }).join(',') + '#N' + (windowN || '?');
    var bitmapSig = this.cssW + 'x' + this.cssH + '@' + this.dpr;
    var bitmapRebuilt = this._ensureBitmap(bitmapSig);
    var axisSig = roundSig + '@' + this.cssW;
    if (axisSig !== this._axisSig) { this._axisSig = axisSig; this.axisRebuildCount++; }

    var ctx = this._getCtx();
    if (!ctx) return { rebuilt: bitmapRebuilt, empty: true };

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);

    var M = { left: 58, right: 56, top: 28, bottom: 40 };
    var pw = Math.max(10, this.cssW - M.left - M.right);
    var ph = Math.max(10, this.cssH - M.top - M.bottom);
    var x0 = M.left, y0 = M.top;

    var lossVals = pts.map(function (p) { return p.loss; });
    var accVals = pts.map(function (p) { return p.accuracy; });
    var lDomain = niceDomainZero(lossVals);
    var aDomain = niceAccuracy(accVals);
    var lTicks = niceTicks(lDomain.min, lDomain.max, 5);
    var aTicks = niceTicks(aDomain.min, aDomain.max, 4);

    var axis = this.axisBuilder
      ? this.axisBuilder(pts, { maxTicks: Math.max(3, Math.min(8, Math.floor(pw / 72))) })
      : { ticks: [], xForIndex: function (i) { return n <= 1 ? 0.5 : i / (n - 1); } };

    function xAt(i) { return x0 + axis.xForIndex(i) * pw; }
    function yLoss(v) { return y0 + ph - ((v - lDomain.min) / ((lDomain.max - lDomain.min) || 1)) * ph; }
    function yAcc(v) { return y0 + ph - ((v - aDomain.min) / ((aDomain.max - aDomain.min) || 1)) * ph; }
    var baselineY = y0 + ph;

    this.layout = {
      margin: M, plotW: pw, plotH: ph,
      lossDomain: lDomain, accDomain: aDomain,
      lossTicks: lTicks.ticks, accTicks: aTicks.ticks, ticks: axis.ticks
    };
    this.lastTicks = axis.ticks.map(function (t) { return t.label; });
    this.lastTickRounds = axis.ticks.map(function (t) { return t.round; });

    // Grid + left loss labels.
    ctx.lineWidth = 1;
    ctx.font = '10px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textBaseline = 'middle';
    for (var li = 0; li < lTicks.ticks.length; li++) {
      var lv = lTicks.ticks[li];
      var ly = yLoss(lv);
      ctx.strokeStyle = GRID;
      ctx.beginPath(); ctx.moveTo(x0, ly + 0.5); ctx.lineTo(x0 + pw, ly + 0.5); ctx.stroke();
      ctx.fillStyle = COLOR_LOSS;
      ctx.textAlign = 'right';
      ctx.fillText(formatNum(lv), x0 - 8, ly);
    }
    // Right accuracy labels.
    for (var ai = 0; ai < aTicks.ticks.length; ai++) {
      var av = aTicks.ticks[ai];
      var ay = yAcc(av);
      ctx.fillStyle = COLOR_ACC;
      ctx.textAlign = 'left';
      ctx.fillText(av.toFixed(2), x0 + pw + 8, ay);
    }

    // Frame.
    ctx.strokeStyle = AXIS;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, pw - 1, ph - 1);

    // Axis titles.
    ctx.font = '700 11px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'left';
    ctx.fillStyle = COLOR_LOSS;
    ctx.fillText('Loss（左轴）', x0, y0 - 8);
    ctx.textAlign = 'right';
    ctx.fillStyle = COLOR_ACC;
    ctx.fillText('Accuracy（右轴）', x0 + pw, y0 - 8);

    // X ticks from the remaining points.
    ctx.fillStyle = MUTED;
    ctx.font = '11px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var ti = 0; ti < axis.ticks.length; ti++) {
      var tk = axis.ticks[ti];
      var tx = xAt(tk.index);
      ctx.strokeStyle = AXIS;
      ctx.beginPath(); ctx.moveTo(tx + 0.5, y0 + ph); ctx.lineTo(tx + 0.5, y0 + ph + 4); ctx.stroke();
      ctx.fillText(tk.label, tx, y0 + ph + 8);
    }
    ctx.font = '10px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.fillText('训练轮次 · 最近 ' + (windowN || n) + ' 轮窗口（刻度随剩余点）', x0 + pw / 2, this.cssH - 8);

    if (n === 0) {
      // The HTML overlay (#curveEmpty) owns the empty-state message; the axes
      // and grid above are still painted so the panel never looks broken.
      return { rebuilt: bitmapRebuilt, empty: true };
    }

    paintSeries(ctx, pts, 'loss', xAt, yLoss, {
      color: COLOR_LOSS, soft: COLOR_LOSS_SOFT, area: true, width: 2.4
    }, baselineY);
    paintSeries(ctx, pts, 'accuracy', xAt, yAcc, {
      color: COLOR_ACC, soft: 'rgba(63,185,80,0.10)', area: false, width: 2.4, dash: [5, 3]
    }, baselineY);

    var last = pts[n - 1];
    paintChip(ctx, formatNum(last.loss), xAt(n - 1), yLoss(last.loss), COLOR_LOSS, { x0: x0, y0: y0, pw: pw, ph: ph });
    paintChip(ctx, last.accuracy.toFixed(3), xAt(n - 1), yAcc(last.accuracy), COLOR_ACC, { x0: x0, y0: y0, pw: pw, ph: ph });

    return { rebuilt: bitmapRebuilt, empty: false, ticks: axis.ticks };
  };

  return {
    CurveChart: CurveChart,
    create: function (canvas, options) { return new CurveChart(canvas, options); },
    niceStep: niceStep,
    niceDomainZero: niceDomainZero,
    niceAccuracy: niceAccuracy,
    COLOR_LOSS: COLOR_LOSS,
    COLOR_ACC: COLOR_ACC
  };
});
