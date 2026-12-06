#!/usr/bin/env node
/*
 * PerceptaForge — verify-browser.mjs
 * ----------------------------------------------------------------------------
 * Headless browser acceptance verifier (zero npm dependencies; uses the global
 * WebSocket/fetch in Node >= 22 and the Chrome/Edge DevTools Protocol).
 *
 * It:
 *   1. starts tools/sample_generator.js serve on a local port,
 *   2. launches the installed Chrome/Edge with an isolated profile and a
 *      random DevTools port,
 *   3. drives the real page and asserts acceptance checks A1..A6:
 *        A1  live stream renders curves + heatmap with matching labels,
 *        A2  heat cell colours follow the current matrix max (pixel sampling),
 *        A3  N-window eviction + tick rounds match surviving points,
 *        A4  3 -> 5 class change rebuilds bitmap/geometry and clears,
 *        A5  5 synchronous ingests => exactly one repaint, 4 merges,
 *        A6  pause/stop/natural-close freeze repaints and release rAF/timers/ctx,
 *        plus JSONL replay and file:// builtin fallback smoke checks,
 *   4. writes screenshots + a JSON report and exits non-zero on failure.
 *
 * Usage:
 *   node tools/verify-browser.mjs [--port 8791] [--shots <dir>] [--browser <path>]
 *
 * Cleanup only terminates the PIDs this script itself spawned (server + the
 * browser launched with its own isolated --user-data-dir).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const a = { port: 0, shots: path.join(os.tmpdir(), 'perceptaforge-verify-shots') };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--port') a.port = Number(argv[++i]);
    else if (t.startsWith('--port=')) a.port = Number(t.split('=')[1]);
    else if (t === '--shots') a.shots = argv[++i];
    else if (t.startsWith('--shots=')) a.shots = t.split('=')[1];
    else if (t === '--browser') a.browser = argv[++i];
    else if (t.startsWith('--browser=')) a.browser = t.split('=')[1];
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));
fs.mkdirSync(args.shots, { recursive: true });

/** Reserve a free localhost port (the host is shared with other benchmark tasks). */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}
const SERVER_PORT = args.port || (await getFreePort());

