/*!
 * PerceptaForge — monitor.js
 * ----------------------------------------------------------------------------
 * The training-monitor controller: owns the MetricsStore, the rAF coalescing
 * scheduler, the two canvas renderers, the active data source and the timer
 * bag. It implements the full lifecycle required by acceptance A5/A6:
 *
 *   ingest()  -> store update -> one coalesced rAF render per frame
 *   pause()   -> flush last merged frame, cancel rAF, pause source timers /
 *                read gate, clear the timer bag, release canvas context refs
 *   stop()    -> flush final frame, stop/abort source, clear timers, release
 *                canvas contexts (user closes the data source)
 *   end (EOF) -> final frame painted, then scheduler idles and contexts release
 *   destroy() -> RO disconnect + listener removal + full teardown (page unload)
 *
 * The returned object is exposed as window.PFMonitor for UI wiring and for
 * deterministic browser acceptance checks.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.Monitor = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  // The UMD wrapper passes `root` only to the wrapper scope; inside the factory
  // resolve the global host explicitly (browser window / Node globalThis).
  var host = (typeof globalThis !== 'undefined') ? globalThis
    : (typeof window !== 'undefined' ? window : this);

  function nowMs() {
    try { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
    catch (e) { return Date.now(); }
  }

  function createMonitor(deps) {
    var d = deps || {};
    var PF = host.PF || {};
    var StoreApi = PF.MetricsStore;
    var createScheduler = PF.createFrameScheduler;
    var createBag = PF.createTimerBag;
    var Stream = PF.MetricsStream;
    var CurveChartCtor = PF.CurveChart;   // constructor
    var HeatmapCtor = PF.MatrixHeatmap;   // constructor
    if (!StoreApi || !createScheduler || !createBag || !Stream || !CurveChartCtor || !HeatmapCtor) {
      throw new Error('PF modules must be loaded before monitor.js (metricsStore, frameScheduler, matrixRenderer, curveChart, metricsStream)');
    }

    var curveCanvas = d.curveCanvas;
    var heatCanvas = d.heatCanvas;

    var store = StoreApi.create ? StoreApi.create({ windowN: d.windowN != null ? d.windowN : 12 })
      : new StoreApi.MetricsStore({ windowN: d.windowN != null ? d.windowN : 12 });
    var curve = new CurveChartCtor(curveCanvas, d.curveOptions || {});
    var heat = new HeatmapCtor(heatCanvas, d.heatOptions || {});
    var bag = createBag(d.timerDeps || {});
    var scheduler = createScheduler(renderFrame, d.frameDeps || {});

    var stats = { records: 0, renders: 0, coalesced: 0, resets: 0, errors: 0, geometryRebuilds: 0 };
    var state = 'idle'; // idle | running | paused | ended | stopped
    var source = null;
    var currentKind = null;
    var currentParams = null;
    var destroyed = false;
    var ro = null;
    var lastFramePayload = null;
    var startedAt = nowMs();

    var listeners = { state: new Set(), stats: new Set(), log: new Set(), frame: new Set() };
    function on(ev, fn) {
      if (!listeners[ev]) listeners[ev] = new Set();
      listeners[ev].add(fn);
      return function () { listeners[ev].delete(fn); };
    }
    function emit(ev, payload) {
      var set = listeners[ev];
      if (!set) return;
      set.forEach(function (fn) { try { fn(payload); } catch (err) { if (typeof console !== 'undefined') console.error('[monitor] listener error', err); } });
    }
    function log(text, kind) {
      emit('log', { t: Math.round(nowMs() - startedAt), text: text, kind: kind || 'info' });
    }
    function snapshotStats() {
      return {
        records: stats.records, renders: stats.renders, coalesced: stats.coalesced,
        resets: stats.resets, errors: stats.errors, geometryRebuilds: stats.geometryRebuilds
      };
    }

    function releaseContexts() {
      try { curve.releaseContext(); } catch (e) {}
      try { heat.releaseContext(); } catch (e) {}
    }
    function acquireContexts() {
      try { curve.acquireContext(); } catch (e) {}
      try { heat.acquireContext(); } catch (e) {}
    }

    function renderFrame() {
      stats.renders++;
      var pts = store.visiblePoints();
      var cr = { rebuilt: false, empty: true };
      var hr = { rebuilt: false, empty: true };
      try { cr = curve.render(pts, store.windowN); } catch (e) { stats.errors++; if (typeof console !== 'undefined') console.error('[curve] render error', e); }
      try {
        hr = heat.render({ classes: store.classes, matrix: store.matrix, max: store.maxCount });
      } catch (e) { stats.errors++; if (typeof console !== 'undefined') console.error('[heat] render error', e); }
      if (cr.rebuilt || hr.rebuilt) stats.geometryRebuilds++;
      var lastPt = pts.length ? pts[pts.length - 1] : null;
      var total = 0, diag = [];
      if (store.matrix) {
        for (var mi = 0; mi < store.matrix.length; mi++) {
          for (var mj = 0; mj < store.matrix[mi].length; mj++) total += store.matrix[mi][mj];
          diag.push(store.matrix[mi][mi] || 0);
        }
      }
      lastFramePayload = {
        points: pts.length,
        round: lastPt ? lastPt.round : null,
        loss: lastPt ? lastPt.loss : null,
        accuracy: lastPt ? lastPt.accuracy : null,
        classes: store.classes.slice(),
        k: store.classes.length,
        max: store.maxCount,
        total: total,
        diag: diag,
        curveRebuilt: !!cr.rebuilt, heatRebuilt: !!hr.rebuilt,
        curveTicks: curve.lastTickRounds ? curve.lastTickRounds.slice() : []
      };
      emit('stats', snapshotStats());
      emit('frame', lastFramePayload);

      if (state === 'ended') {
        // Natural source close: the final frame is now on the canvas. Go idle
        // and release the cached canvas context references + any timers.
        scheduler.stop();
        bag.clearAll();
        releaseContexts();
        emit('state', getStateSnapshot());
      }
    }

    function getStateSnapshot() {
      return {
        state: state,
        kind: currentKind,
        windowN: store.windowN,
        classes: store.classes.slice(),
        pointCount: store.points.length,
        stats: snapshotStats(),
        lifecycle: lifecycle()
      };
    }

    /** Single ingestion entry used by sources AND by test/acceptance harnesses. */
    function ingest(rec) {
      if (destroyed || state === 'stopped') return false;
      if (!rec || typeof rec !== 'object') return false;
      stats.records++;
      var frameAlreadyPending = scheduler.pending;
      var kind;
      try { kind = store.ingest(rec); } catch (e) { stats.errors++; log('记录解析/入库失败：' + (e.message || e), 'error'); return false; }

      if (kind === 'reset') {
        stats.resets++;
        log('检测到类别集合变更 → [' + (rec.classes || []).join(', ') + ']；画布尺寸与坐标轴重建', 'reset');
      } else if (kind === 'done') {
        handleSourceEnd(rec.reason || 'done-record');
        return true;
      } else if (kind === 'ignored') {
        stats.errors++;
        return false;
      }

      // Coalescing accounting: a record arriving while a frame is already
      // queued merges into that same frame and causes no extra repaint.
      if (frameAlreadyPending) stats.coalesced++;
      scheduler.request();
      return true;
    }

    function handleSourceEnd(reason) {
      if (state !== 'running') return; // pause/stop already owns the transition
      state = 'ended';
      try { source && source.stop && source.stop(); } catch (e) {}
      bag.clearAll();
      log('数据源已关闭（' + (reason || 'eof') + '）：停止刷新并释放定时器/画布上下文，保留最后一帧', 'success');
      emit('state', getStateSnapshot());
      // Make sure the final merged state reaches the canvas even if the last
      // record did not queue a frame.
      scheduler.start();
      scheduler.request();
    }

    function handleSourceError(err) {
      stats.errors++;
      log('数据源错误：' + ((err && err.message) || err), 'error');
      emit('error', err);
      // Network source unavailable -> the UI layer may fall back; the monitor
      // stays in a retryable 'running'? Mark ended-with-error so controls work.
      if (state === 'running') {
        state = 'error';
        scheduler.stop();
        try { source && source.stop && source.stop(); } catch (e) {}
        bag.clearAll();
        releaseContexts();
        emit('state', getStateSnapshot());
      }
    }

    function teardownSource() {
      if (source) { try { source.stop && source.stop(); } catch (e) {} }
      source = null;
      bag.clearAll();
    }

    /**
     * Start (or restart) a source.
     * @param {string} kind 'auto'|'live'|'jsonl'|'builtin'|'manual'
     * @param {object} [params] url/jsonlUrl/scenario/pace/windowN...
     */
    function start(kind, params) {
      if (destroyed) return;
      var p = params || {};
      teardownSource();
      if (p.windowN != null) store.setWindowN(p.windowN);
      store.clear();
      stats.records = 0; stats.renders = 0; stats.coalesced = 0;
      stats.resets = 0; stats.errors = 0; stats.geometryRebuilds = 0;
      startedAt = nowMs();

      currentKind = kind || 'manual';
      currentParams = p;
      state = 'running';
      acquireContexts();
      scheduler.start();
      scheduler.request(); // paint empty axes immediately

      if (currentKind === 'manual') {
        log('手动数据源已就绪：调用 PFMonitor.ingest(record) 推送指标', 'info');
        emit('state', getStateSnapshot());
        return;
      }

      var sourceParams = Object.assign({ bag: bag, onError: handleSourceError }, p);
      try {
        source = Stream.createSource(currentKind, sourceParams);
      } catch (e) {
        handleSourceError(e);
        return;
      }
      source.start(ingest, handleSourceEnd);
      log('数据源已启动：' + currentKind + (source.url ? ' (' + source.url + ')' : ''), 'info');
      emit('state', getStateSnapshot());
    }

    /** Pause training view: no repaints, no pending timers, contexts released. */
    function pause() {
      if (state !== 'running') return false;
      state = 'paused';
      // Paint the latest merged state synchronously so the frozen frame is the
      // newest one, then cancel the scheduler.
      scheduler.flush();
      scheduler.stop();
      try { source && source.pause && source.pause(); } catch (e) {}
      bag.clearAll();
      releaseContexts();
      log('训练已暂停：同一帧合并停止，rAF/定时器清除，画布上下文引用释放', 'pause');
      emit('state', getStateSnapshot());
      return true;
    }

    /** Resume from pause: re-acquire contexts and continue the source. */
    function resume() {
      if (state !== 'paused') return false;
      state = 'running';
      acquireContexts();
      scheduler.start();
      try { source && source.resume && source.resume(); } catch (e) {}
      scheduler.request();
      log('训练已继续', 'info');
      emit('state', getStateSnapshot());
      return true;
    }

    /** User-initiated close of the data source: full stop + resource release. */
    function stop() {
      if (state === 'stopped' || state === 'destroyed') return false;
      state = 'stopped';
      scheduler.flush(); // never lose the last merged frame
      scheduler.stop();
      teardownSource();
      releaseContexts();
      log('数据源已关闭（停止）：不再重绘，定时器与画布上下文已释放', 'stop');
      emit('state', getStateSnapshot());
      return true;
    }

    /** Restart the current kind with the current (or given) params. */
    function restart(params) {
      var p = params || currentParams || {};
      if (p.windowN == null) p = Object.assign({}, p, { windowN: store.windowN });
      start(currentKind === 'auto' ? 'builtin' : currentKind, p);
    }

    function setWindowN(n) {
      var v = store.setWindowN(n);
      // Window change rebuilds the axis sequence; request a coalesced repaint.
      if (state === 'running') scheduler.request();
      emit('state', getStateSnapshot());
      return v;
    }

    function resetStats() {
      stats.records = 0; stats.renders = 0; stats.coalesced = 0;
      stats.resets = 0; stats.errors = 0; stats.geometryRebuilds = 0;
      emit('stats', snapshotStats());
    }

    /** Observable resource state for A6 assertions. */
    function lifecycle() {
      return {
        state: state,
        kind: currentKind,
        rafPending: scheduler.pending,
        rafRunning: scheduler.running,
        rafId: scheduler.rafId,
        timerCount: bag.activeCount,
        bagTimerCount: bag.activeCount,
        sourceTimerCount: source && source.timerCount ? source.timerCount() : 0,
        contextsReleased: curve.contextReleased && heat.contextReleased,
        curveContextReleased: curve.contextReleased,
        heatContextReleased: heat.contextReleased,
        curveRebuilds: curve.rebuildCount + curve.axisRebuildCount,
        heatRebuilds: heat.rebuildCount,
        destroyed: destroyed
      };
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      try { ro && ro.disconnect && ro.disconnect(); } catch (e) {}
      try { host.removeEventListener && host.removeEventListener('resize', onWindowResize); } catch (e) {}
      teardownSource();
      scheduler.stop();
      bag.clearAll();
      releaseContexts();
      state = 'destroyed';
      emit('state', getStateSnapshot());
    }

    function onWindowResize() { if (state === 'running') scheduler.request(); }

    // Responsive canvas rebuilding.
    if (typeof ResizeObserver !== 'undefined' && curveCanvas && curveCanvas.parentElement) {
      ro = new ResizeObserver(function () {
        if (state === 'running') scheduler.request();
      });
      try { ro.observe(curveCanvas.parentElement); } catch (e) {}
      try { ro.observe(heatCanvas.parentElement); } catch (e) {}
    }
    if (typeof host.addEventListener === 'function') {
      host.addEventListener('resize', onWindowResize);
    }
    if (typeof host.addEventListener === 'function') {
      host.addEventListener('pagehide', function () { try { destroy(); } catch (e) {} });
    }

    return {
      // core
      store: store, curve: curve, heat: heat, scheduler: scheduler, bag: bag,
      // lifecycle / control
      start: start, pause: pause, resume: resume, stop: stop, restart: restart,
      setWindowN: setWindowN, ingest: ingest, resetStats: resetStats, destroy: destroy,
      on: on, log: log,
      // state views
      get state() { return state; },
      get kind() { return currentKind; },
      get stats() { return snapshotStats(); },
      get lastFrame() { return lastFramePayload; },
      lifecycle: lifecycle,
      // convenience for tests / console
      api: {
        PF: PF
      }
    };
  }

  return { createMonitor: createMonitor };
});
