/*!
 * PerceptaForge — renderer.test.js
 * ----------------------------------------------------------------------------
 * Dependency-free Node test suite for the training monitor core.
 * Run:  node --test tests/        (or: npm test)
 *
 * Covers acceptance logic that is deterministic without a browser:
 *   A1  sample stream schema + renderers produce draw calls / geometry
 *   A2  matrix colours normalised by the CURRENT matrix maximum
 *   A3  N-window eviction + x-axis ticks aligned to remaining rounds
 *   A4  class-count change re-allocates the bitmap and rebuilds geometry
 *   A5  multiple ingests inside one frame coalesce to a single repaint
 *   A6  pause/stop cancel rAF + clear timers + release canvas contexts
 *
 * Real-browser pixel/CDP verification lives in tools/verify-browser.mjs.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const SampleData = require('../src/sampleData.js');
const MetricsStoreModule = require('../src/metricsStore.js');
const FrameSchedulerModule = require('../src/frameScheduler.js');
const MatrixRendererModule = require('../src/matrixRenderer.js');
const CurveChartModule = require('../src/curveChart.js');
const MetricsStreamModule = require('../src/metricsStream.js');
const MonitorModule = require('../src/monitor.js');

// Requiring the UMD modules populates globalThis.PF exactly as the browser
// <script> tags do (PF.MetricsStore is the module api carrying both the class
// and buildCategoryAxis; PF.Monitor is the module api with createMonitor).
const { MetricsStore, buildCategoryAxis } = MetricsStoreModule;
const { createFrameScheduler, createTimerBag } = FrameSchedulerModule;
const { MatrixHeatmap, heatColorAt, normalizeMatrix } = MatrixRendererModule;
const { CurveChart } = CurveChartModule;
const { createJsonlReplaySource } = MetricsStreamModule;
const { createMonitor } = MonitorModule;

/* ------------------------------ test doubles ------------------------------ */

function createMockCtx() {
  const calls = [];
  const noop = () => {};
  const target = {};
  const ctx = new Proxy(target, {
    get(t, prop) {
      if (prop === 'measureText') return (text) => ({ width: String(text).length * 7 + 2 });
      if (prop === 'createLinearGradient') {
        return () => ({ addColorStop: noop });
      }
      if (prop === 'roundRect') return noop;
      if (prop in t) return t[prop];
      return (...args) => {
        calls.push({ method: String(prop), args: args.map((a) => (typeof a === 'object' && a !== null ? '[obj]' : a)), fillStyle: t.fillStyle });
      };
    },
    set(t, prop, value) { t[prop] = value; return true; }
  });
  return { ctx, calls };
}

function createMockCanvas(w = 640, h = 420) {
  const mock = createMockCtx();
  return {
    clientWidth: w,
    clientHeight: h,
    width: w,
    height: h,
    style: {},
    getContext: () => mock.ctx,
    calls: mock.calls,
    ctx: mock.ctx
  };
}

/** Deterministic manual rAF queue: callbacks only run when flush() is called. */
function createManualRaf() {
  const queue = new Map();
  let seq = 0;
  return {
    raf: (cb) => { const id = ++seq; queue.set(id, cb); return id; },
    caf: (id) => { queue.delete(id); },
    flush() {
      const cbs = [...queue.values()];
      queue.clear();
      cbs.forEach((cb) => cb());
    },
    pendingCount: () => queue.size
  };
}

function metricRecord(overrides) {
  return Object.assign({
    v: 1, type: 'metric', seq: 1, session: 0, round: 1, micro: 0, burst: 1,
    loss: 1.2, accuracy: 0.6,
    classes: ['a', 'b', 'c'],
    confusion: [[10, 2, 1], [1, 12, 3], [2, 1, 14]],
    total: 46
  }, overrides);
}

/* -------------------------------- A1 data -------------------------------- */

