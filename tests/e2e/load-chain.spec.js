// End-to-end coverage for the single cancelable image-loading chain in
// site/js/pixelate.js + site/js/image-load-chain.js.
//
// The tests install a gate over window.createImageBitmap before page scripts
// run. Each decode call is recorded and its app-visible promise stays pending
// until the test calls release()/fail(), so completion order is fully
// deterministic: no real timer or network race is relied upon.
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

function watchForErrors(page) {
  const errors = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => errors.push(`failed: ${request.url()}`));
  return errors;
}

// Installs the decode gate. Self-contained: runs in the page realm.
async function installBitmapGate(page) {
  await page.addInitScript(() => {
    const original = window.createImageBitmap ? window.createImageBitmap.bind(window) : null;
    window.__bitmapGate = { calls: [] };
    if (!original) return;
    window.createImageBitmap = function patchedCreateImageBitmap(source, ...rest) {
      const call = {
        id: window.__bitmapGate.calls.length,
        source: source instanceof File
          ? `file:${source.name}`
          : source instanceof HTMLImageElement
            ? 'image-element'
            : typeof source,
        closed: false,
        released: false,
      };
      window.__bitmapGate.calls.push(call);

      // Start the real decode immediately; the gate only holds the result back
      // from the application until the test chooses an ordering. Attach a
      // no-op handler right away so a decode that rejects before release/fail
      // is observed (it is re-awaited there) and never reports as unhandled.
      const realDecode = original(source, ...rest);
      realDecode.catch(() => { /* handled below by release/fail */ });
      let resolveGate;
      let rejectGate;
      const gate = new Promise((resolve, reject) => {
        resolveGate = resolve;
        rejectGate = reject;
      });

      call.release = async () => {
        const bitmap = await realDecode;
        const originalClose = typeof bitmap.close === 'function' ? bitmap.close.bind(bitmap) : null;
        if (originalClose) {
          bitmap.close = () => {
            call.closed = true;
            try { originalClose(); } catch { /* already closed */ }
          };
        }
        call.bitmapWidth = bitmap.width;
        call.bitmapHeight = bitmap.height;
        call.released = true;
        resolveGate(bitmap);
        return call;
      };

      call.fail = async (message) => {
        try {
          const bitmap = await realDecode;
          if (bitmap && typeof bitmap.close === 'function') bitmap.close();
        } catch {
          // The underlying decode rejected, which is what we are simulating.
        }
        rejectGate(new Error(message || 'injected createImageBitmap failure'));
      };

      return gate;
    };
  });
}

const callCount = (page) => page.evaluate(() => window.__bitmapGate.calls.length);
const stateSnapshot = (page) => page.evaluate(() => window.__pixelate.state);

async function centerPixel(page) {
  return page.locator('#canvas').evaluate((canvas) => {
    const data = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return [data[0], data[1], data[2], data[3]];
  });
}

async function canvasBlank(page) {
  return page.locator('#canvas').evaluate((canvas) => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    return data.every((value) => value === 0);
  });
}

// Deterministic checksum of the visible canvas, so re-renders can be compared.
async function canvasChecksum(page) {
  return page.locator('#canvas').evaluate((canvas) => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i += 1) {
      hash ^= data[i];
      hash = Math.imul(hash, 0x01000193);
    }
    return `${(hash >>> 0).toString(16)}:${canvas.width}x${canvas.height}`;
  });
}

