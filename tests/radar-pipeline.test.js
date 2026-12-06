/*
 * Node-level acceptance checks for the radar tile pipeline.
 *
 * The pipeline is DOM-free apart from canvas helpers, so the raster stages can
 * be verified directly.  Run with:
 *   node --test tests/radar-pipeline.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const RP = require('../radar-pipeline.js');

const SIZE = 16;

// A source tile in RainViewer's own "raw" grey style: a left-to-right
// intensity ramp, with the first two columns fully transparent.
function makeSourceTile(size) {
    const data = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const p = (y * size + x) * 4;
            if (x < 2) continue; // transparent margin
            const v = Math.round((x / (size - 1)) * 255);
            data[p] = v;
            data[p + 1] = v;
            data[p + 2] = v;
            data[p + 3] = 255;
        }
    }
    return { width: size, height: size, data };
}

function firstOpaquePixel(image) {
    for (let p = 0; p < image.data.length; p += 4) {
        if (image.data[p + 3] > 0) return [image.data[p], image.data[p + 1], image.data[p + 2], image.data[p + 3]];
    }
    return null;
}

function pixelAt(image, x, y) {
    const p = (y * image.width + x) * 4;
    return Array.from(image.data.slice(p, p + 4));
}

test('existing tile re-colours when the colour scheme changes', () => {
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    for (const x of [4, 8, 12]) {
        const original = RP.renderTile(source, { colorScheme: 6, smoothing: false, outputSize: SIZE });
        const fruit = RP.renderTile(source, { colorScheme: 1, smoothing: false, outputSize: SIZE });
        const pxOriginal = pixelAt(original, x, 4);
        const pxFruit = pixelAt(fruit, x, 4);
        assert.notDeepEqual(pxOriginal, pxFruit, `pixel ${x} must be re-coloured for a different palette`);
    }
});

test('same source renders identical pixels for identical state (reproducible)', () => {
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    const a = RP.renderTile(source, { colorScheme: 6, smoothing: true, outputSize: SIZE });
    const b = RP.renderTile(source, { colorScheme: 6, smoothing: true, outputSize: SIZE });
    assert.deepEqual(Array.from(a.data), Array.from(b.data));
});

test('smoothing off restores hard pixel edges after a smoothed render', () => {
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    const smoothed = RP.renderTile(source, { colorScheme: 6, smoothing: true, outputSize: SIZE });
    const hard = RP.renderTile(source, { colorScheme: 6, smoothing: false, outputSize: SIZE });
    const width = SIZE;
    // Render the hard image again after the smoothed one; no interpolation
    // state may leak between renders.
    const hardAgain = RP.renderTile(source, { colorScheme: 6, smoothing: false, outputSize: SIZE });
    assert.deepEqual(Array.from(hard.data), Array.from(hardAgain.data));

    // Hard-edged: adjacent columns are far more distinct than smoothed ones.
    function meanAdjacentDelta(image) {
        let total = 0;
        let count = 0;
        for (let y = 0; y < width; y++) {
            for (let x = 3; x < width - 1; x++) {
                const a = pixelAt(image, x, y);
                const b = pixelAt(image, x + 1, y);
                if (a[3] === 0 || b[3] === 0) continue;
                total += Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
                count++;
            }
        }
        return total / count;
    }
    assert.ok(meanAdjacentDelta(hard) > meanAdjacentDelta(smoothed),
        'hard rendering must have sharper neighbouring-pixel transitions than smoothed rendering');
});

test('layer opacity is never folded into tile pixels', () => {
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    const a = RP.renderTile(source, { colorScheme: 6, smoothing: true, outputSize: SIZE, opacity: 1 });
    const b = RP.renderTile(source, { colorScheme: 6, smoothing: true, outputSize: SIZE, opacity: 0.2 });
    assert.deepEqual(Array.from(a.data), Array.from(b.data),
        'renderTile must ignore opacity; Leaflet applies it on the container');
});

test('tile cache does not duplicate entries when switching palettes/smoothing', async () => {
    const cache = RP.createTileCache({
        loadPixels: (url) => Promise.resolve(makeSourceTile(SIZE))
    });
    const key = '/v2/radar/frame-a/256/4/1/1';
    const first = await cache.get(key, 'http://example/frame-a/256/4/1/1/0/0_1.png');
    // Render with two palettes and both smoothing modes: no new cache entry.
    RP.renderTile(first, { colorScheme: 6, smoothing: true, outputSize: SIZE });
    RP.renderTile(first, { colorScheme: 1, smoothing: false, outputSize: SIZE });
    await cache.get(key, 'http://example/ignored.png');
    assert.equal(cache.stats().entries, 1, 'palette/smoothing must not add cache entries');
});

test('refresh prunes cache to the published frame set and size', async () => {
    const cache = RP.createTileCache({
        loadPixels: (url) => Promise.resolve(makeSourceTile(SIZE))
    });
    const oldFrames = ['/v2/radar/old-1', '/v2/radar/old-2'];
    const newFrames = ['/v2/radar/new-1'];
    for (const frame of oldFrames) {
        await cache.get(frame + '/256/4/1/1', 'http://example' + frame + '/256/4/1/1/0/0_1.png');
    }
    await cache.get(newFrames[0] + '/512/4/1/1', 'http://example' + newFrames[0] + '/512/4/1/1/0/0_1.png');
    cache.retainFrames(newFrames, [512]);
    const stats = cache.stats();
    assert.equal(stats.entries, 1, 'only the current frame/size may remain');
    assert.equal(stats.frames[newFrames[0]].tiles, 1);

    // Repeating the same refresh must not grow the cache.
    cache.retainFrames(newFrames, [512]);
    assert.equal(cache.stats().entries, 1, 'repeated refresh must be idempotent');
});

test('switching resolution keeps one entry per tile, not one per level', async () => {
    const cache = RP.createTileCache({
        loadPixels: (url) => Promise.resolve(makeSourceTile(SIZE))
    });
    const frame = '/v2/radar/frame-b';
    await cache.get(frame + '/256/4/1/1', 'http://example' + frame + '/256/4/1/1/0/0_1.png');
    await cache.get(frame + '/512/4/1/1', 'http://example' + frame + '/512/4/1/1/0/0_1.png');
    cache.retainFrames([frame], [512]);
    assert.equal(cache.stats().entries, 1, 'only the active source level is retained');
});

test('a render started before a state change resolves with the latest options', async () => {
    // Simulates the concurrency rule inside the grid layer: a tile draw that
    // was kicked off under an older state is re-driven when the generation
    // advances, so the visible frame always uses the newest state.
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    const generations = [];
    let generation = 1;
    const draw = (g, opts) => Promise.resolve().then(() => {
        if (g !== generation) return draw(generation, latestOptions());
        generations.push(g);
        return RP.renderTile(source, opts);
    });
    let state = { colorScheme: 6, smoothing: false, outputSize: SIZE };
    const latestOptions = () => state;

    const pending = draw(generation, state);
    state = { colorScheme: 1, smoothing: true, outputSize: SIZE };
    generation++;

    const image = await pending;
    const expected = RP.renderTile(source, state);
    assert.deepEqual(Array.from(image.data), Array.from(expected.data));
    assert.deepEqual(generations, [2], 'the late draw must re-run under the newest generation');
});

test('transparent source pixels stay transparent through every palette', () => {
    const source = RP.prepareSource(makeSourceTile(SIZE).data, SIZE, SIZE);
    for (const id of Object.keys(RP.PALETTES)) {
        const image = RP.renderTile(source, { colorScheme: id, smoothing: true, outputSize: SIZE });
        assert.equal(pixelAt(image, 0, 0)[3], 0, `palette ${id} must not paint the transparent margin`);
    }
    assert.notEqual(firstOpaquePixel({ data: RP.renderTile(source, { colorScheme: 6, outputSize: SIZE }).data }), null);
});