test('sampleData: deterministic seed reproduces the exact record sequence', () => {
  const a = SampleData.generateRecords({ seed: 42, epochs: 5, burst: 3 });
  const b = SampleData.generateRecords({ seed: 42, epochs: 5, burst: 3 });
  assert.deepEqual(a, b);
  assert.ok(a.length > 0);
  assert.equal(a[a.length - 1].type, 'done');
  // Every metric record carries a KxK matrix matching its labels.
  for (const r of a.filter((r) => r.type === 'metric')) {
    assert.equal(r.confusion.length, r.classes.length);
    for (const row of r.confusion) assert.equal(row.length, r.classes.length);
    assert.ok(r.loss >= 0 && r.accuracy >= 0 && r.accuracy <= 1);
    assert.equal(r.seq, a.indexOf(r));
  }
});

test('sampleData: class-change scenario emits 3 classes then a reset then 5', () => {
  const recs = SampleData.generateRecords({ scenario: 'class-change', epochs: 20, burst: 4, changeAfter: 6 });
  const reset = recs.find((r) => r.type === 'reset');
  assert.ok(reset, 'a reset record must be emitted');
  assert.deepEqual(reset.classes, ['cat', 'dog', 'bird', 'fish', 'rabbit']);
  const beforeReset = recs.filter((r) => r.type === 'metric' && r.seq < reset.seq);
  const afterReset = recs.filter((r) => r.type === 'metric' && r.seq > reset.seq);
  assert.ok(beforeReset.length > 0 && beforeReset.every((r) => r.classes.length === 3));
  assert.ok(afterReset.length > 0 && afterReset.every((r) => r.classes.length === 5));
  // Round numbering restarts in the new session.
  assert.equal(afterReset[0].round, 1);
});

test('sampleData: scheduleDelay clusters micro updates and gaps rounds', () => {
  const recs = SampleData.generateRecords({ epochs: 3, burst: 5 });
  const first = recs[0];
  const second = recs[1]; // same round, micro=1
  assert.equal(SampleData.scheduleDelay(first, second, { microMs: 7, roundGapMs: 400 }), 7);
  const lastOfRound = recs[4]; // round 1 micro 4
  const nextRoundFirst = recs[5]; // round 2 micro 0
  assert.equal(nextRoundFirst.micro, 0);
  assert.equal(SampleData.scheduleDelay(lastOfRound, nextRoundFirst, { microMs: 7, roundGapMs: 400 }), 400);
});

/* ------------------------------ A3 store/window --------------------------- */

test('MetricsStore: keeps only the latest N rounds and aligns indices', () => {
  const store = new MetricsStore({ windowN: 3 });
  for (let r = 1; r <= 6; r++) {
    store.ingest(metricRecord({ round: r, loss: 2 - r * 0.2, accuracy: 0.3 + r * 0.1 }));
  }
  const rounds = store.visiblePoints().map((p) => p.round);
  assert.deepEqual(rounds, [4, 5, 6]);
  assert.equal(store.points.length, 3);
  // Index map was rebuilt after eviction.
  assert.equal(store.points[0], store.points[store._roundIndex[4]]);
});

test('MetricsStore: high-frequency micro updates of one round upsert (latest wins)', () => {
  const store = new MetricsStore({ windowN: 12 });
  store.ingest(metricRecord({ round: 7, micro: 0, loss: 1.0, accuracy: 0.5 }));
  store.ingest(metricRecord({ round: 7, micro: 1, loss: 0.8, accuracy: 0.6 }));
  store.ingest(metricRecord({ round: 7, micro: 2, loss: 0.6, accuracy: 0.7 }));
  assert.equal(store.points.length, 1);
  assert.equal(store.points[0].loss, 0.6);
  assert.equal(store.points[0].accuracy, 0.7);
});