// Makes a solid-color PNG of the given size inside the browser. Uses a regular
// canvas (not OffscreenCanvas, which the Playwright WebKit build does not expose).
async function makeSolidPng(page, width, height, [red, green, blue]) {
  const dataUrl = await page.evaluate(([w, h, r, g, b]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    context.fillStyle = `rgb(${r},${g},${b})`;
    context.fillRect(0, 0, w, h);
    return canvas.toDataURL('image/png');
  }, [width, height, red, green, blue]);
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

// A black/white checkerboard so different block sizes produce different pixels.
async function makeCheckerPng(page, width, height) {
  const dataUrl = await page.evaluate(([w, h]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    const cell = 8;
    for (let y = 0; y < h; y += cell) {
      for (let x = 0; x < w; x += cell) {
        context.fillStyle = ((x / cell + y / cell) % 2 === 0) ? '#000000' : '#ffffff';
        context.fillRect(x, y, cell, cell);
      }
    }
    return canvas.toDataURL('image/png');
  }, [width, height]);
  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

// Width and height from a PNG's IHDR chunk.
const pngSize = (bytes) => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

test('out-of-order decodes: the newest selection wins and late older bitmaps are closed and discarded', async ({ page }) => {
  const errors = watchForErrors(page);
  await installBitmapGate(page);
  await page.goto('/');

  // Call 0 is the example picture, started automatically and held pending.
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(1);

  const red = await makeSolidPng(page, 500, 400, [255, 0, 0]);
  const blue = await makeSolidPng(page, 600, 300, [0, 0, 255]);
  await page.locator('#file').setInputFiles({ name: 'first-red.png', mimeType: 'image/png', buffer: red });
  await page.locator('#file').setInputFiles({ name: 'second-blue.png', mimeType: 'image/png', buffer: blue });

  // Calls: 0 example, 1 first-red (older), 2 second-blue (newest).
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(3);
  const sources = await page.evaluate(() => window.__bitmapGate.calls.map((call) => call.source));
  expect(sources).toEqual(['image-element', 'file:first-red.png', 'file:second-blue.png']);

  // Let the underlying decodes finish and attach their close spies.
  await page.waitForFunction(() => window.__bitmapGate.calls.every((call) => typeof call.release === 'function'));

  // Settle the newest request first.
  await page.evaluate(() => window.__bitmapGate.calls[2].release());
  await expect(page.locator('#status')).toHaveText('Pixelating second-blue.png');
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: true, name: 'second-blue.png', originalWidth: 600, originalHeight: 300 });
  expect(await centerPixel(page)).toEqual([0, 0, 255, 255]);

  // The older red decode completes late: it must be closed and must not overwrite.
  await page.evaluate(() => window.__bitmapGate.calls[1].release());
  await expect.poll(() => page.evaluate(() => window.__bitmapGate.calls[1].closed), { timeout: 5000 }).toBe(true);
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: true, name: 'second-blue.png', originalWidth: 600, originalHeight: 300 });
  await expect(page.locator('#status')).toHaveText('Pixelating second-blue.png');
  expect(await centerPixel(page)).toEqual([0, 0, 255, 255]);

  // The example result arriving last is stale too and is discarded.
  await page.evaluate(() => window.__bitmapGate.calls[0].release());
  await expect.poll(() => page.evaluate(() => window.__bitmapGate.calls[0].closed), { timeout: 5000 }).toBe(true);
  await expect(page.locator('#status')).toHaveText('Pixelating second-blue.png');
  expect(await centerPixel(page)).toEqual([0, 0, 255, 255]);
  await expect.poll(() => stateSnapshot(page)).toMatchObject({ name: 'second-blue.png' });

  // Export still uses the newest image's original dimensions and file name.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#download').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/second-blue-pixelated\.png$/);
  expect(pngSize(await readFile(await download.path()))).toEqual({ width: 600, height: 300 });
  expect(errors).toEqual([]);
});

