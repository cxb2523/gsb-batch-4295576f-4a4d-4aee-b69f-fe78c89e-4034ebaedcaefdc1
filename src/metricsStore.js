/*!
 * PerceptaForge — metricsStore.js
 * ----------------------------------------------------------------------------
 * Framework-free, DOM-free state model for the training monitor.
 *
 * Responsibilities:
 *   - ingest metric / reset / done records from any source (network, JSONL
 *     replay, in-page generator, or test harness),
 *   - keep the latest KxK confusion matrix and the current class labels,
 *   - keep at most `windowN` distinct rounds of loss/accuracy points,
 *     upserting high-frequency micro-updates of the same round,
 *   - derive x-axis ticks strictly from the *remaining* visible points so
 *     evicted rounds can never leave stale ticks behind.
 *
 * Works in the browser (global `PF.MetricsStore`) and in Node (`require`).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.MetricsStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  function clampInt(v, lo, hi, fallback) {
    var n = Math.floor(Number(v));
    if (!isFinite(n)) n = fallback;
    if (n < lo) n = lo;
    if (n > hi) n = hi;
    return n;
  }

  function zeros(k) {
    var m = new Array(k);
    for (var i = 0; i < k; i++) m[i] = new Array(k).fill(0);
    return m;
  }

  /**
   * Windowed metric store.
   * @param {object} [options]
   * @param {number} [options.windowN=12] max number of rounds retained
   */
  function MetricsStore(options) {
    var opts = options || {};
    this.windowN = clampInt(opts.windowN, 1, 500, 12);
    this.classes = [];          // current labels, length K
    this.matrix = null;         // latest KxK counts (rows=true, cols=pred)
    this.maxCount = 0;          // max cell of the CURRENT matrix (normalisation base)
    this.points = [];           // visible curve points, already windowed (oldest first)
    this.session = 0;
    this.resetCount = 0;
    this.totalRecords = 0;
    this._roundIndex = Object.create(null); // round -> index in this.points
  }

  MetricsStore.prototype.setWindowN = function (n) {
    this.windowN = clampInt(n, 1, 500, this.windowN);
    this._evict();
    return this.windowN;
  };

  /** Drop oldest points until at most windowN remain; rebuild the round index. */
  MetricsStore.prototype._evict = function () {
    var overflow = this.points.length - this.windowN;
    if (overflow > 0) this.points.splice(0, overflow);
    this._roundIndex = Object.create(null);
    for (var i = 0; i < this.points.length; i++) {
      this._roundIndex[this.points[i].round] = i;
    }
  };

  /** Clear everything (used by explicit restart / class-set reset). */
  MetricsStore.prototype.clear = function () {
    this.classes = [];
    this.matrix = null;
    this.maxCount = 0;
    this.points = [];
    this._roundIndex = Object.create(null);
  };

  /** Start a fresh session with a known class set (canvas geometry rebuilds). */
  MetricsStore.prototype.resetSession = function (classes, session) {
    this.classes = (classes || []).slice();
    var k = this.classes.length;
    this.matrix = k ? zeros(k) : null;
    this.maxCount = 0;
    this.points = [];
    this._roundIndex = Object.create(null);
    this.resetCount++;
    if (session != null) this.session = session;
    return this;
  };

  MetricsStore.prototype._syncMatrix = function (rec) {
    var incoming = Array.isArray(rec.confusion) ? rec.confusion : null;
    var k = Array.isArray(rec.classes) ? rec.classes.length : (incoming ? incoming.length : 0);

    // Class count / label set change -> rebuild matrix state from scratch.
    if (k !== this.classes.length || (rec.classes && rec.classes.some(function (c, i) {
      return this.classes[i] !== c;
    }, this))) {
      this.classes = rec.classes ? rec.classes.slice() : new Array(k).fill('');
      this.matrix = k ? zeros(k) : null;
      this.points = [];
      this._roundIndex = Object.create(null);
      this.resetCount++;
    }

    if (incoming) {
      // Defensive copy + shape normalisation so a malformed frame cannot throw.
      this.matrix = incoming.map(function (row) {
        var out = new Array(k);
        for (var j = 0; j < k; j++) {
          var v = Number(row && row[j]);
          out[j] = isFinite(v) && v >= 0 ? Math.floor(v) : 0;
        }
        return out;
      });
      var mx = 0;
      for (var i = 0; i < k; i++) {
        for (var j = 0; j < k; j++) if (this.matrix[i][j] > mx) mx = this.matrix[i][j];
      }
      this.maxCount = mx;
    }
  };

  /**
   * Ingest one decoded record.
   * @returns {string} 'reset' | 'metric' | 'done' | 'ignored'
   */
  MetricsStore.prototype.ingest = function (rec) {
    if (!rec || typeof rec !== 'object') return 'ignored';
    this.totalRecords++;

    if (rec.type === 'reset') {
      this.resetSession(rec.classes || [], rec.session);
      return 'reset';
    }
    if (rec.type === 'done') return 'done';
    if (rec.type && rec.type !== 'metric') return 'ignored';

    this._syncMatrix(rec);

    var round = Math.floor(Number(rec.round));
    if (!isFinite(round) || round < 1) round = this.points.length + 1;
    var point = {
      round: round,
      loss: Number(rec.loss),
      accuracy: Number(rec.accuracy),
      seq: rec.seq != null ? rec.seq : this.totalRecords,
      micro: rec.micro || 0
    };
    if (!isFinite(point.loss)) point.loss = 0;
    if (!isFinite(point.accuracy)) point.accuracy = 0;

    var idx = this._roundIndex[round];
    if (idx != null && this.points[idx] && this.points[idx].round === round) {
      // High-frequency micro-update of the same round: latest wins.
      this.points[idx] = point;
    } else {
      this._roundIndex[round] = this.points.length;
      this.points.push(point);
      this._evict();
    }
    return 'metric';
  };

  /** The exact points the curve must draw (already windowed). */
  MetricsStore.prototype.visiblePoints = function () {
    return this.points;
  };

  MetricsStore.prototype.classCount = function () {
    return this.classes.length;
  };

  /**
   * Build the categorical x-axis for the visible points.
   * Positions are equal-spaced over the REMAINING points (so spacing and ticks
   * can never describe evicted rounds). Tick indices are chosen evenly across
   * the remaining points and always include both ends when possible.
   *
   * @param {Array} points visible points (each with a numeric `round`)
   * @param {object} [opts]
   * @param {number} [opts.maxTicks=6]
   * @returns {{count:number, xForIndex:function(number):number, ticks:Array<{index:number,label:string,x:number,round:number}>}}
   */
  function buildCategoryAxis(points, opts) {
    var o = opts || {};
    var maxTicks = Math.max(1, o.maxTicks || 6);
    var n = points ? points.length : 0;
    function xForIndex(i) {
      if (n <= 1) return 0.5;
      return i / (n - 1);
    }
    if (n === 0) return { count: 0, xForIndex: xForIndex, ticks: [] };

    var target = Math.min(maxTicks, n);
    var indices = [];
    if (target === 1) {
      indices.push(0);
    } else {
      for (var t = 0; t < target; t++) {
        var idx = Math.round((t * (n - 1)) / (target - 1));
        if (indices.indexOf(idx) === -1) indices.push(idx);
      }
      indices.sort(function (a, b) { return a - b; });
    }
    var ticks = indices.map(function (i) {
      var p = points[i];
      return { index: i, round: p.round, label: String(p.round), x: xForIndex(i) };
    });
    return { count: n, xForIndex: xForIndex, ticks: ticks };
  }

  /** Nice "rounded" axis domain (used by the curve chart). */
  function niceDomain(values, opts) {
    var o = opts || {};
    var includeZero = !!o.includeZero;
    var pad = o.pad != null ? o.pad : 0.05;
    var lo = Infinity, hi = -Infinity;
    for (var i = 0; i < values.length; i++) {
      var v = Number(values[i]);
      if (!isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (includeZero) lo = Math.min(lo, 0);
    var span = hi - lo;
    if (span <= 1e-9) {
      lo = includeZero ? 0 : lo - 0.5;
      hi = includeZero ? Math.max(1, hi + 0.5) : hi + 0.5;
      span = hi - lo;
    }
    lo -= span * pad;
    hi += span * pad;
    if (includeZero) lo = Math.max(0, lo);
    return { min: lo, max: hi };
  }

  return {
    MetricsStore: MetricsStore,
    create: function (options) { return new MetricsStore(options); },
    buildCategoryAxis: buildCategoryAxis,
    niceDomain: niceDomain,
    clampInt: clampInt
  };
});