test('MetricsStore: reset record and K-change rebuild labels/matrix state', () => {
  const store = new MetricsStore({ windowN: 5 });
  store.ingest(metricRecord({ classes: ['a', 'b', 'c'], confusion: [[1, 0, 0], [0, 2, 0], [0, 0, 3]] }));
  assert.equal(store.classCount(), 3);
  assert.equal(store.maxCount, 3);
  // Explicit reset to 5 classes.
  store.ingest({ type: 'reset', classes: ['a', 'b', 'c', 'd', 'e'] });
  assert.equal(store.classCount(), 5);
  assert.equal(store.matrix.length, 5);
  assert.equal(store.points.length, 0);
  // A metric with a different K also triggers the rebuild path.
  store.ingest(metricRecord({ classes: ['x', 'y'], confusion: [[5, 1], [2, 6]] }));
  assert.deepEqual(store.classes, ['x', 'y']);
  assert.equal(store.maxCount, 6);
  assert.equal(store.matrix[1][1], 6);
});

test('buildCategoryAxis: ticks derive only from remaining points', () => {
  const pts = [10, 11, 12].map((r) => ({ round: r, loss: 1, accuracy: 0.5 }));
  const axis = buildCategoryAxis(pts, { maxTicks: 6 });
  assert.deepEqual(axis.ticks.map((t) => t.round), [10, 11, 12]);
  assert.deepEqual(axis.ticks.map((t) => t.label), ['10', '11', '12']);
  // After eviction the same helper never references old rounds.
  const old = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((r) => ({ round: r }));
  const full = buildCategoryAxis(old, { maxTicks: 6 });
  const evicted = buildCategoryAxis(old.slice(9), { maxTicks: 6 });
  assert.ok(full.ticks.every((t) => t.round >= 1));
  assert.deepEqual(evicted.ticks.map((t) => t.round), [10, 11, 12]);
  for (const t of evicted.ticks) assert.ok([10, 11, 12].includes(t.round));
  // Single point centres the axis.
  const one = buildCategoryAxis([{ round: 42 }], { maxTicks: 6 });
  assert.equal(one.ticks.length, 1);
  assert.equal(one.ticks[0].x, 0.5);
});

/* --------------------------------- A2 colour ----------------------------- */

test('heatColorAt: luminance decreases monotonically (max cell darkest)', () => {
  let prevLuma = Infinity;
  for (let i = 0; i <= 20; i++) {
    const c = heatColorAt(i / 20);
    assert.ok(c.luma < prevLuma + 1e-9, 't=' + i / 20 + ' should be darker than previous');
    prevLuma = c.luma;
  }
  assert.equal(heatColorAt(1).css, 'rgb(9,44,102)');
  assert.equal(heatColorAt(0).css, 'rgb(233,241,250)');
});

test('normalizeMatrix: colours are relative to the CURRENT max', () => {
  const m1 = [[10, 0], [0, 40]];
  const n1 = normalizeMatrix(m1);
  assert.equal(n1[1][1], 1);          // current max cell -> full strength
  assert.equal(n1[0][0], 0.25);
  // New push raises the max: the same count 40 is no longer the deepest.
  const m3 = [[10, 0, 0], [0, 40, 0], [0, 0, 100]];
  const n3 = normalizeMatrix(m3);
  assert.equal(n3[2][2], 1);
  assert.equal(n3[1][1], 0.4);
  assert.ok(heatColorAt(n3[1][1]).luma > heatColorAt(1).luma);
  // All-zero matrix normalises to zeros instead of NaN.
  assert.deepEqual(normalizeMatrix([[0, 0], [0, 0]]), [[0, 0], [0, 0]]);
});

