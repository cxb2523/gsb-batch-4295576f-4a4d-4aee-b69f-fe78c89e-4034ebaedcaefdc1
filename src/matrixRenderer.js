/*!
 * PerceptaForge — matrixRenderer.js
 * ----------------------------------------------------------------------------
 * Canvas confusion-matrix heatmap.
 *
 * Hard requirements implemented here:
 *   - every cell colour is normalised by the CURRENT matrix maximum
 *     (t = count / maxCount); when a new matrix raises the max, all colours
 *     are recomputed against the new max, so the max cell stays the deepest;
 *   - class labels are drawn from the same `classes` array as the matrix, so
 *     a class-set change updates rows, columns and labels together;
 *   - whenever the pixel size / DPR / class count / label set changes the
 *     canvas bitmap is re-allocated (`canvas.width = ...`, which also wipes
 *     every old pixel) and the grid geometry + axes are recomputed from
 *     scratch — no stale 3-class pixels can survive a 5-class matrix;
 *   - every frame starts with a full clearRect in CSS pixel space.
 *
 * Browser global: PF.MatrixHeatmap + PF.heatColorAt / PF.normalizeMatrix.
 * Node: require('../src/matrixRenderer.js').
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.MatrixHeatmap = api.MatrixHeatmap;
  root.PF.heatColorAt = api.heatColorAt;
  root.PF.normalizeMatrix = api.normalizeMatrix;
  root.PF.HEAT_RAMP = api.HEAT_RAMP;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  // Light -> deep navy ramp: higher normalised value => darker/deeper colour,
  // matching the acceptance wording ("最大单元格颜色最深，其余按比例变浅").
  var HEAT_RAMP = [
    { t: 0.00, rgb: [233, 241, 250] }, // #e9f1fa
    { t: 0.25, rgb: [176, 205, 238] }, // #b0cdee
    { t: 0.50, rgb: [96, 149, 214] },  // #6095d6
    { t: 0.75, rgb: [33, 96, 178] },   // #2160b2
    { t: 1.00, rgb: [9, 44, 102] }     // #092c66 (deepest)
  ];

  function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

  function lerp(a, b, t) { return a + (b - a) * t; }

  /** Interpolated ramp colour at t in [0,1]; returns {r,g,b,css,luma}. */
  function heatColorAt(t) {
    var x = clamp01(Number(t) || 0);
    var lo = HEAT_RAMP[0], hi = HEAT_RAMP[HEAT_RAMP.length - 1];
    for (var i = 0; i < HEAT_RAMP.length - 1; i++) {
      if (x >= HEAT_RAMP[i].t && x <= HEAT_RAMP[i + 1].t) {
        lo = HEAT_RAMP[i]; hi = HEAT_RAMP[i + 1];
        break;
      }
    }
    var span = (hi.t - lo.t) || 1;
    var k = clamp01((x - lo.t) / span);
    var r = Math.round(lerp(lo.rgb[0], hi.rgb[0], k));
    var g = Math.round(lerp(lo.rgb[1], hi.rgb[1], k));
    var b = Math.round(lerp(lo.rgb[2], hi.rgb[2], k));
    var luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return { r: r, g: g, b: b, luma: luma, css: 'rgb(' + r + ',' + g + ',' + b + ')' };
  }

  /** Normalise a matrix by its own current maximum (all-zero -> all zeros). */
  function normalizeMatrix(matrix, max) {
    var m = matrix || [];
    var mx = max != null ? max : 0;
    if (max == null) {
      for (var i = 0; i < m.length; i++) for (var j = 0; j < m[i].length; j++) {
        if (m[i][j] > mx) mx = m[i][j];
      }
    }
    return m.map(function (row) {
      return row.map(function (v) { return mx > 0 ? (Number(v) || 0) / mx : 0; });
    });
  }

  function currentDpr() {
    try {
      if (typeof window !== 'undefined' && window.devicePixelRatio) return Math.min(2, window.devicePixelRatio || 1);
    } catch (e) { /* ignore */ }
    if (typeof globalThis !== 'undefined' && globalThis.devicePixelRatio) return Math.min(2, globalThis.devicePixelRatio || 1);
    return 1;
  }

  function MatrixHeatmap(canvas, options) {
    var opts = options || {};
    this.canvas = canvas;
    this.ctx = null;
    this.dpr = currentDpr();
    this.cssW = 0;
    this.cssH = 0;
    this._bitmapSig = '';
    this.rebuildCount = 0;   // bitmap re-allocations (size / K / labels changes)
    this.renderCount = 0;
    this.layout = null;
    this.lastState = null;
    this.contextReleased = false;
    this.theme = Object.assign({
      text: '#c9d1d9',
      muted: '#8b949e',
      axis: 'rgba(139,148,158,0.45)',
      surface: 'rgba(255,255,255,0.02)'
    }, opts.theme || {});
  }

  MatrixHeatmap.prototype._getCtx = function () {
    if (!this.ctx) {
      this.ctx = this.canvas.getContext ? this.canvas.getContext('2d') : null;
      this.contextReleased = false;
    }
    return this.ctx;
  };

  /** Drop the cached context reference (called on pause/stop teardown). */
  MatrixHeatmap.prototype.releaseContext = function () {
    this.ctx = null;
    this.contextReleased = true;
  };

  /** Re-acquire after a pause (getContext returns the same browser context). */
  MatrixHeatmap.prototype.acquireContext = function () {
    return this._getCtx();
  };

  MatrixHeatmap.prototype._measure = function () {
    var c = this.canvas;
    var w = c.clientWidth || (c.style && parseFloat(c.style.width)) || c.width || 0;
    var h = c.clientHeight || (c.style && parseFloat(c.style.height)) || c.height || 0;
    if (!w || !h) { // fall back to parent box
      var p = c.parentElement;
      if (p) { w = p.clientWidth || w; h = p.clientHeight || h; }
    }
    return { w: Math.max(0, Math.floor(w)), h: Math.max(0, Math.floor(h)) };
  };

  /**
   * Re-allocate the backing bitmap when the structural signature changes.
   * Assigning canvas.width resets the bitmap AND the context state, which is
   * the guaranteed "no previous-round pixels" rebuild path.
   */
  MatrixHeatmap.prototype._ensureBitmap = function (sig) {
    if (sig === this._bitmapSig) return false;
    var dpr = this.dpr;
    this.canvas.width = Math.max(1, Math.round(this.cssW * dpr));
    this.canvas.height = Math.max(1, Math.round(this.cssH * dpr));
    this._bitmapSig = sig;
    this.rebuildCount++;
    // The context state (transform, styles) is reset by the width assignment;
    // drop any cached reference so the next frame re-gets it if needed.
    this.ctx = null;
    return true;
  };

  MatrixHeatmap.prototype.clear = function () {
    var ctx = this._getCtx();
    if (!ctx) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW || this.canvas.width, this.cssH || this.canvas.height);
  };

  /**
   * Render the heatmap.
   * @param {{classes:string[], matrix:number[][], max?:number}} state
   * @returns {{rebuilt:boolean, empty:boolean, layout:object|null}}
   */
  MatrixHeatmap.prototype.render = function (state) {
    this.renderCount++;
    var s = state || {};
    var classes = Array.isArray(s.classes) ? s.classes : [];
    var matrix = Array.isArray(s.matrix) ? s.matrix : null;
    var K = classes.length;

    var dims = this._measure();
    if (dims.w > 0) this.cssW = dims.w;
    if (dims.h > 0) this.cssH = dims.h;
    this.dpr = currentDpr();

    if (K === 0 || !matrix || matrix.length === 0 || this.cssW < 40 || this.cssH < 40) {
      this.layout = null;
      this.lastState = { K: 0 };
      this.clear();
      return { rebuilt: false, empty: true, layout: null };
    }

    var labelsSig = classes.join('\u0001');
    var sig = this.cssW + 'x' + this.cssH + '@' + this.dpr + '#K' + K + '#L' + labelsSig;
    var rebuilt = this._ensureBitmap(sig);
    var ctx = this._getCtx();
    if (!ctx) return { rebuilt: rebuilt, empty: true, layout: null };

    // Full clear in CSS-pixel space every frame (defence in depth even when the
    // bitmap was not re-allocated).
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssW, this.cssH);

    var max = s.max != null ? s.max : 0;
    if (max <= 0) {
      for (var i0 = 0; i0 < matrix.length; i0++) for (var j0 = 0; j0 < matrix[i0].length; j0++) {
        if (matrix[i0][j0] > max) max = matrix[i0][j0];
      }
    }

    // ---- Geometry (recomputed from scratch on every frame) ----------------
    var M = { left: 80, right: 18, top: 58, bottom: 46 };
    var availW = this.cssW - M.left - M.right;
    var availH = this.cssH - M.top - M.bottom;
    var cell = Math.max(14, Math.floor(Math.min(availW / K, availH / K)));
    var gridW = cell * K;
    var gridH = cell * K;
    var ox = M.left + Math.floor((availW - gridW) / 2);
    var oy = M.top + Math.floor((availH - gridH - 16) / 2); // leave room for colorbar

    var layout = {
      K: K, cell: cell, ox: ox, oy: oy, gridW: gridW, gridH: gridH,
      margin: M, max: max, rebuilt: rebuilt
    };
    this.layout = layout;

    // ---- Axis captions ----------------------------------------------------
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = '600 11px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = this.theme.muted;
    ctx.fillText('预测类别（列） →', ox, 16);

    ctx.save();
    ctx.translate(15, oy + gridH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('真实类别（行）', 0, 0);
    ctx.restore();

    // ---- Column labels (auto-shrunk to fit the cell width) ----------------
    ctx.fillStyle = this.theme.text;
    for (var j = 0; j < K; j++) {
      var cx = ox + j * cell + cell / 2;
      var label = String(classes[j] != null ? classes[j] : 'C' + j);
      var fs = Math.max(8, Math.min(13, Math.round(cell * 0.24)));
      ctx.font = '600 ' + fs + 'px -apple-system, "Segoe UI", Roboto, sans-serif';
      while (fs > 8 && ctx.measureText(label).width > cell - 6) {
        fs--;
        ctx.font = '600 ' + fs + 'px -apple-system, "Segoe UI", Roboto, sans-serif';
      }
      if (ctx.measureText(label).width > cell - 6) label = label.slice(0, Math.max(1, label.length - 1)) + '…';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, cx, oy - 8);
    }

    // ---- Row labels -------------------------------------------------------
    ctx.fillStyle = this.theme.text;
    var rfs = Math.max(9, Math.min(13, Math.round(cell * 0.24)));
    ctx.font = '600 ' + rfs + 'px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (var r = 0; r < K; r++) {
      var ry = oy + r * cell + cell / 2;
      var rlabel = String(classes[r] != null ? classes[r] : 'C' + r);
      ctx.fillText(rlabel, ox - 9, ry);
    }

    // ---- Cells: colour = count / current max ------------------------------
    var gap = cell >= 26 ? 2 : 1;
    for (var i = 0; i < K; i++) {
      for (var c = 0; c < K; c++) {
        var v = Number(matrix[i][c]) || 0;
        var t = max > 0 ? v / max : 0;
        var col = heatColorAt(t);
        var x = ox + c * cell + gap / 2;
        var y = oy + i * cell + gap / 2;
        var size = cell - gap;
        ctx.fillStyle = col.css;
        ctx.fillRect(x, y, size, size);

        // Count label with contrast-aware ink.
        var txt = String(v);
        var cfs = Math.max(9, Math.min(16, Math.round(cell * 0.30)));
        ctx.font = '700 ' + cfs + 'px "Segoe UI", -apple-system, Roboto, sans-serif';
        while (cfs > 8 && ctx.measureText(txt).width > size - 6) {
          cfs--;
          ctx.font = '700 ' + cfs + 'px "Segoe UI", -apple-system, Roboto, sans-serif';
        }
        ctx.fillStyle = col.luma < 150 ? '#ffffff' : '#0b1a30';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, x + size / 2, y + size / 2 + 0.5);
      }
    }

    // ---- Grid frame -------------------------------------------------------
    ctx.strokeStyle = this.theme.axis;
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, gridW - 1, gridH - 1);

    // ---- Normalisation colour bar (0 .. current max) ----------------------
    var barW = Math.min(gridW, 300);
    var barX = ox + (gridW - barW) / 2;
    var barY = oy + gridH + 12;
    var barH = 10;
    var grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
    for (var s2 = 0; s2 < HEAT_RAMP.length; s2++) {
      grad.addColorStop(HEAT_RAMP[s2].t, heatColorAt(HEAT_RAMP[s2].t).css);
    }
    ctx.fillStyle = grad;
    ctx.fillRect(barX, barY, barW, barH);
    ctx.strokeStyle = this.theme.axis;
    ctx.strokeRect(barX + 0.5, barY + 0.5, barW - 1, barH - 1);
    ctx.fillStyle = this.theme.muted;
    ctx.font = '10px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText('0', barX, barY + barH + 3);
    ctx.textAlign = 'right';
    ctx.fillText('max=' + max, barX + barW, barY + barH + 3);

    this.lastState = { K: K, max: max, classes: classes.slice() };
    return { rebuilt: rebuilt, empty: false, layout: layout };
  };

  return {
    MatrixHeatmap: MatrixHeatmap,
    create: function (canvas, options) { return new MatrixHeatmap(canvas, options); },
    heatColorAt: heatColorAt,
    normalizeMatrix: normalizeMatrix,
    HEAT_RAMP: HEAT_RAMP
  };
});
