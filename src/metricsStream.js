/*!
 * PerceptaForge — metricsStream.js
 * ----------------------------------------------------------------------------
 * Data-source adapters for the training monitor. All sources expose the same
 * small lifecycle contract so the controller can treat them uniformly:
 *
 *   source.kind       'live' | 'jsonl' | 'builtin' | 'manual'
 *   source.start(emitRecord, onEnd)
 *   source.pause()    // stop delivering / reading without losing position
 *   source.resume()
 *   source.stop()     // abort fetch / clear timers; terminal
 *   source.timerCount() // pending timers owned by the source (A6 accounting)
 *
 * Adapters:
 *   createHttpNdjsonSource(url)  — fetch() + ReadableStream, newline-delimited
 *                                  JSON (the Python/Node sample servers emit
 *                                  application/x-ndjson with live pacing).
 *   createJsonlReplaySource(url) — fetch a static .jsonl sample and replay it
 *                                  through a timer pump (configurable line gap,
 *                                  high-frequency by default).
 *   createSource(kind, params)   — factory including the in-page builtin
 *                                  generator from sampleData.js.
 *
 * Browser global: PF.MetricsStream. Node: require('../src/metricsStream.js').
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PF = root.PF || {};
  root.PF.MetricsStream = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  function parseLine(line) {
    var text = String(line).trim();
    if (!text || text.charAt(0) === '#') return null;
    try { return JSON.parse(text); } catch (e) { return { __parseError: e.message, raw: text.slice(0, 120) }; }
  }

  /**
   * Live NDJSON over fetch + ReadableStream.
   * Pause stops calling reader.read() (back-pressure) and gates the pump;
   * stop aborts the request and releases the reader.
   */
  function createHttpNdjsonSource(url, options) {
    var opts = options || {};
    var fetchImpl = opts.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    var emit = opts.onRecord || function () {};
    var onEnd = opts.onEnd || function () {};
    var onError = opts.onError || function () {};
    var onMalformed = opts.onMalformed || function () {};

    var controller = null;
    var reader = null;
    var stopped = false;
    var paused = false;
    var resumeGate = null;
    var pumpAlive = false;

    function gate() {
      if (!paused) return Promise.resolve();
      return new Promise(function (resolve) { resumeGate = resolve; });
    }

    function handleLine(line) {
      var rec = parseLine(line);
      if (!rec) return;
      if (rec.__parseError) { onMalformed(rec); return; }
      emit(rec);
    }

    async function pump() {
      pumpAlive = true;
      try {
        controller = new AbortController();
        var resp = await fetchImpl(url, {
          method: 'GET',
          headers: { 'Accept': 'application/x-ndjson, application/json;q=0.9, */*;q=0.8' },
          signal: controller.signal,
          cache: 'no-store'
        });
        if (!resp.ok) throw new Error('Sample stream endpoint responded HTTP ' + resp.status + ' for ' + url);
        if (!resp.body || typeof resp.body.getReader !== 'function') {
          // Older browsers: fall back to text() (whole stream) — still works for
          // finite sample streams, just without incremental timing.
          var text = await resp.text();
          text.split(/\r?\n/).forEach(handleLine);
          if (!stopped) onEnd('complete');
          return;
        }
        reader = resp.body.getReader();
        var decoder = new TextDecoder('utf-8');
        var buffer = '';
        while (!stopped) {
          await gate();
          if (stopped) break;
          var chunk;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (stopped || (controller && controller.signal.aborted)) break;
            throw readErr;
          }
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          var nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            var line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            handleLine(line);
          }
        }
        if (!stopped && buffer.trim()) handleLine(buffer);
        if (!stopped) onEnd('stream-closed');
      } catch (err) {
        if (stopped || (controller && controller.signal.aborted) || (err && err.name === 'AbortError')) {
          // Expected from stop(); nothing to report.
        } else {
          onError(err && err.message ? err : new Error(String(err)));
        }
      } finally {
        pumpAlive = false;
        try { reader && reader.releaseLock && reader.releaseLock(); } catch (e) {}
        reader = null;
      }
    }

    return {
      kind: 'live',
      url: url,
      start: function (recordEmit, endCb) {
        if (recordEmit) emit = recordEmit;
        if (endCb) onEnd = endCb;
        stopped = false; paused = false;
        pump();
      },
      pause: function () {
        // Just flip the flag. A pump parked at `gate()` stays parked until
        // resume() resolves the gate; a read already in flight finishes its
        // current chunk but no further reads are started.
        paused = true;
      },
      resume: function () {
        if (!paused) return;
        paused = false;
        if (resumeGate) { var resolve = resumeGate; resumeGate = null; resolve(); }
      },
      stop: function () {
        stopped = true;
        paused = false;
        if (resumeGate) { var resolve = resumeGate; resumeGate = null; resolve(); }
        try { controller && controller.abort(); } catch (e) {}
        try { reader && reader.cancel && reader.cancel(); } catch (e) {}
      },
      timerCount: function () { return 0; },
      get alive() { return pumpAlive; }
    };
  }

  /**
   * Static JSONL replay. Fetches the file once, then pumps records through a
   * timer chain so push rate can exceed render rate and exercise coalescing.
   */
  function createJsonlReplaySource(url, options) {
    var opts = options || {};
    var fetchImpl = opts.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    var bag = opts.bag || null;
    var lineMs = Math.max(0, opts.lineMs != null ? opts.lineMs : 12);
    var records = opts.records || null; // allow injected records (tests)
    var emit = function () {};
    var onEnd = function () {};
    var onError = opts.onError || function () {};

    var timer = null;
    var index = 0;
    var stopped = false;
    var paused = false;
    var loaded = !!records;

    function setTimer(fn, ms) {
      if (bag) timer = bag.set(function () { timer = null; fn(); }, ms);
      else timer = setTimeout(function () { timer = null; fn(); }, ms);
    }
    function clearTimer() {
      if (timer == null) return;
      if (bag) bag.clear(timer); else clearTimeout(timer);
      timer = null;
    }
    function tick() {
      if (stopped || paused) return;
      if (index >= records.length) { onEnd('complete'); return; }
      emit(records[index++]);
      if (index >= records.length) { onEnd('complete'); return; }
      setTimer(tick, lineMs);
    }
    function beginPump() {
      stopped = false; paused = false; index = 0;
      setTimer(tick, opts.initialDelayMs != null ? opts.initialDelayMs : 200);
    }

    return {
      kind: 'jsonl',
      url: url,
      start: function (recordEmit, endCb) {
        emit = recordEmit || emit;
        onEnd = endCb || onEnd;
        if (loaded) { beginPump(); return; }
        fetchImpl(url).then(function (resp) {
          if (!resp.ok) throw new Error('JSONL sample fetch failed HTTP ' + resp.status + ' (' + url + ')');
          return resp.text();
        }).then(function (text) {
          records = text.split(/\r?\n/).map(parseLine).filter(Boolean).filter(function (r) { return !r.__parseError; });
          loaded = true;
          if (!stopped) beginPump();
        }).catch(function (err) {
          if (!stopped) onError(err && err.message ? err : new Error(String(err)));
        });
      },
      pause: function () { paused = true; clearTimer(); },
      resume: function () { if (stopped || !paused) return; paused = false; setTimer(tick, 0); },
      stop: function () { stopped = true; paused = false; clearTimer(); },
      timerCount: function () { return timer != null ? 1 : 0; }
    };
  }

  /**
   * Factory for the UI source selector.
   * @param {string} kind 'live' | 'jsonl' | 'builtin' | 'manual'
   * @param {object} params {url, jsonlUrl, scenario, n, pace:{...}, bag, ...}
   */
  function createSource(kind, params) {
    var p = params || {};
    if (kind === 'live') {
      return createHttpNdjsonSource(p.url || '/api/stream', p);
    }
    if (kind === 'jsonl') {
      return createJsonlReplaySource(p.url || 'data/sample_metrics.jsonl', p);
    }
    if (kind === 'builtin') {
      var SD = (typeof globalThis !== 'undefined' && globalThis.PF && globalThis.PF.SampleData) ||
               (typeof require === 'function' ? safeRequireSampleData() : null);
      if (!SD || !SD.createBuiltinSource) throw new Error('PF.SampleData unavailable');
      return SD.createBuiltinSource(p);
    }
    // 'manual' exposes no source: the test/acceptance harness calls
    // PFMonitor.ingest() directly.
    return {
      kind: 'manual',
      start: function () {},
      pause: function () {},
      resume: function () {},
      stop: function () {},
      timerCount: function () { return 0; }
    };
  }

  function safeRequireSampleData() {
    try { return require('./sampleData.js'); } catch (e) { return null; }
  }

  return {
    parseLine: parseLine,
    createHttpNdjsonSource: createHttpNdjsonSource,
    createJsonlReplaySource: createJsonlReplaySource,
    createSource: createSource
  };
});