test('MatrixHeatmap: paints K*K cells with max-normalised colours and a colorbar', () => {
  const canvas = createMockCanvas(600, 440);
  const heat = new MatrixHeatmap(canvas);
  const res = heat.render({
    classes: ['a', 'b'],
    matrix: [[10, 0], [0, 40]],
    max: 40
  });
  assert.equal(res.empty, false);
  assert.equal(heat.layout.K, 2);
  const fills = canvas.calls.filter((c) => c.method === 'fillRect');
  // 4 cells + 1 colorbar.
  assert.ok(fills.length >= 5, 'expected cell + colorbar fillRect calls, got ' + fills.length);
  const styles = fills.map((c) => c.fillStyle);
  assert.ok(styles.includes(heatColorAt(1).css), 'max cell must use the deepest ramp colour');
  assert.ok(styles.includes(heatColorAt(0.25).css), '10/40 cell must use t=0.25 colour');
  // Full-canvas clear happened in CSS pixel space.
  const clears = canvas.calls.filter((c) => c.method === 'clearRect');
  assert.ok(clears.some((c) => c.args[0] === 0 && c.args[1] === 0 && c.args[2] === 600 && c.args[3] === 440));
  // Labels drawn from the same class array.
  const texts = canvas.calls.filter((c) => c.method === 'fillText').map((c) => c.args[0]);
  assert.ok(texts.includes('a') && texts.includes('b'));
  assert.ok(texts.some((t) => String(t).includes('max=40')));
});

test('MatrixHeatmap: 3 -> 5 class change re-allocates bitmap and rebuilds geometry', () => {
  const canvas = createMockCanvas(640, 460);
  const heat = new MatrixHeatmap(canvas);
  heat.render({ classes: ['a', 'b', 'c'], matrix: [[1, 2, 3], [4, 5, 6], [7, 8, 9]], max: 9 });
  const rebuildsAfter3 = heat.rebuildCount;
  const cell3 = heat.layout.cell;
  assert.ok(rebuildsAfter3 >= 1);
  // Push a 5-class matrix (the A4 trigger).
  heat.render({
    classes: ['a', 'b', 'c', 'd', 'e'],
    matrix: Array.from({ length: 5 }, (_, i) => Array.from({ length: 5 }, (_, j) => i * 5 + j + 1)),
    max: 25
  });
  assert.equal(heat.layout.K, 5);
  assert.ok(heat.rebuildCount > rebuildsAfter3, 'bitmap signature must change on K/label change');
  assert.notEqual(heat.layout.cell, cell3, 'cell geometry must be recomputed for K=5');
  // The bitmap width/height assignment is the explicit old-pixel wipe.
  assert.equal(canvas.width, Math.round(640 * heat.dpr));
  assert.equal(canvas.height, Math.round(460 * heat.dpr));
  // Last labels are the 5 new ones; no 3-class label remains in lastState.
  assert.deepEqual(heat.lastState.classes, ['a', 'b', 'c', 'd', 'e']);
});

/* --------------------------------- curve --------------------------------- */

test('CurveChart: ticks on the rendered frame match the surviving window', () => {
  const canvas = createMockCanvas(720, 360);
  const chart = new CurveChart(canvas);
  const points = [4, 5, 6].map((r) => ({ round: r, loss: 1.5 - r * 0.15, accuracy: 0.5 + r * 0.1 }));
  const res = chart.render(points, 3);
  assert.equal(res.empty, false);
  assert.deepEqual(chart.lastTickRounds, [4, 5, 6]);
  assert.deepEqual(chart.lastTicks, ['4', '5', '6']);
  // Two series stroked (loss + accuracy).
  const strokes = canvas.calls.filter((c) => c.method === 'stroke');
  assert.ok(strokes.length >= 2);
  // Changing N / sequence bumps the axis rebuild counter.
  const before = chart.axisRebuildCount;
  chart.render([{ round: 7, loss: 0.6, accuracy: 0.8 }], 1);
  assert.ok(chart.axisRebuildCount > before);
  assert.deepEqual(chart.lastTickRounds, [7]);
});

/* ----------------------------- A5 scheduler ------------------------------ */

test('FrameScheduler: N requests in one frame coalesce to one callback', () => {
  const manual = createManualRaf();
  let frames = 0;
  const sched = createFrameScheduler(() => { frames++; }, { raf: manual.raf, caf: manual.caf });
  sched.start();
  for (let i = 0; i < 10; i++) sched.request();
  assert.equal(manual.pendingCount(), 1, 'only one rAF must be queued');
  manual.flush();
  assert.equal(frames, 1);
  // Next frame requests render again.
  sched.request();
  manual.flush();
  assert.equal(frames, 2);
  // stop cancels a pending frame.
  sched.request();
  assert.equal(manual.pendingCount(), 1);
  sched.stop();
  assert.equal(manual.pendingCount(), 0);
  manual.flush(); // nothing queued
  assert.equal(frames, 2);
});

