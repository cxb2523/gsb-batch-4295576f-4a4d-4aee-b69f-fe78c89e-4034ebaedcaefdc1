import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('new local-first controls are present in the document', () => {
  const html = read('index.html');
  for (const id of [
    'welcome-state',
    'welcome-demo-btn',
    'welcome-location-btn',
    'refresh-btn',
    'favorite-btn',
    'favorite-cities',
    'export-data-btn',
    'import-data-input',
    'reset-data-btn',
    'copy-link-btn',
    'native-share-btn',
    'sr-status'
  ]) {
    assert.match(html, new RegExp(`id=["']${id}["']`), `missing #${id}`);
  }
});

test('PWA assets are valid and linked', () => {
  const html = read('index.html');
  const manifest = JSON.parse(read('public/manifest.webmanifest'));
  const serviceWorker = read('public/sw.js');
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.equal(manifest.short_name, 'Atmosphere');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.icons[0].src, '/icon.svg');
  assert.match(serviceWorker, /caches\.open\(CACHE_NAME\)/);
  assert.match(serviceWorker, /event\.respondWith/);
});

test('free feature wiring is present in the application', () => {
  const app = read('app.js');
  for (const marker of [
    'function renderFavorites()',
    'function exportLocalData()',
    'function importLocalData(file)',
    'function resetLocalData()',
    'function loadCityFromShareLink()',
    'navigator.share',
    'navigator.serviceWorker.register',
    "theme === 'system'"
  ]) {
    assert.match(app, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `missing ${marker}`);
  }
});

test('share card renders from one state-aware pipeline', () => {
  const app = read('app.js');
  const html = read('index.html');

  // Single drawing entry point shared by preview, download, and clipboard.
  assert.match(app, /function drawShareCard\(/);
  assert.match(app, /function requestShareCardRender\(/);
  assert.match(app, /function ensureShareCardRendered\(/);
  assert.match(app, /function shareCanvasToBlob\(/);
  assert.match(app, /function getShareCardSignature\(/);
  assert.match(app, /function invalidateShareCardRender\(/);

  // The card palette follows the resolved theme instead of hard-coded dark colors.
  assert.match(app, /function getShareCardPalette\(/);
  assert.match(app, /getResolvedTheme\(\)/);
  assert.doesNotMatch(app, /ctx\.fillStyle\s*=\s*'#1e1e1e'/, 'background must not be hard-coded dark');
  assert.doesNotMatch(app, /ctx\.fillStyle\s*=\s*'#ffffff'/, 'text must not be hard-coded white');

  // Downloads and clipboard both go through the same ensure + toBlob path.
  assert.match(app, /ensureShareCardRendered[\s\S]{0,200}shareCanvasToBlob/);
  assert.match(app, /toBlob/);

  // Closed modals never schedule drawing; open modals repaint on state changes.
  assert.match(app, /function refreshShareCardIfOpen\(/);
  assert.match(app, /if \(!isShareModalOpen\(\)\) return;[\s\S]{0,80}requestShareCardRender\(/);
  assert.match(app, /function closeShareModal\(/);
  assert.match(app, /invalidateShareCardRender\(\)/);

  // Visible feedback instead of silent failure.
  for (const msg of [
    'Could not export the image.',
    'Copying images is not supported',
    'Could not copy the image.',
  ]) {
    assert.ok(app.includes(msg), `missing notice: ${msg}`);
  }

  // Existing buttons and modal structure are kept.
  for (const id of ['share-modal', 'share-canvas', 'share-btn', 'download-image-btn', 'copy-image-btn']) {
    assert.match(html, new RegExp(`id=["']${id}["']`), `missing #${id}`);
  }
});
