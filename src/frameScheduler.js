/*!
 * PerceptaForge — frameScheduler.js
 * ----------------------------------------------------------------------------
 * Coalesces bursts of metric updates that arrive faster than the display
 * refresh rate: every `request()` while a frame is already pending is merged
 * into the single next animation-frame callback. This guarantees that N
 * pushes inside one frame produce exactly one repaint.
 *
 * Also exports a tiny TimerBag so every setTimeout/setInterval created by the
 * data sources is tracked and can be cleared together on pause/stop.
 *
 * Browser global: PF.FrameScheduler / PF.TimerBag. Node: require().
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.FrameScheduler = api.createFrameScheduler;
  root.PF.createFrameScheduler = api.createFrameScheduler;
  root.PF.TimerBag = api.createTimerBag;
  root.PF.createTimerBag = api.createTimerBag;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var defaultRaf = (typeof requestAnimationFrame === 'function')
    ? function (cb) { return requestAnimationFrame(cb); } : null;
  var defaultCaf = (typeof cancelAnimationFrame === 'function')
    ? function (id) { return cancelAnimationFrame(id); } : null;

  /**
   * @param {function()} onFrame invoked at most once per animation frame
   * @param {object} [deps] inject raf/caf for deterministic tests
   */
  function createFrameScheduler(onFrame, deps) {
    var d = deps || {};
    var raf = d.raf || defaultRaf;
    var caf = d.caf || defaultCaf;
    var running = false;
    var scheduled = false;
    var rafId = 0;
    var frameCount = 0;
    var lastFrameAt = 0;

    function tick() {
      rafId = 0;
      scheduled = false;
      if (!running) return; // stopped while the callback was queued
      frameCount++;
      lastFrameAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      try {
        onFrame && onFrame();
      } catch (err) {
        // A rendering error must not kill the scheduler chain.
        if (typeof console !== 'undefined' && console.error) console.error('[FrameScheduler] render failed:', err);
      }
    }

    return {
      /** Start accepting requests (called on mount/resume). */
      start: function () { running = true; },
      /**
       * Ask for a repaint. Repeated calls within the same frame are coalesced:
       * only the first one schedules a rAF.
       */
      request: function () {
        if (!running || scheduled || !raf) return;
        scheduled = true;
        rafId = raf(tick);
      },
      /** Cancel a pending frame without changing the running flag. */
      cancel: function () {
        if (scheduled && caf && rafId) { try { caf(rafId); } catch (e) {} }
        rafId = 0;
        scheduled = false;
      },
      /** Stop the loop and cancel any pending frame (pause/stop/teardown). */
      stop: function () {
        running = false;
        this.cancel();
      },
      /**
       * If a frame is pending, paint it synchronously now (used by Stop so the
       * latest merged state is not lost) and return true.
       */
      flush: function () {
        if (!scheduled) return false;
        this.cancel();
        tick();
        return true;
      },
      /** Test helper: manually fire the queued frame with an injected raf. */
      pump: function () { if (scheduled) tick(); },
      get pending() { return scheduled; },
      get rafId() { return rafId; },
      get running() { return running; },
      get frameCount() { return frameCount; },
      get lastFrameAt() { return lastFrameAt; }
    };
  }

  /**
   * Tracks timer ids created through `set`/`setInterval`. `clearAll` releases
   * every pending timer — the observable "timers released" guarantee for A6.
   */
  function createTimerBag(deps) {
    var d = deps || {};
    var setTO = d.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
    var clrTO = d.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);
    var setIV = d.setInterval || (typeof setInterval === 'function' ? setInterval : null);
    var clrIV = d.clearInterval || (typeof clearInterval === 'function' ? clearInterval : null);
    var timers = new Map(); // id -> {kind, handle}
    var seq = 0;

    return {
      set: function (fn, ms) {
        if (!setTO) return 0;
        var id = ++seq;
        var handle = setTO(function () {
          timers.delete(id);
          fn();
        }, ms);
        timers.set(id, { kind: 'timeout', handle: handle });
        return id;
      },
      interval: function (fn, ms) {
        if (!setIV) return 0;
        var id = ++seq;
        var handle = setIV(fn, ms);
        timers.set(id, { kind: 'interval', handle: handle });
        return id;
      },
      clear: function (id) {
        var t = timers.get(id);
        if (!t) return;
        if (t.kind === 'interval' && clrIV) clrIV(t.handle);
        else if (clrTO) clrTO(t.handle);
        timers.delete(id);
      },
      clearAll: function () {
        timers.forEach(function (t) {
          if (t.kind === 'interval' && clrIV) clrIV(t.handle);
          else if (clrTO) clrTO(t.handle);
        });
        timers.clear();
      },
      get activeCount() { return timers.size; }
    };
  }

  return {
    createFrameScheduler: createFrameScheduler,
    createTimerBag: createTimerBag
  };
});