test('TimerBag: tracks and clears all pending timers', () => {
  const bag = createTimerBag({
    setTimeout: (fn) => { const id = setTimeout(fn, 100000); return id; },
    clearTimeout: (id) => clearTimeout(id)
  });
  const id1 = bag.set(() => {}, 1000);
  const id2 = bag.interval(() => {}, 1000);
  assert.equal(bag.activeCount, 2);
  bag.clear(id1);
  assert.equal(bag.activeCount, 1);
  bag.clearAll();
  assert.equal(bag.activeCount, 0);
});

/* --------------------------- A5/A6 monitor wiring ------------------------- */

function makeMonitor() {
  const manual = createManualRaf();
  const curveCanvas = createMockCanvas(760, 340);
  const heatCanvas = createMockCanvas(520, 460);
  const monitor = createMonitor({
    curveCanvas, heatCanvas, windowN: 3,
    frameDeps: { raf: manual.raf, caf: manual.caf }
  });
  return { monitor, manual, curveCanvas, heatCanvas };
}

test('Monitor A5: five synchronous ingests produce exactly one repaint', () => {
  const { monitor, manual } = makeMonitor();
  monitor.start('manual');
  manual.flush(); // initial empty frame
  monitor.resetStats();

  for (let r = 1; r <= 5; r++) {
    monitor.ingest(metricRecord({
      round: r, seq: r,
      confusion: Array.from({ length: 3 }, (_, i) => Array.from({ length: 3 }, (_, j) => (i === j ? 10 + r : r)))
    }));
  }
  assert.equal(manual.pendingCount(), 1);
  manual.flush();

  const s = monitor.stats;
  assert.equal(s.renders, 1, 'one coalesced frame must paint once');
  assert.equal(s.records, 5);
  assert.equal(s.coalesced, 4, 'the 2nd..5th updates merged into the pending frame');
  // N=3 window retained rounds 3,4,5.
  assert.deepEqual(monitor.store.visiblePoints().map((p) => p.round), [3, 4, 5]);
  assert.deepEqual(monitor.curve.lastTickRounds, [3, 4, 5]);
});

test('Monitor A4+A3: class-change ingest rebuilds heatmap and keeps tick alignment', () => {
  const { monitor, manual, heatCanvas } = makeMonitor();
  monitor.start('manual');
  manual.flush();
  monitor.resetStats();

  monitor.ingest(metricRecord({ classes: ['a', 'b', 'c'], confusion: [[9, 1, 0], [0, 8, 2], [1, 0, 7]] }));
  manual.flush();
  const heatRebuilds3 = monitor.heat.rebuildCount;

  monitor.ingest({ type: 'reset', classes: ['c1', 'c2', 'c3', 'c4', 'c5'] });
  for (let r = 1; r <= 4; r++) {
    monitor.ingest(metricRecord({
      round: r, classes: ['c1', 'c2', 'c3', 'c4', 'c5'],
      confusion: Array.from({ length: 5 }, (_, i) => Array.from({ length: 5 }, (_, j) => (i === j ? 20 + r : 1)))
    }));
  }
  manual.flush();
  assert.equal(monitor.store.classCount(), 5);
  assert.ok(monitor.heat.rebuildCount > heatRebuilds3);
  assert.deepEqual(monitor.heat.lastState.classes, ['c1', 'c2', 'c3', 'c4', 'c5']);
  // Canvas bitmap was re-allocated on the class signature change.
  assert.ok(heatCanvas.calls.some((c) => c.method === 'clearRect'));
  assert.equal(monitor.stats.resets, 1);
});

