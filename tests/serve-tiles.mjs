/*
 * Local HTTP tile server for the browser smoke test.
 *
 * Generates deterministic RainViewer-style PNG tiles on demand so the real
 * Image -> canvas -> getImageData path (with same-origin CORS rules) is
 * exercised without depending on the network.
 *
 *   node tests/serve-tiles.mjs --port 8765 [--root <dir>]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const PORT = Number(argValue('--port', '8765'));
const ROOT = path.resolve(argValue('--root', __dirname));

// --- minimal PNG encoder (RGBA, filter 0) -----------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function encodePNG(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// --- synthetic raw (uncooked, grey) radar tile ----------------------------
function makeTile(size, tileId) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const p = (y * size + x) * 4;
      const cx = x - size / 2, cy = y - size / 2;
      const r = Math.sqrt(cx * cx + cy * cy) / (size / 2);
      if (r > 0.85) continue;
      const band = Math.floor((1 - r) * 6 + (tileId % 3) * 0.35) / 6;
      const v = Math.round(255 * Math.max(0, Math.min(1, band)));
      rgba[p] = v;
      rgba[p + 1] = v;
      rgba[p + 2] = Math.min(255, v + 20);
      rgba[p + 3] = 255;
    }
  }
  return encodePNG(size, size, rgba);
}

const MANIFEST = {
  version: '2.0',
  host: '', // filled with the request origin per-request
  radar: {
    past: [
      { time: 1796570000, path: '/v2/radar/local-a' },
      { time: 1796570600, path: '/v2/radar/local-b' },
      { time: 1796571200, path: '/v2/radar/local-c' }
    ],
    nowcast: []
  },
  satellite: { infrared: [] }
};

const TILE_RE = /^\/v2\/radar\/([a-z0-9-]+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)_(\d+)\.png$/;

const server = http.createServer((req, res) => {
  const origin = `http://${req.headers.host}`;
  if (req.url === '/weather-maps.json') {
    const body = JSON.stringify(Object.assign({}, MANIFEST, { host: origin }));
    res.writeHead(200, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store'
    });
    res.end(body);
    return;
  }
  const tile = TILE_RE.exec(req.url.split('?')[0]);
  if (tile) {
    const size = Number(tile[2]) === 512 ? 512 : 256;
    const z = Number(tile[3]);
    const x = Number(tile[4]);
    const y = Number(tile[5]);
    const tileId = (z * 31 + x * 7 + y) % 7;
    const png = makeTile(size, tileId + 1);
    res.writeHead(200, {
      'content-type': 'image/png',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store'
    });
    res.end(png);
    return;
  }
  // Static files (the harness page + pipeline script).
  const urlPath = req.url.split('?')[0];
  const filePath = path.join(ROOT, urlPath.replace(/^\/+/, ''));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath);
    const type = ext === '.html' ? 'text/html' : ext === '.js' ? 'text/javascript' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'access-control-allow-origin': '*' });
    res.end(data);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`tile-server listening on ${originOf(PORT)} pid=${process.pid}`);
});
function originOf(port) {
  return `http://127.0.0.1:${port}`;
}
