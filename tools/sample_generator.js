#!/usr/bin/env node
/*
 * PerceptaForge — sample_generator.js
 * ----------------------------------------------------------------------------
 * Local sample-data generator AND zero-dependency stream/static server for
 * the training monitor. Uses the same deterministic model as the browser
 * built-in source (src/sampleData.js), so generated JSONL and the in-page
 * stream are schema- and trajectory-compatible.
 *
 * Usage:
 *   node tools/sample_generator.js generate [options]
 *       --out data/sample_metrics.jsonl   output JSONL path
 *       --scenario fixed|class-change|three|five|eight
 *       --seed 20261207 --epochs 36 --burst 10
 *
 *   node tools/sample_generator.js serve [options]
 *       --host 127.0.0.1 --port 8765 --root <repo root>
 *       [stream defaults: --scenario fixed --epochs 36 --burst 10
 *        --round-ms 420 --micro-ms 6 --reset-ms 800]
 *
 * Endpoints:
 *   GET /                         dashboard (index.html) + static assets
 *   GET /api/health               { ok:true }
 *   GET /api/metrics[?...]        full generated record array (snapshot)
 *   GET /api/stream[?...]         live application/x-ndjson, paced bursts
 *   GET /data/sample_metrics*.jsonl  generated sample files
 *
 * The server only binds to localhost by default and serves files from the
 * repository root (path traversal protected). Press Ctrl+C to stop.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const SampleData = require('../src/sampleData.js');

const REPO_ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      let key, val;
      if (eq >= 0) { key = tok.slice(2, eq); val = tok.slice(eq + 1); }
      else { key = tok.slice(2); val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
      args[key] = val;
    } else {
      args._.push(tok);
    }
  }
  return args;
}

function num(v, fb) { const n = Number(v); return Number.isFinite(n) ? n : fb; }

/** Map CLI/query options to SampleData.generateRecords options. */
function generationOptions(argsOrQuery) {
  const a = argsOrQuery || {};
  const scenarioRaw = String(a.scenario || 'fixed');
  // Convenience: class sets as standalone scenarios.
  let scenario = scenarioRaw;
  let classes;
  if (['three', 'five', 'eight'].includes(scenarioRaw)) {
    scenario = 'fixed';
    classes = SampleData.CLASS_SETS[scenarioRaw === 'three' ? 'three' : scenarioRaw === 'five' ? 'five' : 'digits'];
  } else if (scenarioRaw !== 'class-change') {
    scenario = 'fixed';
  }
  const opts = {
    seed: num(a.seed, 20261207),
    scenario: scenario,
    epochs: Math.max(1, Math.floor(num(a.epochs, 36))),
    burst: Math.max(1, Math.floor(num(a.burst, 10))),
    changeAfter: Math.max(1, Math.floor(num(a.changeAfter, 8)))
  };
  if (classes) opts.classes = classes;
  // Pacing hints used by the streamer.
  opts.roundGapMs = num(a.roundMs != null ? a.roundMs : a.roundGapMs, 420);
  opts.microMs = num(a.microMs != null ? a.microMs : a.microMs, 6);
  opts.resetGapMs = num(a.resetMs != null ? a.resetMs : a.resetGapMs, 800);
  return opts;
}