test('Monitor A6: pause stops frames/timers and releases contexts; stop is terminal', () => {
  const { monitor, manual } = makeMonitor();
  monitor.start('manual');
  manual.flush();
  monitor.resetStats();

  monitor.ingest(metricRecord({ round: 1 }));
  manual.flush();
  const rendersBeforePause = monitor.stats.renders;
  assert.equal(rendersBeforePause, 1);

  assert.equal(monitor.pause(), true);
  const lPaused = monitor.lifecycle();
  assert.equal(lPaused.state, 'paused');
  assert.equal(lPaused.rafPending, false);
  assert.equal(lPaused.rafRunning, false);
  assert.equal(lPaused.timerCount, 0);
  assert.equal(lPaused.contextsReleased, true);
  // Any queued frame is gone; flushing the manual queue paints nothing new.
  assert.equal(manual.pendingCount(), 0);
  manual.flush();
  assert.equal(monitor.stats.renders, rendersBeforePause);

  // Resume schedules a fresh frame.
  assert.equal(monitor.resume(), true);
  assert.equal(monitor.lifecycle().state, 'running');
  assert.equal(monitor.lifecycle().contextsReleased, false);
  monitor.ingest(metricRecord({ round: 2 }));
  manual.flush();
  assert.equal(monitor.stats.renders, rendersBeforePause + 1);

  // Stop closes the source and releases everything.
  assert.equal(monitor.stop(), true);
  const lStopped = monitor.lifecycle();
  assert.equal(lStopped.state, 'stopped');
  assert.equal(lStopped.rafPending, false);
  assert.equal(lStopped.rafRunning, false);
  assert.equal(lStopped.timerCount, 0);
  assert.equal(lStopped.contextsReleased, true);
  const rendersAtStop = monitor.stats.renders;
  monitor.ingest(metricRecord({ round: 3 })); // rejected after stop
  manual.flush();
  assert.equal(monitor.stats.renders, rendersAtStop);
});

test('Monitor A6: stopping a timer-backed JSONL source clears its pending timer', () => {
  const manual = createManualRaf();
  const monitor = createMonitor({
    curveCanvas: createMockCanvas(700, 320),
    heatCanvas: createMockCanvas(500, 440),
    windowN: 10,
    frameDeps: { raf: manual.raf, caf: manual.caf }
  });
  const records = [metricRecord({ round: 1 }), metricRecord({ round: 2 })];
  monitor.start('jsonl', { records, lineMs: 60000, initialDelayMs: 0 });
  // The replay pump scheduled one long timer through the monitor bag.
  assert.equal(monitor.lifecycle().timerCount, 1);
  assert.equal(monitor.lifecycle().kind, 'jsonl');
  monitor.stop();
  assert.equal(monitor.lifecycle().timerCount, 0);
  assert.equal(monitor.lifecycle().state, 'stopped');
  assert.equal(monitor.lifecycle().contextsReleased, true);
});

test('MetricsStream: JSONL replay source delivers injected records and stops cleanly', async () => {
  const bag = createTimerBag();
  const records = [metricRecord({ round: 1 }), metricRecord({ round: 2 })];
  const received = [];
  let ended = 0;
  const src = createJsonlReplaySource('unused', { records, lineMs: 1, initialDelayMs: 0, bag });
  src.start((r) => received.push(r), () => { ended++; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(received.length, 2);
  assert.equal(received[1].round, 2);
  assert.equal(ended, 1);
  assert.equal(bag.activeCount, 0);
  src.stop();
});

test('MetricsStream: HTTP NDJSON source parses streamed lines and aborts on stop', async () => {
  const lines = [metricRecord({ round: 1 }), metricRecord({ round: 2 })];
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(new TextEncoder().encode(JSON.stringify(line) + '\n'));
      controller.close();
    }
  });
  const fakeFetch = async () => new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
  const { createHttpNdjsonSource } = MetricsStreamModule;
  const received = [];
  let ended = 0;
  const src = createHttpNdjsonSource('/api/stream', { fetch: fakeFetch });
  src.start((r) => received.push(r), () => { ended++; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(received.length, 2);
  assert.equal(ended, 1);
  src.stop();
});