test('a failed newest load resets every state field, blocks export of the old image, and a reload recovers', async ({ page }) => {
  const errors = watchForErrors(page);
  await installBitmapGate(page);
  await page.goto('/');
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(1); // example held

  // First load a good image so there is a previous picture to fall back from.
  const good = await makeSolidPng(page, 800, 600, [12, 200, 60]);
  await page.locator('#file').setInputFiles({ name: 'good-photo.png', mimeType: 'image/png', buffer: good });
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(2);
  await page.evaluate(() => window.__bitmapGate.calls[1].release());
  await expect(page.locator('#status')).toHaveText('Pixelating good-photo.png');
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: true, name: 'good-photo.png', originalWidth: 800, originalHeight: 600 });
  await expect(page.locator('#download')).toBeEnabled();
  expect(await centerPixel(page)).toEqual([12, 200, 60, 255]);

  // Select a file whose decode fails while it is the newest request.
  await page.locator('#file').setInputFiles({ name: 'corrupt.png', mimeType: 'image/png', buffer: Buffer.from('not a real png') });
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(3);
  await page.evaluate(() => window.__bitmapGate.calls[2].fail('simulated decode failure'));

  await expect(page.locator('#status')).toContainText("Couldn't open corrupt.png");
  await expect(page.locator('#status')).toContainText('simulated decode failure');

  // Canvas, button, original dimensions and file name are all back to empty.
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: false, name: '', originalWidth: 0, originalHeight: 0 });
  await expect(page.locator('#download')).toBeDisabled();
  await expect(page.locator('#canvas')).toHaveAttribute('aria-label', 'No picture loaded');
  expect(await canvasBlank(page)).toBe(true);

  // Even a synthetic click that reaches the handler must refuse to export the
  // previous image (the handler guards on the committed current state).
  const downloadIfAny = page.waitForEvent('download', { timeout: 1000 }).then((download) => download).catch(() => null);
  await page.locator('#download').dispatchEvent('click');
  expect(await downloadIfAny).toBeNull();

  // Reloading a new image works through the same chain and Save writes that one.
  const reloaded = await makeSolidPng(page, 420, 260, [255, 0, 200]);
  await page.locator('#file').setInputFiles({ name: 'reloaded.png', mimeType: 'image/png', buffer: reloaded });
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(4);
  await page.evaluate(() => window.__bitmapGate.calls[3].release());
  await expect(page.locator('#status')).toHaveText('Pixelating reloaded.png');
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: true, name: 'reloaded.png', originalWidth: 420, originalHeight: 260 });
  await expect(page.locator('#download')).toBeEnabled();
  expect(await centerPixel(page)).toEqual([255, 0, 200, 255]);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#download').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/reloaded-pixelated\.png$/);
  expect(pngSize(await readFile(await download.path()))).toEqual({ width: 420, height: 260 });

  // The held example result settling after all of this is still stale and closed;
  // it must not bring the example back over the reloaded picture. The status may
  // already show the Save confirmation from the export above.
  await page.evaluate(() => window.__bitmapGate.calls[0].release());
  await expect.poll(() => page.evaluate(() => window.__bitmapGate.calls[0].closed), { timeout: 5000 }).toBe(true);
  await expect(page.locator('#status')).not.toHaveText('Pixelating lil-bub.jpg');
  await expect(page.locator('#status')).toContainText('reloaded-pixelated.png');
  await expect.poll(() => stateSnapshot(page)).toMatchObject({ name: 'reloaded.png' });
  expect(errors).toEqual([]);
});

test('moving the slider with no image does not error and a reload renders at the current slider value', async ({ page }) => {
  const errors = watchForErrors(page);
  await installBitmapGate(page);
  await page.goto('/');
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(1); // example decode held -> empty page

  // No picture: the slider still updates its readout and the app stays healthy.
  await page.locator('#block-size').fill('80');
  await expect(page.locator('#block-size-value')).toHaveText('80px');
  await expect.poll(() => stateSnapshot(page)).toEqual({ hasImage: false, name: '', originalWidth: 0, originalHeight: 0 });

  // The example then loads and must render at the slider's current value (80),
  // not the HTML default of 24.
  await page.evaluate(() => window.__bitmapGate.calls[0].release());
  await expect(page.locator('#status')).toHaveText('Pixelating lil-bub.jpg');
  await expect.poll(() => stateSnapshot(page)).toMatchObject({ hasImage: true, name: 'lil-bub.jpg' });
  await expect(page.locator('#block-size-value')).toHaveText('80px');
  const exampleAt80 = await canvasChecksum(page);

  // The slider genuinely drives the render, and returning to 80 is deterministic.
  await page.locator('#block-size').fill('24');
  await expect(page.locator('#block-size-value')).toHaveText('24px');
  const exampleAt24 = await canvasChecksum(page);
  expect(exampleAt24).not.toBe(exampleAt80);
  await page.locator('#block-size').fill('80');
  await expect(page.locator('#block-size-value')).toHaveText('80px');
  await expect.poll(() => canvasChecksum(page)).toBe(exampleAt80);

  // Reloading a different photo keeps the current slider value and renders at it.
  const checker = await makeCheckerPng(page, 240, 240);
  await page.locator('#file').setInputFiles({ name: 'checker.png', mimeType: 'image/png', buffer: checker });
  // The checker decode is held by the gate until released (call 1: call 0 was demo).
  await expect.poll(() => callCount(page), { timeout: 10000 }).toBe(2);
  await page.evaluate(() => window.__bitmapGate.calls[1].release());
  await expect(page.locator('#status')).toHaveText('Pixelating checker.png');
  await expect(page.locator('#block-size-value')).toHaveText('80px');
  const checkerAt80 = await canvasChecksum(page);

  await page.locator('#block-size').fill('4');
  await expect(page.locator('#block-size-value')).toHaveText('4px');
  await expect.poll(() => canvasChecksum(page)).not.toBe(checkerAt80);
  await page.locator('#block-size').fill('80');
  await expect(page.locator('#block-size-value')).toHaveText('80px');
  await expect.poll(() => canvasChecksum(page)).toBe(checkerAt80);

  expect(errors).toEqual([]);
});