function recordsToJsonl(records) {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

function cmdGenerate(args) {
  const opts = generationOptions(args);
  const out = args.out ? path.resolve(args.out) : path.join(REPO_ROOT, 'data', 'sample_metrics.jsonl');
  const records = SampleData.generateRecords(opts);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, recordsToJsonl(records), 'utf8');
  const metricCount = records.filter((r) => r.type === 'metric').length;
  const resetCount = records.filter((r) => r.type === 'reset').length;
  const bytes = fs.statSync(out).size;
  console.log('[sample-generator] wrote ' + out);
  console.log('[sample-generator] scenario=%s seed=%s epochs=%s burst=%s',
    opts.scenario + (opts.classes ? '(' + opts.classes.length + ' classes)' : ''),
    opts.seed, opts.epochs, opts.burst);
  console.log('[sample-generator] records=%d (metric=%d, reset=%d) bytes=%d',
    records.length, metricCount, resetCount, bytes);
  console.log('[sample-generator] verify: node --test tests/  &&  node tools/verify-browser.mjs');
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function safeJoin(root, urlPathname) {
  const decoded = decodeURIComponent(urlPathname.split('?')[0]);
  const rel = decoded === '/' ? '/index.html' : decoded;
  const target = path.normalize(path.join(root, rel));
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (target !== root && !target.startsWith(rootWithSep)) return null;
  return target;
}

function createServer(root, defaultOpts) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    try {
      if (pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, service: 'perceptaforge-sample-stream', time: new Date().toISOString() }));
        return;
      }

      if (pathname === '/api/metrics') {
        const opts = generationOptions(Object.assign({}, defaultOpts, Object.fromEntries(url.searchParams)));
        const records = SampleData.generateRecords(opts);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(records));
        return;
      }

      if (pathname === '/api/stream') {
        const opts = generationOptions(Object.assign({}, defaultOpts, Object.fromEntries(url.searchParams)));
        const records = SampleData.generateRecords(opts);
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
          'Connection': 'keep-alive'
        });
        let aborted = false;
        req.on('close', () => { aborted = true; });
        req.on('error', () => { aborted = true; });
        let prev = null;
        for (const rec of records) {
          if (aborted) break;
          const delay = SampleData.scheduleDelay(prev, rec, opts);
          if (delay > 0) await sleep(delay);
          if (aborted) break;
          if (!res.writableEnded) res.write(JSON.stringify(rec) + '\n');
          prev = rec;
        }
        if (!aborted && !res.writableEnded) res.end();
        return;
      }

      // Static files.
      const file = safeJoin(root, pathname);
      if (!file) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not found: ' + pathname + '\nTry /index.html');
          return;
        }
        const ext = path.extname(file).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Content-Length': st.size,
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60'
        });
        fs.createReadStream(file).on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          res.end('read error');
        }).pipe(res);
      });
    } catch (err) {
      console.error('[server] handler error:', err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('server error: ' + (err.message || err));
    }
  });
}

function cmdServe(args) {
  const host = args.host || '127.0.0.1';
  const port = Math.floor(num(args.port, 8765));
  const root = args.root ? path.resolve(args.root) : REPO_ROOT;
  const defaultOpts = generationOptions(args);
  const server = createServer(root, defaultOpts);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('[sample-generator] port %d already in use — choose another: --port <n>', port);
    } else {
      console.error('[sample-generator] server error:', err);
    }
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║  PerceptaForge sample data server (local, no deps)      ║');
    console.log('╠══════════════════════════════════════════════════════════╣');
    console.log('║  Dashboard : http://' + host + ':' + port + '/');
    console.log('║  NDJSON    : http://' + host + ':' + port + '/api/stream');
    console.log('║  Snapshot  : http://' + host + ':' + port + '/api/metrics');
    console.log('║  Scenario  : ' + defaultOpts.scenario +
      '  (switch in page toolbar or ?scenario=class-change)');
    console.log('║  Root      : ' + root);
    console.log('║  Stop      : Ctrl+C');
    console.log('╚══════════════════════════════════════════════════════════╝');
  });

  const shutdown = (sig) => {
    console.log('\n[sample-generator] received %s, closing…', sig);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'serve';
  if (command === 'generate' || command === 'gen') cmdGenerate(args);
  else if (command === 'serve' || command === 'start') cmdServe(args);
  else if (command === 'help' || command === '--help' || command === '-h') {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*!?/, '').replace(/^ \* /gm, '').trim());
  } else {
    console.error('Unknown command: ' + command + '\nUse: generate | serve | help');
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { createServer, generationOptions, parseArgs, recordsToJsonl, REPO_ROOT };