const results = [];
function check(id, ok, detail) {
  results.push({ id, ok: !!ok, detail: String(detail || '') });
  console.log((ok ? '  PASS ' : '  FAIL ') + id + '  ' + (detail || ''));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, label = 'condition') {
  const deadline = Date.now() + timeout;
  let lastErr;
  while (Date.now() < deadline) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(120);
  }
  throw new Error('timeout waiting for ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}

function findBrowser() {
  if (args.browser && fs.existsSync(args.browser)) return args.browser;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function killTree(pid) {
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  try { spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* best effort */ }
}

// ---------------- start sample server ----------------
const server = spawn(process.execPath, [path.join(REPO_ROOT, 'tools', 'sample_generator.js'), 'serve', '--port', String(SERVER_PORT), '--host', '127.0.0.1'], {
  cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe']
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

async function waitServer() {
  const url = 'http://127.0.0.1:' + SERVER_PORT + '/api/health';
  await waitFor(async () => {
    try { const r = await fetch(url); const j = await r.json(); return j.ok === true; } catch { return false; }
  }, 12000, 'sample server health');
}

// ---------------- launch browser ----------------
const browserPath = findBrowser();
if (!browserPath) {
  console.error('No Chrome/Edge found; set --browser <path>');
  killTree(server.pid);
  process.exit(2);
}
const profileDir = path.join(os.tmpdir(), 'perceptaforge-cdp-profile-' + process.pid);
fs.mkdirSync(profileDir, { recursive: true });
const browser = spawn(browserPath, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-background-networking',
  '--force-device-scale-factor=1',
  '--hide-scrollbars',
  '--remote-debugging-port=0',
  '--remote-allow-origins=*',
  '--user-data-dir=' + profileDir,
  '--window-size=1440,1000',
  'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'] });
let browserLog = '';
browser.stdout.on('data', () => { /* drain */ });
browser.stderr.on('data', (d) => { browserLog += d.toString(); });

const consoleErrors = [];
let ws = null;
try {
  await waitServer();

  // Discover the DevTools port via DevToolsActivePort (port=0 => ephemeral).
  const activePortFile = path.join(profileDir, 'DevToolsActivePort');
  let cdpPort = null;
  await waitFor(() => {
    try {
      const txt = fs.readFileSync(activePortFile, 'utf8');
      cdpPort = Number(txt.split(/\r?\n/)[0]);
      return cdpPort > 0;
    } catch { return false; }
  }, 15000, 'DevToolsActivePort');

  const version = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/version')).json();
  const list = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json();
  const pageTarget = list.find((t) => t.type === 'page') || list[0];
  if (!pageTarget || !pageTarget.webSocketDebuggerUrl) throw new Error('no page target: ' + JSON.stringify(list).slice(0, 300));

  // ---------------- minimal CDP client ----------------
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
  });
  let msgId = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error))); else p.resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const ed = m.params.exceptionDetails || {};
      consoleErrors.push('exception: ' + (ed.exception && ed.exception.description || ed.text));
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      const text = (m.params.args || []).map((a) => a.description || a.value || '').join(' ');
      if (!/favicon/i.test(text)) consoleErrors.push('console.error: ' + text.slice(0, 300));
    }
  });
  function send(method, params = {}) {
    const id = ++msgId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 20000 });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
  async function navigate(url) {
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url });
    await waitFor(async () => {
      try { return await evalJs('!!window.PFMonitor'); } catch { return false; }
    }, 15000, 'PFMonitor at ' + url);
    await sleep(300);
  }
  async function shot(name) {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(args.shots, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('  screenshot -> ' + file);
    return file;
  }
  async function waitRafTwice() {
    await evalJs('new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))');
  }
  // Sample a device pixel of a heat cell at a fill-only offset.
  async function sampleHeatCell(i, j, oxOff = 5, oyOff = 5) {
    return evalJs(`(() => {
      const m = window.PFMonitor; const h = m.heat; const L = h.layout;
      const cv = h.canvas; const ctx = cv.getContext('2d');
      const dpr = h.dpr || 1;
      const x = L.ox + ${Number(j)} * L.cell + ${Number(oxOff)};
      const y = L.oy + ${Number(i)} * L.cell + ${Number(oyOff)};
      const px = Math.round(x * dpr), py = Math.round(y * dpr);
      const d = ctx.getImageData(px, py, 1, 1).data;
      return [d[0], d[1], d[2], d[3]];
    })()`);
  }
  function closeTo(a, b, tol) { return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol; }

  // ================= Phase 1: live stream (A1/A2 natural) =================
  console.log('\n[1] live stream against ' + 'http://127.0.0.1:' + SERVER_PORT + '/');
  await navigate('http://127.0.0.1:' + SERVER_PORT + '/index.html');
  await waitFor(async () => {
    const s = await evalJs('PFMonitor.stats');
    return s.records >= 40 && (await evalJs('PFMonitor.store.classCount()')) === 4;
  }, 20000, 'live records flowing');
  await waitFor(async () => (await evalJs('!!PFMonitor.lastFrame && PFMonitor.lastFrame.points >= 5')), 10000, 'curves rendered');
  await sleep(1500);
  const liveInfo = await evalJs(`(() => {
    const m = window.PFMonitor;
    const cv = m.heat.canvas, ctx = cv.getContext('2d');
    const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let opaque = 0;
    for (let i = 3; i < img.length; i += 4) if (img[i] > 20) opaque++;
    const cc = m.curve.canvas, cctx = cc.getContext('2d');
    const cimg = cctx.getImageData(0, 0, cc.width, cc.height).data;
    let cOpaque = 0;
    for (let i = 3; i < cimg.length; i += 4) if (cimg[i] > 20) cOpaque++;
    return { stats: m.stats, state: m.state, k: m.store.classCount(),
      classes: m.store.classes, heatOpaquePixels: opaque, curveOpaquePixels: cOpaque,
      heatRebuilds: m.heat.rebuildCount, curveTicks: m.curve.lastTickRounds };
  })()`);
  check('A1', liveInfo.heatOpaquePixels > 5000 && liveInfo.curveOpaquePixels > 3000 &&
    liveInfo.k === 4 && liveInfo.classes.join(',') === 'cat,dog,bird,fish',
    `heatPx=${liveInfo.heatOpaquePixels} curvePx=${liveInfo.curveOpaquePixels} k=${liveInfo.k} classes=${liveInfo.classes.join('/')} renders=${liveInfo.stats.renders}`);
  check('A5-natural', liveInfo.stats.coalesced > 0,
    `records=${liveInfo.stats.records} renders=${liveInfo.stats.renders} coalesced=${liveInfo.stats.coalesced} (burst pacing merges)`);
  await shot('01-live-fixed.png');

  // A2 pixel colour normalisation on the live matrix: max cell must be deepest.
  // Sample the actual max cell and a low cell via the helper with real indices.
  const maxIdx = await evalJs(`(() => { const m=PFMonitor; const mat=m.store.matrix; let mi=0,mj=0;
    for(let i=0;i<m.store.classCount();i++)for(let j=0;j<m.store.classCount();j++) if(mat[i][j]===m.store.maxCount){mi=i;mj=j;} return [mi,mj]; })()`);
  const maxPx = await sampleHeatCell(maxIdx[0], maxIdx[1]);
  const deep = [9, 44, 102];
  check('A2-live-max-deepest', closeTo(maxPx, deep, 26),
    `max cell(${maxIdx[0]},${maxIdx[1]}) px=${JSON.stringify(maxPx)} expected≈${JSON.stringify(deep)}`);

  // ================= Phase 2: manual deterministic A3/A4/A5/A6 =================
  console.log('\n[2] deterministic manual injection (A3/A4/A5/A6)');
  await navigate('http://127.0.0.1:' + SERVER_PORT + '/index.html?source=manual&autostart=0&n=3');
  await evalJs('PFMonitor.start("manual")');
  await waitRafTwice();

  // A5: 5 synchronous pushes -> 1 repaint, 4 coalesced.
  await evalJs('PFMonitor.resetStats()');
  const a5 = await evalJs(`(() => {
    const m = window.PFMonitor;
    for (let r = 1; r <= 5; r++) {
      m.ingest({ v:1, type:'metric', seq:r, session:0, round:r, micro:0, burst:1,
        loss: 2 - r*0.2, accuracy: 0.4 + r*0.08, classes:['a','b','c'],
        confusion: Array.from({length:3},(_,i)=>Array.from({length:3},(_,j)=>(i===j?10+r:r))), total: 40 });
    }
    return { pendingAfterBurst: m.scheduler.pending, coalescedImmediate: m.stats.coalesced };
  })()`);
  await waitRafTwice();
  const a5after = await evalJs('PFMonitor.stats');
  check('A5', a5.pendingAfterBurst === true && a5after.renders === 1 && a5after.coalesced === 4,
    `pending=${a5.pendingAfterBurst} renders=${a5after.renders} coalesced=${a5after.coalesced} records=${a5after.records}`);

  // A3: already N=3; push rounds 1..6 (we pushed 1..5 above; push 6..8 to exceed).
  await evalJs(`(() => { const m=PFMonitor;
    for (let r=6;r<=8;r++) m.ingest({v:1,type:'metric',seq:100+r,session:0,round:r,micro:0,burst:1,
      loss:0.5,accuracy:0.8,classes:['a','b','c'],
      confusion:[[20,1,0],[0,22,2],[1,1,24]],total:51}); })()`);
  await waitRafTwice();
  const a3 = await evalJs(`({ rounds: PFMonitor.store.visiblePoints().map(p=>p.round), ticks: PFMonitor.curve.lastTickRounds })`);
  check('A3', JSON.stringify(a3.rounds) === JSON.stringify([6, 7, 8]) && JSON.stringify(a3.ticks) === JSON.stringify([6, 7, 8]),
    `surviving rounds=${JSON.stringify(a3.rounds)} tick rounds=${JSON.stringify(a3.ticks)}`);

  // A2 pixel-level normalization with a known matrix.
  await evalJs(`PFMonitor.ingest({v:1,type:'metric',seq:900,session:0,round:9,micro:0,burst:1,loss:0.4,accuracy:0.9,
    classes:['a','b','c'], confusion:[[10,0,0],[0,40,0],[0,0,100]], total:150})`);
  await waitRafTwice();
  const pxMax = await sampleHeatCell(2, 2);
  const pxMid = await sampleHeatCell(1, 1);
  check('A2-normalization', closeTo(pxMax, [9, 44, 102], 22) && closeTo(pxMid, [128, 171, 224], 26),
    `max(100)->${JSON.stringify(pxMax)} ≈rgb(9,44,102); mid(40/100=.4)->${JSON.stringify(pxMid)} ≈rgb(128,171,224)`);

  // A4: 3 -> 5 class change with clear spy + rebuild assertions.
  const a4before = await evalJs('PFMonitor.heat.rebuildCount');
  const clearSpy = await evalJs(`(() => {
    const ctx = PFMonitor.heat.canvas.getContext('2d');
    const orig = ctx.clearRect.bind(ctx);
    window.__clearCount = 0;
    ctx.clearRect = (...a) => { window.__clearCount++; return orig(...a); };
    return true;
  })()`);
  await evalJs(`PFMonitor.ingest({v:1,type:'reset',session:1,round:1,classes:['c1','c2','c3','c4','c5']})`);
  for (let r = 1; r <= 4; r++) {
    await evalJs(`PFMonitor.ingest({v:1,type:'metric',seq:${200 + r},session:1,round:${r},micro:0,burst:1,
      loss:0.3,accuracy:0.92,classes:['c1','c2','c3','c4','c5'],
      confusion:Array.from({length:5},(_,i)=>Array.from({length:5},(_,j)=>(i===j?20+${r}:1))),total:120})`);
  }
  await waitRafTwice();
  const a4 = await evalJs(`({ k: PFMonitor.store.classCount(), classes: PFMonitor.store.classes,
    rebuilds: PFMonitor.heat.rebuildCount, before: ${a4before}, layoutK: PFMonitor.heat.layout.K,
    clears: window.__clearCount, canvasW: PFMonitor.heat.canvas.width })`);
  check('A4', a4.k === 5 && a4.layoutK === 5 && a4.rebuilds > a4.before && a4.clears >= 1 &&
    JSON.stringify(a4.classes) === JSON.stringify(['c1','c2','c3','c4','c5']),
    `k=${a4.k} rebuilds ${a4.before}->${a4.rebuilds} clearRectCalls=${a4.clears} canvasW=${a4.canvasW}`);
  await shot('02-class-change-5.png');

  // A6 pause: no repaint, resources released.
  const rendersAtPause = await evalJs('PFMonitor.stats.renders');
  const paused = await evalJs('PFMonitor.pause()');
  const lPause = await evalJs('PFMonitor.lifecycle()');
  await sleep(900);
  const rendersAfterPause = await evalJs('PFMonitor.stats.renders');
  check('A6-pause', paused === true && lPause.state === 'paused' && lPause.rafPending === false &&
    lPause.rafRunning === false && lPause.timerCount === 0 && lPause.contextsReleased === true &&
    rendersAfterPause === rendersAtPause,
    `lifecycle=${JSON.stringify({ state: lPause.state, rafPending: lPause.rafPending, rafRunning: lPause.rafRunning, timers: lPause.timerCount, ctxReleased: lPause.contextsReleased })} renders ${rendersAtPause}->${rendersAfterPause}`);

  // A6 stop: terminal.
  const rendersAtStop = await evalJs('PFMonitor.stats.renders');
  await evalJs('PFMonitor.stop()');
  const lStop = await evalJs('PFMonitor.lifecycle()');
  await sleep(600);
  const rendersAfterStop = await evalJs('PFMonitor.stats.renders');
  check('A6-stop', lStop.state === 'stopped' && lStop.rafPending === false && lStop.timerCount === 0 &&
    lStop.contextsReleased === true && rendersAfterStop === rendersAtStop,
    `state=${lStop.state} timers=${lStop.timerCount} ctxReleased=${lStop.contextsReleased} renders ${rendersAtStop}->${rendersAfterStop}`);
  await shot('03-manual-stopped.png');

  // A6 natural source close via builtin generator (finite stream -> ended).
  await evalJs(`PFMonitor.start('builtin', { scenario:'fixed', epochs:2, burst:3,
    roundGapMs:20, microMs:2, resetGapMs:10, initialDelayMs:0 })`);
  await waitFor(async () => (await evalJs('PFMonitor.state')) === 'ended', 12000, 'builtin stream end');
  await waitRafTwice();
  const lEnd = await evalJs('PFMonitor.lifecycle()');
  const rEnd1 = await evalJs('PFMonitor.stats.renders');
  await sleep(700);
  const rEnd2 = await evalJs('PFMonitor.stats.renders');
  check('A6-source-close', lEnd.state === 'ended' && lEnd.timerCount === 0 &&
    lEnd.contextsReleased === true && rEnd1 === rEnd2,
    `state=ended timers=${lEnd.timerCount} ctxReleased=${lEnd.contextsReleased} renders frozen ${rEnd1}->${rEnd2}`);
  await shot('04-builtin-ended.png');

  // ================= Phase 3: JSONL replay over HTTP =================
  console.log('\n[3] JSONL replay mode');
  await navigate('http://127.0.0.1:' + SERVER_PORT + '/index.html?source=jsonl&scenario=class-change');
  await waitFor(async () => (await evalJs('PFMonitor.state')) === 'ended', 20000, 'jsonl replay end');
  const jsonl = await evalJs(`({ k: PFMonitor.store.classCount(), renders: PFMonitor.stats.renders,
    records: PFMonitor.stats.records, heatPx: (() => { const c=PFMonitor.heat.canvas,x=c.getContext('2d').getImageData(0,0,c.width,c.height).data; let n=0; for(let i=3;i<x.length;i+=4) if(x[i]>20)n++; return n; })() })`);
  // The class-change fixture contains a reset to 5 classes; final K must be 5.
  check('JSONL-replay', jsonl.k === 5 && jsonl.renders > 0 && jsonl.records >= 360 && jsonl.heatPx > 5000,
    `k=${jsonl.k} records=${jsonl.records} renders=${jsonl.renders} heatPx=${jsonl.heatPx}`);
  await shot('05-jsonl-class-change.png');

  // ================= Phase 4: file:// builtin fallback =================
  console.log('\n[4] file:// direct open (builtin fallback)');
  const fileUrl = 'file:///' + path.join(REPO_ROOT, 'index.html').replace(/\\/g, '/');
  await navigate(fileUrl);
  await waitFor(async () => {
    const st = await evalJs('PFMonitor.stats');
    return st.records >= 20 && (await evalJs('PFMonitor.state')) === 'running';
  }, 15000, 'file:// builtin stream');
  const fileInfo = await evalJs(`({ kind: PFMonitor.kind, records: PFMonitor.stats.records, k: PFMonitor.store.classCount(),
    curvePx: (() => { const c=PFMonitor.curve.canvas,x=c.getContext('2d').getImageData(0,0,c.width,c.height).data; let n=0; for(let i=3;i<x.length;i+=4) if(x[i]>20)n++; return n; })() })`);
  check('file-open', fileInfo.kind === 'builtin' && fileInfo.k === 4 && fileInfo.curvePx > 2000,
    `kind=${fileInfo.kind} k=${fileInfo.k} records=${fileInfo.records} curvePx=${fileInfo.curvePx}`);
  await shot('06-file-builtin.png');

  // Console error gate (ignore favicon noise and expected fallback messages).
  const realErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*404/i.test(e));
  check('no-page-errors', realErrors.length === 0, realErrors.length ? realErrors.slice(0, 3).join(' | ') : 'no uncaught exceptions / console errors');

  try { ws.close(); } catch { /* noop */ }
} catch (err) {
  console.error('\nVERIFIER FATAL:', err && err.stack || err);
  if (browserLog) console.error('--- browser stderr (tail) ---\n' + browserLog.slice(-2000));
  if (serverLog) console.error('--- server log (tail) ---\n' + serverLog.slice(-1200));
  results.push({ id: 'VERIFIER', ok: false, detail: String(err && err.message || err) });
} finally {
  try {
    fs.writeFileSync(path.join(args.shots, 'verify-report.json'), JSON.stringify({
      at: new Date().toISOString(), results, consoleErrors
    }, null, 2), 'utf8');
  } catch (reportErr) {
    console.error('report write failed:', reportErr && reportErr.message);
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n========================================');
  console.log(`Checks: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    console.log('FAILED:');
    failed.forEach((r) => console.log('  - ' + r.id + ': ' + r.detail));
  }
  console.log('Artifacts/report: ' + args.shots);
  // Cleanup only processes we spawned (by recorded PID tree).
  try { killTree(browser.pid); } catch { /* noop */ }
  try { killTree(server.pid); } catch { /* noop */ }
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* profile may lock */ }
  process.exit(failed.length ? 1 : 0);
}
