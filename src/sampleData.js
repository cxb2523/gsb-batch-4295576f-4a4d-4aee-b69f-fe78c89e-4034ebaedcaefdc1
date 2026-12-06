/*!
 * PerceptaForge — sampleData.js
 * ----------------------------------------------------------------------------
 * Deterministic, dependency-free sample image-classification stream model.
 *
 * The same generator is used by:
 *   - the in-page built-in data source (works from file:// with no server),
 *   - `tools/sample_generator.js` (Node CLI / local NDJSON stream server),
 *   - `tools/sample_generator.py` (Python generator/stream server, same schema),
 *   - `tests/renderer.test.js`.
 *
 * Wire schema (one JSON object per line / per emitted record):
 *   {
 *     v: 1,
 *     type: 'metric' | 'reset' | 'done',
 *     seq: number,            // global push sequence (unique, monotonic)
 *     session: number,        // training session id (increments on class-set change)
 *     round: number,          // training round / epoch inside the session (1-based)
 *     micro: number,          // micro-update index inside the round (0..burst-1)
 *     burst: number,          // total micro-updates per round
 *     loss: number,           // loss for this micro-update (curve uses the latest)
 *     accuracy: number,        // validation accuracy in [0,1]
 *     classes: string[],      // class labels; length === confusion.length
 *     confusion: number[][],  // KxK counts; rows = true class, cols = predicted
 *     total: number           // sum(confusion)
 *   }
 * A `reset` record precedes a class-set change and carries the new `classes`.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.SampleData = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var SCHEMA_VERSION = 1;

  var CLASS_SETS = {
    three: ['cat', 'dog', 'bird'],
    four: ['cat', 'dog', 'bird', 'fish'],
    five: ['cat', 'dog', 'bird', 'fish', 'rabbit'],
    digits: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven']
  };

  /** Deterministic PRNG (mulberry32) so every run with the same seed is identical. */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function round3(v) { return Math.round(v * 1000) / 1000; }

  /**
   * Build the final (round-level) confusion matrix for one training round.
   * The matrix is analytic + deterministic noise: diagonal dominance grows with
   * the learning curve, and off-diagonal mass leaks toward "similar" classes.
   */
  function buildRoundMatrix(rng, classes, round, epochTotal, accTarget) {
    var K = classes.length;
    var T = 160 + Math.min(round, epochTotal) * 6; // evaluation predictions this round
    var matrix = [];
    var allocated = 0;
    var rowTotals = [];
    // Balanced class support with a tiny deterministic imbalance.
    for (var i = 0; i < K; i++) {
      var base = Math.floor(T / K);
      var rem = T - base * K;
      var rt = base + (i < rem ? 1 : 0) + Math.round((rng() - 0.5) * 2);
      rt = Math.max(8, rt);
      rowTotals.push(rt);
      allocated += rt;
    }
    // Normalise row totals so the matrix sums to exactly T.
    var diff = T - allocated;
    rowTotals[0] = Math.max(8, rowTotals[0] + diff);

    for (var r = 0; r < K; r++) {
      var row = new Array(K).fill(0);
      // Per-class recall drifts around the global accuracy with stable bias.
      var bias = (rng() - 0.5) * 0.18 + (r === r % K ? 0.02 : 0);
      var recall = clamp(accTarget + bias + (rng() - 0.5) * 0.03, 0.04, 0.995);
      var correct = Math.round(rowTotals[r] * recall);
      row[r] = correct;
      var remaining = rowTotals[r] - correct;
      // Distribute the errors over off-diagonal cells with a fixed affinity
      // pattern (adjacent indices are "more confusable").
      var weights = [];
      var wsum = 0;
      for (var c = 0; c < K; c++) {
        if (c === r) { weights.push(0); continue; }
        var dist = Math.abs(c - r);
        var w = 1 / (1 + dist * 1.6) * (0.7 + rng() * 0.6);
        weights.push(w);
        wsum += w;
      }
      var assigned = 0;
      for (var c2 = 0; c2 < K; c2++) {
        if (c2 === r) continue;
        var share = c2 === K - 1 || weights[c2] === 0 ? 0 : Math.floor(remaining * weights[c2] / wsum);
        row[c2] = share;
        assigned += share;
      }
      // Hand rounding remainder to the strongest off-diagonal cell.
      var left = remaining - assigned;
      if (left > 0) {
        var best = -1, bestW = -1;
        for (var c3 = 0; c3 < K; c3++) {
          if (c3 !== r && weights[c3] > bestW) { bestW = weights[c3]; best = c3; }
        }
        if (best >= 0) row[best] += left;
      }
      matrix.push(row);
    }
    return matrix;
  }

  function matrixTotal(m) {
    var s = 0;
    for (var i = 0; i < m.length; i++) for (var j = 0; j < m[i].length; j++) s += m[i][j];
    return s;
  }

  /**
   * Generate the complete deterministic record list.
   *
   * options:
   *   seed        number   default 20261207
   *   scenario    'fixed' (default, one class set) | 'class-change' (3 -> 5)
   *   classes     string[] override for the fixed scenario
   *   epochs      number   total rounds for the fixed scenario (default 36)
   *   burst       number   micro-updates per round (default 10; high-frequency push)
   *   changeAfter number   rounds of the first session in class-change (default 8)
   */
  function generateRecords(options) {
    var opts = options || {};
    var seed = opts.seed != null ? opts.seed : 20261207;
    var scenario = opts.scenario === 'class-change' ? 'class-change' : 'fixed';
    var epochs = Math.max(1, opts.epochs || 36);
    var burst = Math.max(1, opts.burst || 10);
    var changeAfter = Math.max(1, Math.min(opts.changeAfter || 8, epochs - 1));
    var rng = mulberry32(seed);
    var seq = 0;
    var records = [];

    function push(rec) {
      rec.v = SCHEMA_VERSION;
      rec.seq = seq++;
      records.push(rec);
      return rec;
    }

    function runSession(session, classes, roundCount, prevLoss, prevAcc) {
      var K = classes.length;
      var startLoss = prevLoss != null ? prevLoss : Math.log(K) + 0.75;
      var startAcc = prevAcc != null ? prevAcc : clamp(0.22 + (K === 3 ? 0.1 : 0), 0, 0.5);
      var lossCarry = startLoss;
      var accCarry = startAcc;

      for (var r = 1; r <= roundCount; r++) {
        // Learning curves: exponential loss decay / accuracy rise with seeded jitter.
        var accTarget = clamp(
          0.30 + 0.66 * (1 - Math.exp(-r / 8.5)) + (rng() - 0.5) * 0.02,
          0.05, 0.985
        );
        var lossTarget = Math.max(0.08,
          (Math.log(K) + 0.55) * Math.exp(-r / 7.5) + 0.10 + (rng() - 0.5) * 0.03
        );
        var finalMatrix = buildRoundMatrix(rng, classes, r, roundCount, accTarget);

        for (var m = 0; m < burst; m++) {
          var f = (m + 1) / burst;
          var ease = 1 - Math.pow(1 - f, 2); // fast early refinement
          var confusion;
          if (m === burst - 1) {
            confusion = finalMatrix.map(function (row) { return row.slice(); });
          } else {
            confusion = finalMatrix.map(function (row) {
              return row.map(function (v) { return Math.floor(v * f); });
            });
          }
          var loss = round3(lossCarry + (lossTarget - lossCarry) * ease + (rng() - 0.5) * 0.004);
          var accuracy = round3(clamp(accCarry + (accTarget - accCarry) * ease, 0, 1));
          push({
            type: 'metric',
            session: session,
            round: r,
            micro: m,
            burst: burst,
            loss: loss,
            accuracy: accuracy,
            classes: classes.slice(),
            confusion: confusion,
            total: matrixTotal(confusion)
          });
        }
        lossCarry = lossTarget;
        accCarry = accTarget;
      }
      return { loss: lossCarry, accuracy: accCarry };
    }

    if (scenario === 'class-change') {
      var first = CLASS_SETS.three;
      runSession(0, first, changeAfter, null, null);
      push({
        type: 'reset',
        session: 1,
        round: 1,
        reason: 'class-set-changed',
        classes: CLASS_SETS.five.slice(),
        previousClasses: first.slice()
      });
      // A new class set is a new training session: curves restart at round 1.
      runSession(1, CLASS_SETS.five, Math.max(1, epochs - changeAfter), null, null);
    } else {
      var classes = (opts.classes && opts.classes.length ? opts.classes : CLASS_SETS.four).slice();
      runSession(0, classes, epochs, null, null);
    }

    push({ type: 'done', session: scenario === 'class-change' ? 1 : 0, reason: 'generator-complete' });
    return records;
  }

  /**
   * Delay (ms) before emitting `next` after `prev`, encoding the burst rhythm:
   * a long gap between rounds, a tight cluster of micro-updates inside a round,
   * and a noticeable pause around a class-set reset.
   */
  function scheduleDelay(prev, next, opts) {
    var o = opts || {};
    var roundGap = o.roundGapMs != null ? o.roundGapMs : 420;
    var microGap = o.microMs != null ? o.microMs : 6;
    var resetGap = o.resetGapMs != null ? o.resetGapMs : 800;
    if (!next) return 0;
    if (next.type === 'reset') return resetGap;
    if (prev && prev.type === 'reset') return resetGap;
    if (next.type === 'done') return 0;
    if (next.micro === 0) {
      // First micro of a new round: the round gap (unless it is the very first record).
      return prev && prev.type === 'metric' && prev.round === next.round ? microGap : roundGap;
    }
    return microGap;
  }

  /**
   * In-page timed source. Implements the same small source interface as the
   * network/replay adapters in metricsStream.js:
   *   start(emit, onEnd) | pause() | resume() | stop() | timerCount()
   * The optional `bag` is a TimerBag from metricsStream so the monitor can
   * account for / clear every pending timer in one place.
   */
  function createBuiltinSource(options) {
    var opts = options || {};
    var records = generateRecords(opts);
    var bag = opts.bag || null;
    var timer = null;
    var index = 0;
    var stopped = false;
    var paused = false;
    var emitFn = null, endFn = null;

    function setTimer(fn, ms) {
      if (bag) { timer = bag.set(function () { timer = null; fn(); }, ms); }
      else { timer = setTimeout(function () { timer = null; fn(); }, ms); }
    }
    function clearTimer() {
      if (timer == null) return;
      if (bag) bag.clear(timer);
      else clearTimeout(timer);
      timer = null;
    }
    function tick() {
      if (stopped || paused) return;
      if (index >= records.length) { if (endFn) endFn('complete'); return; }
      var rec = records[index++];
      if (emitFn) emitFn(rec);
      if (index >= records.length) { if (endFn) endFn('complete'); return; }
      var delay = scheduleDelay(records[index - 1], records[index], opts);
      setTimer(tick, delay);
    }

    return {
      kind: 'builtin',
      start: function (emit, onEnd) {
        emitFn = emit; endFn = onEnd;
        stopped = false; paused = false; index = 0;
        setTimer(tick, opts.initialDelayMs != null ? opts.initialDelayMs : 250);
      },
      pause: function () { paused = true; clearTimer(); },
      resume: function () {
        if (stopped || !paused) return;
        paused = false;
        setTimer(tick, 0);
      },
      stop: function () { stopped = true; paused = false; clearTimer(); },
      timerCount: function () { return timer != null ? 1 : 0; },
      recordCount: records.length
    };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    CLASS_SETS: CLASS_SETS,
    mulberry32: mulberry32,
    generateRecords: generateRecords,
    buildRoundMatrix: buildRoundMatrix,
    scheduleDelay: scheduleDelay,
    createBuiltinSource: createBuiltinSource
  };
});
