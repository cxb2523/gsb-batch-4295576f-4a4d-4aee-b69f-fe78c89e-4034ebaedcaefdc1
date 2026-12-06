/*!
 * PerceptaForge — app.js
 * ----------------------------------------------------------------------------
 * DOM wiring for the training monitor page. Creates the Monitor controller,
 * binds the toolbar controls, mirrors state/stats/frames into the UI, and
 * resolves the initial data source from URL params with an automatic fallback
 * from the live HTTP stream to the in-page deterministic generator.
 *
 * URL params:
 *   source    auto|live|jsonl|builtin|manual   (default auto)
 *   n         window N                          (default 12)
 *   scenario  fixed|class-change|three|five|eight (default fixed)
 *   pace      slow|normal|burst                 (default normal)
 *   autostart 0                                 (wait for PFMonitor.start)
 */
(function () {
  'use strict';

  var PF = window.PF;
  if (!PF || !PF.Monitor) {
    document.body.innerHTML = '<p style="padding:40px;color:#f85149">PerceptaForge: 脚本模块加载失败，请通过本地服务器打开 index.html。</p>';
    return;
  }

  function $(id) { return document.getElementById(id); }
  function clampInt(v, lo, hi, fb) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) n = fb;
    return Math.max(lo, Math.min(hi, n));
  }

  var params = new URLSearchParams(window.location.search);
  var initialSource = params.get('source') || 'auto';
  if (['auto', 'live', 'jsonl', 'builtin', 'manual'].indexOf(initialSource) < 0) initialSource = 'auto';
  var initialN = clampInt(params.get('n'), 1, 200, 12);
  var initialScenario = params.get('scenario') || 'fixed';
  if (['fixed', 'class-change', 'three', 'five', 'eight'].indexOf(initialScenario) < 0) initialScenario = 'fixed';
  var initialPace = params.get('pace') || 'normal';
  if (['slow', 'normal', 'burst'].indexOf(initialPace) < 0) initialPace = 'normal';
  var autostart = params.get('autostart') !== '0';

  // Pace presets: client replay gap + live-server pacing query.
  var PACES = {
    slow:   { lineMs: 24, stream: { roundMs: 900, microMs: 18, resetMs: 900 } },
    normal: { lineMs: 12, stream: { roundMs: 420, microMs: 6, resetMs: 800 } },
    burst:  { lineMs: 4,  stream: { roundMs: 260, microMs: 2, resetMs: 600 } }
  };

  // ---- Control references -------------------------------------------------
  var sourceSelect = $('sourceSelect');
  var rangeN = $('windowNRange');
  var numberN = $('windowNNumber');
  var scenarioSelect = $('scenarioSelect');
  var paceSelect = $('paceSelect');
  var pauseBtn = $('pauseBtn');
  var stopBtn = $('stopBtn');
  var restartBtn = $('restartBtn');
  var statusBadge = $('statusBadge');
  var statusText = $('statusText');
  var sourceBadge = $('sourceBadge');
  var connMsg = $('connMsg');
  var eventLog = $('eventLog');
  var curveEmpty = $('curveEmpty');
  var heatEmpty = $('heatEmpty');

  sourceSelect.value = initialSource;
  scenarioSelect.value = initialScenario;
  paceSelect.value = initialPace;
  numberN.value = String(initialN);
  rangeN.value = String(Math.max(3, Math.min(30, initialN)));
  syncRangeFill();

  function syncRangeFill() {
    var min = parseInt(rangeN.min, 10), max = parseInt(rangeN.max, 10);
    var pct = ((parseInt(rangeN.value, 10) - min) / (max - min)) * 100;
    rangeN.style.setProperty('--fill', pct + '%');
  }

  // ---- Monitor ------------------------------------------------------------
  var monitor = PF.Monitor.createMonitor({
    curveCanvas: $('curveCanvas'),
    heatCanvas: $('heatCanvas'),
    windowN: initialN
  });
  window.PFMonitor = monitor;
  window.__pfReady = true;

  var STATE_LABEL = {
    idle: ['待启动', 'state-idle'],
    running: ['实时训练中', 'state-running'],
    paused: ['已暂停', 'state-paused'],
    ended: ['数据流已结束', 'state-ended'],
    stopped: ['数据源已关闭', 'state-stopped'],
    error: ['数据源错误', 'state-error'],
    destroyed: ['已销毁', 'state-stopped']
  };
  var SOURCE_LABEL = {
    auto: '自动', live: 'HTTP NDJSON', jsonl: 'JSONL 回放', builtin: '内置样例流', manual: '手动注入'
  };

  function setConn(html, kind) {
    connMsg.innerHTML = html;
    connMsg.className = 'conn-msg' + (kind ? ' ' + kind : '');
  }

  function renderState(snap) {
    var st = snap.state;
    var meta = STATE_LABEL[st] || STATE_LABEL.idle;
    statusText.textContent = meta[0];
    statusBadge.className = 'badge ' + meta[1];
    sourceBadge.innerHTML = '<span class="dot"></span>数据源：' +
      (SOURCE_LABEL[snap.kind] || snap.kind || '—') +
      (snap.windowN ? ' · N=' + snap.windowN : '');

    pauseBtn.disabled = !(st === 'running' || st === 'paused');
    pauseBtn.textContent = st === 'paused' ? '▶ 继续' : '⏸ 暂停';
    stopBtn.disabled = !(st === 'running' || st === 'paused');
  }

  function renderStats(s) {
    $('statRecords').textContent = s.records;
    $('statRenders').textContent = s.renders;
    $('statCoalesced').textContent = s.coalesced;
    $('statRebuilds').textContent = s.geometryRebuilds;
  }

  function renderFrame(f) {
    if (!f) return;
    if (f.points > 0) markConnected();
    curveEmpty.classList.toggle('hidden', f.points > 0);
    heatEmpty.classList.toggle('hidden', f.k > 0);
    $('mRound').textContent = f.round != null ? ('#' + f.round) : '—';
    $('mLoss').textContent = f.loss != null ? Number(f.loss).toFixed(4) : '—';
    $('mAcc').textContent = f.accuracy != null ? (Number(f.accuracy) * 100).toFixed(2) + '%' : '—';
    $('mTotal').textContent = f.total != null ? f.total : '—';
    $('mMax').textContent = f.max != null ? f.max : '—';
    var chips = $('mClasses');
    if (f.classes && f.classes.length) {
      chips.innerHTML = f.classes.map(function (c, i) {
        var diag = f.diag && f.diag[i] != null ? f.diag[i] : '?';
        return '<span class="class-chip">' + escapeHtml(String(c)) + ' · 对角 <b>' + diag + '</b></span>';
      }).join('');
    }
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function addLog(e) {
    var li = document.createElement('li');
    li.className = 'kind-' + (e.kind || 'info');
    var ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = '+' + (e.t / 1000).toFixed(1) + 's';
    var msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = e.text;
    li.appendChild(ts); li.appendChild(msg);
    eventLog.insertBefore(li, eventLog.firstChild);
    while (eventLog.children.length > 40) eventLog.removeChild(eventLog.lastChild);
  }

  monitor.on('state', renderState);
  monitor.on('stats', renderStats);
  monitor.on('frame', renderFrame);
  monitor.on('log', addLog);
  monitor.on('error', function () { /* state snapshot already drives the badge */ });

  // ---- Source parameter construction --------------------------------------
  function currentN() { return clampInt(numberN.value, 1, 200, 12); }

  function buildParams(kind) {
    var pace = PACES[paceSelect.value] || PACES.normal;
    var scenario = scenarioSelect.value;
    var n = currentN();
    var p = { windowN: n, scenario: scenario };
    if (kind === 'builtin') {
      p.roundGapMs = pace.stream.roundMs;
      p.microMs = pace.stream.microMs;
      p.resetGapMs = pace.stream.resetMs;
      p.epochs = 36;
      p.burst = 10;
    } else if (kind === 'jsonl') {
      p.lineMs = pace.lineMs;
      var fileForScenario = {
        'class-change': 'data/sample_metrics_class-change.jsonl',
        three: 'data/sample_metrics_three.jsonl',
        five: 'data/sample_metrics_five.jsonl',
        eight: 'data/sample_metrics_eight.jsonl'
      }[scenario] || 'data/sample_metrics.jsonl';
      p.url = fileForScenario + '?t=' + Date.now();
    } else if (kind === 'live') {
      var q = new URLSearchParams();
      q.set('scenario', scenario);
      q.set('roundMs', String(pace.stream.roundMs));
      q.set('microMs', String(pace.stream.microMs));
      q.set('resetMs', String(pace.stream.resetMs));
      q.set('epochs', '36');
      q.set('burst', '10');
      p.url = '/api/stream?' + q.toString();
    }
    return p;
  }

  var autoFallbackUsed = false;
  var firstFrameSeen = false;
  function markConnected() {
    if (firstFrameSeen) return;
    firstFrameSeen = true;
    var k = monitor.kind;
    var label = SOURCE_LABEL[k] || k;
    if (k === 'live') {
      setConn('<span class="ok-text">✔ 已连接本地 NDJSON 流（' + label + '），指标按帧合并增量渲染；暂停/关闭可释放全部定时器与画布上下文。</span>', 'ok-text');
    } else if (k === 'jsonl') {
      setConn('<span class="ok-text">✔ JSONL 样例回放中（' + label + '），高频记录经 rAF 合并后重绘。</span>', 'ok-text');
    } else if (k === 'builtin') {
      setConn('<span class="ok-text">✔ 内置确定性样例流运行中（seed 固定，轨迹可复现）；突发微更新用于验证同帧合并。</span>', 'ok-text');
    }
  }
  function startKind(kind) {
    firstFrameSeen = false;
    var p = buildParams(kind);
    monitor.start(kind, p);
    if (kind === 'live') {
      setConn('正在连接本地样例流 <code>/api/stream</code> …（由 <code>node tools/sample_generator.js serve</code> 提供）');
    } else if (kind === 'jsonl') {
      setConn('回放本地样例文件 <code>data/sample_metrics.jsonl</code>（可先用 <code>node tools/sample_generator.js generate</code> 重新生成）');
    } else if (kind === 'builtin') {
      setConn('<span class="ok-text">✔ 使用页面内置确定性样例流</span>（无需服务器；相同 seed 轨迹一致，高频微更新用于帧合并验证）');
    } else if (kind === 'manual') {
      setConn('手动模式：在控制台执行 <code>PFMonitor.ingest({...})</code> 或运行 <code>node tools/verify-browser.mjs</code>。');
    }
  }

  function resolveInitial(selected) {
    autoFallbackUsed = false;
    if (selected === 'auto') {
      if (window.location.protocol === 'file:') {
        startKind('builtin');
      } else {
        // Prefer the real local stream server; the monitor reports a source
        // error if nothing answers, and we transparently fall back.
        startKind('live');
      }
    } else {
      startKind(selected);
    }
  }

  // Auto fallback when the live endpoint is unavailable (e.g. plain static server).
  monitor.on('error', function (err) {
    if (sourceSelect.value === 'auto' && monitor.kind === 'live' && !autoFallbackUsed) {
      autoFallbackUsed = true;
      setConn('<span class="warn-text">⚠ 未检测到 /api/stream 本地流服务（' +
        escapeHtml(err.message || '连接失败') + '），已自动切换到内置确定性样例流。</span>');
      // Give the error state a tick to settle, then restart with builtin.
      setTimeout(function () { startKind('builtin'); }, 60);
    } else if (monitor.kind === 'live') {
      setConn('<span class="warn-text">⚠ 实时流连接失败：' + escapeHtml(err.message || '未知错误') +
        '。可改用“页面内置确定性样例流”，或先运行 <code>node tools/sample_generator.js serve</code>。</span>', 'warn-text');
    } else if (monitor.kind === 'jsonl') {
      setConn('<span class="warn-text">⚠ JSONL 样例加载失败：' + escapeHtml(err.message || '未知错误') +
        '。请运行 <code>node tools/sample_generator.js generate</code> 生成 data/sample_metrics.jsonl。</span>', 'warn-text');
    }
  });

  // ---- Control events -----------------------------------------------------
  function applyWindowN(v) {
    var n = clampInt(v, 1, 200, 12);
    numberN.value = String(n);
    rangeN.value = String(Math.max(3, Math.min(30, n)));
    syncRangeFill();
    monitor.setWindowN(n);
  }
  rangeN.addEventListener('input', function () { applyWindowN(rangeN.value); });
  numberN.addEventListener('input', function () { applyWindowN(numberN.value); });
  numberN.addEventListener('change', function () { applyWindowN(numberN.value); });

  pauseBtn.addEventListener('click', function () {
    if (monitor.state === 'running') monitor.pause();
    else if (monitor.state === 'paused') monitor.resume();
  });
  stopBtn.addEventListener('click', function () { monitor.stop(); });
  restartBtn.addEventListener('click', function () {
    var kind = monitor.kind && monitor.kind !== 'auto' ? monitor.kind :
      (sourceSelect.value === 'auto' ? 'builtin' : sourceSelect.value);
    startKind(kind === 'manual' ? 'manual' : kind);
  });

  sourceSelect.addEventListener('change', function () {
    var v = sourceSelect.value;
    autoFallbackUsed = false;
    if (v === 'auto') resolveInitial('auto');
    else startKind(v);
  });

  // Scenario / pace changes apply to the currently active stream kind.
  function restartActiveStream() {
    var k = monitor.kind;
    if (k === 'live' || k === 'jsonl' || k === 'builtin') startKind(k);
  }
  scenarioSelect.addEventListener('change', restartActiveStream);
  paceSelect.addEventListener('change', restartActiveStream);

  // Spacebar = pause/resume when focus is not inside a form control.
  document.addEventListener('keydown', function (e) {
    if (e.code !== 'Space' && e.key !== ' ') return;
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    if (['input', 'select', 'textarea', 'button', 'a'].indexOf(tag) >= 0) return;
    e.preventDefault();
    if (monitor.state === 'running') monitor.pause();
    else if (monitor.state === 'paused') monitor.resume();
  });

  // Initial paint of state readouts even before the first frame.
  renderState(monitor.getStateSnapshot ? monitor.getStateSnapshot() : { state: 'idle', kind: null, windowN: initialN });
  renderStats(monitor.stats);

  if (autostart) resolveInitial(initialSource);
  else {
    setConn('自动启动已关闭（autostart=0）：调用 <code>PFMonitor.start("manual")</code> 或选择数据源。');
  }

  // Expose a tiny convenience for the acceptance console.
  window.PFApp = { startKind: startKind, resolveInitial: resolveInitial, PACES: PACES };
})();
