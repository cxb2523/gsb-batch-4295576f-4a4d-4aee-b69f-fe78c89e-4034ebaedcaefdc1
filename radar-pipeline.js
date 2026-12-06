/*
 * Radar tile image pipeline.
 *
 * RainViewer tiles are fetched once in their raw, uncooked form and decoded
 * into a compact intensity field (1 byte precipitation level + 1 byte source
 * alpha per pixel).  Every visible canvas is then produced from that field
 * for the *current* colour scheme / smoothing / resolution state.
 *
 * Consequences:
 *  - Changing the colour scheme re-colours canvases that are already on
 *    screen (loaded + future tiles are both covered).
 *  - Turning smoothing off re-renders from the raw level field, so no blurred
 *    pixels from a previous render can survive.
 *  - Layer opacity is never folded into the pixels; Leaflet applies it to the
 *    whole tile container.
 *  - The decoded cache is keyed by frame path + source tile size only, so
 *    alternating colour schemes never accumulate parallel copies, and a radar
 *    refresh can prune every frame that is no longer published.
 *
 * Public API (also exposed as `window.RadarPipeline`):
 *   PALETTES / getPalette(id)
 *   estimateLevelFromRGBA(r, g, b, a)
 *   prepareSource(rgba, width, height)   -> { width, height, level, alpha }
 *   renderTile(source, options)          -> { width, height, data }
 *   processTileCanvas(canvas, source, options)
 *   createTileCache(options)             -> keyed LRU cache of prepared tiles
 *   createRadarLayer(L, options)         -> L.GridLayer subclass instance
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.RadarPipeline = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Pixels with an alpha at or below this value are treated as "no echo".
    var TRANSPARENT_ALPHA = 8;
    var TRANSPARENT_LEVEL = 255;

    // ------------------------------------------------------------------
    // Colour schemes
    // ------------------------------------------------------------------
    // Stops are [position 0..1, r, g, b, a].  Position is precipitation
    // intensity; alpha is the palette's intrinsic transparency.  Layer
    // opacity (the radar slider) is deliberately not baked in here.
    var PALETTE_DEFS = {
        0: {
            name: 'Black & White',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.04, 40, 40, 40, 95],
                [0.20, 90, 90, 90, 155],
                [0.45, 150, 150, 150, 205],
                [0.70, 200, 200, 200, 235],
                [1.00, 255, 255, 255, 255]
            ]
        },
        1: {
            name: 'Fruit',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 30, 120, 40, 120],
                [0.18, 70, 190, 60, 185],
                [0.34, 190, 220, 40, 210],
                [0.50, 250, 215, 60, 225],
                [0.66, 250, 150, 40, 240],
                [0.82, 240, 70, 90, 250],
                [0.93, 220, 40, 190, 255],
                [1.00, 255, 170, 255, 255]
            ]
        },
        2: {
            name: 'Universal Blue',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 10, 40, 110, 115],
                [0.20, 30, 90, 190, 180],
                [0.38, 50, 140, 235, 215],
                [0.55, 90, 190, 250, 235],
                [0.72, 150, 225, 255, 245],
                [0.88, 220, 245, 255, 255],
                [1.00, 255, 255, 255, 255]
            ]
        },
        3: {
            name: 'TITAN',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 0, 140, 90, 140],
                [0.20, 0, 190, 110, 190],
                [0.36, 100, 220, 90, 220],
                [0.52, 240, 230, 70, 230],
                [0.68, 250, 160, 40, 240],
                [0.84, 235, 60, 30, 250],
                [0.94, 200, 0, 110, 255],
                [1.00, 255, 120, 220, 255]
            ]
        },
        4: {
            name: 'The Weather Channel',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.06, 0, 150, 80, 120],
                [0.22, 40, 200, 70, 190],
                [0.38, 150, 230, 50, 215],
                [0.54, 250, 235, 50, 225],
                [0.70, 255, 190, 40, 240],
                [0.84, 250, 110, 25, 250],
                [0.94, 220, 35, 30, 255],
                [1.00, 255, 190, 210, 255]
            ]
        },
        5: {
            name: 'WeatherBug',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 0, 150, 120, 120],
                [0.20, 0, 205, 160, 180],
                [0.36, 120, 240, 120, 200],
                [0.52, 240, 245, 60, 215],
                [0.68, 255, 175, 30, 230],
                [0.83, 235, 65, 25, 250],
                [0.94, 190, 20, 95, 255],
                [1.00, 250, 170, 240, 255]
            ]
        },
        6: {
            name: 'Original',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.04, 0, 70, 125, 110],
                [0.13, 0, 112, 163, 170],
                [0.22, 0, 145, 202, 195],
                [0.31, 0, 170, 230, 215],
                [0.40, 40, 215, 235, 225],
                [0.50, 90, 225, 70, 235],
                [0.60, 250, 230, 60, 240],
                [0.70, 255, 170, 40, 245],
                [0.80, 250, 90, 30, 250],
                [0.89, 225, 20, 40, 255],
                [0.95, 200, 0, 120, 255],
                [1.00, 255, 220, 255, 255]
            ]
        },
        7: {
            name: 'RAINBOW @ SELEX-SI',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 40, 0, 120, 130],
                [0.16, 30, 70, 210, 180],
                [0.30, 0, 180, 230, 210],
                [0.42, 0, 210, 100, 220],
                [0.55, 170, 235, 40, 230],
                [0.68, 255, 225, 40, 240],
                [0.80, 255, 140, 30, 250],
                [0.90, 240, 35, 40, 255],
                [0.96, 190, 0, 160, 255],
                [1.00, 255, 160, 255, 255]
            ]
        },
        8: {
            name: 'Apple Weather',
            stops: [
                [0.00, 0, 0, 0, 0],
                [0.05, 60, 120, 200, 115],
                [0.20, 80, 160, 235, 180],
                [0.36, 90, 210, 210, 200],
                [0.52, 120, 230, 150, 210],
                [0.66, 240, 230, 90, 220],
                [0.78, 250, 170, 70, 235],
                [0.89, 240, 100, 110, 245],
                [1.00, 245, 170, 235, 255]
            ]
        }
    };

    function clamp01(v) {
        return v < 0 ? 0 : (v > 1 ? 1 : v);
    }

    function mixStops(stops, position) {
        var i = 1;
        while (i < stops.length - 1 && stops[i][0] < position) i++;
        var a = stops[i - 1];
        var b = stops[i];
        var span = b[0] - a[0];
        var t = span <= 0 ? 0 : clamp01((position - a[0]) / span);
        return [
            Math.round(a[1] + (b[1] - a[1]) * t),
            Math.round(a[2] + (b[2] - a[2]) * t),
            Math.round(a[3] + (b[3] - a[3]) * t),
            Math.round(a[4] + (b[4] - a[4]) * t)
        ];
    }

    var paletteCache = {};
    function buildPalette(id) {
        var def = PALETTE_DEFS[id] || PALETTE_DEFS[6];
        var samples = 256;
        var lut = new Uint8ClampedArray(samples * 4);
        for (var i = 0; i < samples; i++) {
            var c = mixStops(def.stops, i / (samples - 1));
            lut[i * 4] = c[0];
            lut[i * 4 + 1] = c[1];
            lut[i * 4 + 2] = c[2];
            lut[i * 4 + 3] = c[3];
        }
        return { id: Number(id), name: def.name, lut: lut, samples: samples };
    }

    function getPalette(id) {
        var key = String(Number(id));
        if (!paletteCache[key]) paletteCache[key] = buildPalette(Number(id));
        return paletteCache[key];
    }

    // Reference palette (id 6) used to turn an already coloured tile back into
    // a normalised intensity.  The full 256-entry curve is used (not just the
    // 12 stops) so gradients stay smooth instead of quantising to 12 steps.
    var REFERENCE_LUT = (function () {
        var palette = getPalette(6);
        var lut = palette.lut;
        var colors = [];
        for (var i = 0; i < palette.samples; i++) {
            colors.push({ r: lut[i * 4], g: lut[i * 4 + 1], b: lut[i * 4 + 2] });
        }
        return colors;
    }());

    // 5-bit-per-channel nearest-colour memo.  32768 slots, filled lazily; a
    // typical tile only touches a few hundred distinct colours.
    var NEAREST_CACHE = new Int16Array(32768);
    NEAREST_CACHE.fill(-1);

    function nearestLevel(r, g, b) {
        var key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        var cached = NEAREST_CACHE[key];
        if (cached >= 0) return cached;
        var best = 0;
        var bestDistance = Infinity;
        // Index 0 is fully transparent; skip it for opaque echoes.
        for (var i = 1; i < REFERENCE_LUT.length; i++) {
            var c = REFERENCE_LUT[i];
            var dr = r - c.r;
            var dg = g - c.g;
            var db = b - c.b;
            var dist = dr * dr + dg * dg + db * db;
            if (dist < bestDistance) {
                bestDistance = dist;
                best = i;
            }
        }
        NEAREST_CACHE[key] = best;
        return best;
    }

    // Levels are stored 0..254 so 255 can mean "no echo".
    var MAX_LEVEL = 254;

    function estimateLevel(r, g, b, a) {
        if (a <= TRANSPARENT_ALPHA) return TRANSPARENT_LEVEL;
        var max = r > g ? (r > b ? r : b) : (g > b ? g : b);
        var min = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (max - min <= 20) {
            // Raw RainViewer ("scheme 0") tiles can be near-grey: intensity is
            // simply luminance.
            var luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
            return Math.round(clamp01(luminance) * MAX_LEVEL);
        }
        // Coloured tile: project onto the reference (Original) curve.  Blend
        // with luminance so unusual source colours still move monotonicly.
        var level = nearestLevel(r, g, b);
        var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        var normalised = 0.85 * (level / MAX_LEVEL) + 0.15 * lum;
        return Math.round(clamp01(normalised) * MAX_LEVEL);
    }

    /**
     * Convert decoded RGBA pixels into the compact per-tile source record.
     * Only 2 bytes per pixel are retained; the RGBA buffer can be released.
     */
    function prepareSource(rgba, width, height) {
        var level = new Uint8Array(width * height);
        var alpha = new Uint8Array(width * height);
        for (var i = 0, p = 0; i < level.length; i++, p += 4) {
            var a = rgba[p + 3];
            alpha[i] = a;
            level[i] = a <= TRANSPARENT_ALPHA
                ? TRANSPARENT_LEVEL
                : estimateLevel(rgba[p], rgba[p + 1], rgba[p + 2], a);
        }
        return { width: width, height: height, level: level, alpha: alpha };
    }

    function isTransparent(levelValue, alphaValue) {
        return alphaValue <= TRANSPARENT_ALPHA || levelValue === TRANSPARENT_LEVEL;
    }

    /**
     * Re-sample a level field.  `smooth=false` uses nearest neighbour, which
     * is what "smoothing off" means: hard pixel edges, no interpolation.
     */
    function resampleLevel(field, sw, sh, dw, dh, smooth) {
        if (sw === dw && sh === dh) return field;
        var out = new Uint8Array(dw * dh);
        var xScale = sw / dw;
        var yScale = sh / dh;
        for (var y = 0; y < dh; y++) {
            for (var x = 0; x < dw; x++) {
                var ox = y * dw + x;
                var x0 = Math.floor(x * xScale);
                var y0 = Math.floor(y * yScale);
                if (!smooth) {
                    var nx = Math.min(sw - 1, x0);
                    var ny = Math.min(sh - 1, y0);
                    out[ox] = field[ny * sw + nx];
                } else {
                    var x1 = Math.min(sw - 1, Math.ceil((x + 1) * xScale) - 1);
                    var y1 = Math.min(sh - 1, Math.ceil((y + 1) * yScale) - 1);
                    var sum = 0;
                    var count = 0;
                    for (var yy = y0; yy <= y1; yy++) {
                        var row = yy * sw;
                        for (var xx = x0; xx <= x1; xx++) {
                            var v = field[row + xx];
                            if (v !== TRANSPARENT_LEVEL) { sum += v; count++; }
                        }
                    }
                    out[ox] = count ? Math.round(sum / count) : TRANSPARENT_LEVEL;
                }
            }
        }
        return out;
    }

    function resampleAlpha(field, sw, sh, dw, dh, smooth) {
        if (sw === dw && sh === dh) return field;
        var out = new Uint8Array(dw * dh);
        var xScale = sw / dw;
        var yScale = sh / dh;
        for (var y = 0; y < dh; y++) {
            for (var x = 0; x < dw; x++) {
                var ox = y * dw + x;
                var x0 = Math.floor(x * xScale);
                var y0 = Math.floor(y * yScale);
                if (!smooth) {
                    var nx = Math.min(sw - 1, x0);
                    var ny = Math.min(sh - 1, y0);
                    out[ox] = field[ny * sw + nx];
                } else {
                    var x1 = Math.min(sw - 1, Math.ceil((x + 1) * xScale) - 1);
                    var y1 = Math.min(sh - 1, Math.ceil((y + 1) * yScale) - 1);
                    var sum = 0;
                    var count = 0;
                    for (var yy = y0; yy <= y1; yy++) {
                        var row = yy * sw;
                        for (var xx = x0; xx <= x1; xx++) {
                            sum += field[row + xx];
                            count++;
                        }
                    }
                    out[ox] = count ? Math.round(sum / count) : 0;
                }
            }
        }
        return out;
    }

    /**
     * 3x3 gaussian-ish (1-2-1 twice) blur of the level field.  Transparent
     * pixels do not bleed their (meaningless) level into neighbours; alpha is
     * blurred separately by resampleAlpha, then the two are combined when the
     * palette is applied.
     */
    function smoothLevelField(field, width, height, passes) {
        passes = passes || 1;
        if (passes <= 0) return field;
        // Two scratch buffers; the input field is never mutated so a cached
        // source record can be re-rendered any number of times.  Each pass is
        // a separable 1-2-1 blur (horizontal then vertical, edges clamped).
        var a = new Uint8Array(width * height);
        var b = new Uint8Array(width * height);
        var n = width * height;
        var src = field;
        for (var p = 0; p < passes; p++) {
            var hOut = (src === a) ? b : a;
            for (var y = 0; y < height; y++) {
                var row = y * width;
                for (var x = 0; x < width; x++) {
                    var i = row + x;
                    var sumH = 0;
                    var weightH = 0;
                    if (x > 0) {
                        var l = src[i - 1];
                        if (l !== TRANSPARENT_LEVEL) { sumH += l; weightH++; }
                    }
                    var c = src[i];
                    if (c !== TRANSPARENT_LEVEL) { sumH += c * 2; weightH += 2; }
                    if (x < width - 1) {
                        var r = src[i + 1];
                        if (r !== TRANSPARENT_LEVEL) { sumH += r; weightH++; }
                    }
                    hOut[i] = weightH >= 2 ? Math.round(sumH / weightH) : TRANSPARENT_LEVEL;
                }
            }
            var vOut = (hOut === a) ? b : a;
            for (var y2 = 0; y2 < height; y2++) {
                var row2 = y2 * width;
                for (var x2 = 0; x2 < width; x2++) {
                    var j = row2 + x2;
                    var sumV = 0;
                    var weightV = 0;
                    if (y2 > 0) {
                        var u = hOut[j - width];
                        if (u !== TRANSPARENT_LEVEL) { sumV += u; weightV++; }
                    }
                    var c2 = hOut[j];
                    if (c2 !== TRANSPARENT_LEVEL) { sumV += c2 * 2; weightV += 2; }
                    if (y2 < height - 1) {
                        var d = hOut[j + width];
                        if (d !== TRANSPARENT_LEVEL) { sumV += d; weightV++; }
                    }
                    vOut[j] = weightV >= 2 ? Math.round(sumV / weightV) : TRANSPARENT_LEVEL;
                }
            }
            src = vOut;
        }
        if (src === field) {
            // Zero passes of work (should not happen) - copy so the caller
            // never receives a mutated input.
            var copy = new Uint8Array(n);
            copy.set(field);
            return copy;
        }
        return src;
    }

    function applyPalette(level, alpha, width, height, palette) {
        var lut = palette.lut;
        var out = new Uint8ClampedArray(width * height * 4);
        for (var i = 0, p = 0; i < level.length; i++, p += 4) {
            var a = alpha[i];
            var lv = level[i];
            if (a <= TRANSPARENT_ALPHA || lv === TRANSPARENT_LEVEL) continue;
            var q = lv * 4;
            out[p] = lut[q];
            out[p + 1] = lut[q + 1];
            out[p + 2] = lut[q + 2];
            // Palette alpha, lightly modulated by the source alpha where the
            // source is genuinely translucent.  Layer opacity is NOT here.
            out[p + 3] = Math.round(lut[q + 3] * (0.45 + 0.55 * (a / 255)));
        }
        return { width: width, height: height, data: out };
    }

    function resampleRGBA(rgba, sw, sh, dw, dh, smooth) {
        if (sw === dw && sh === dh) return rgba;
        var out = new Uint8ClampedArray(dw * dh * 4);
        var xScale = sw / dw;
        var yScale = sh / dh;
        for (var y = 0; y < dh; y++) {
            for (var x = 0; x < dw; x++) {
                var o = (y * dw + x) * 4;
                var x0 = Math.floor(x * xScale);
                var y0 = Math.floor(y * yScale);
                if (!smooth) {
                    var nx = Math.min(sw - 1, x0);
                    var ny = Math.min(sh - 1, y0);
                    var si = (ny * sw + nx) * 4;
                    out[o] = rgba[si];
                    out[o + 1] = rgba[si + 1];
                    out[o + 2] = rgba[si + 2];
                    out[o + 3] = rgba[si + 3];
                } else {
                    var x1 = Math.min(sw - 1, Math.ceil((x + 1) * xScale) - 1);
                    var y1 = Math.min(sh - 1, Math.ceil((y + 1) * yScale) - 1);
                    var sr = 0, sg = 0, sb = 0, sa = 0, count = 0;
                    for (var yy = y0; yy <= y1; yy++) {
                        for (var xx = x0; xx <= x1; xx++) {
                            var sij = (yy * sw + xx) * 4;
                            sr += rgba[sij];
                            sg += rgba[sij + 1];
                            sb += rgba[sij + 2];
                            sa += rgba[sij + 3];
                            count++;
                        }
                    }
                    out[o] = Math.round(sr / count);
                    out[o + 1] = Math.round(sg / count);
                    out[o + 2] = Math.round(sb / count);
                    out[o + 3] = Math.round(sa / count);
                }
            }
        }
        return out;
    }

    /**
     * Render one tile.
     *
     * `source` may be a prepared record (preferred) or raw
     * { width, height, data } RGBA.  Options:
     *   colorScheme : palette id (ignored when colorize === false)
     *   smoothing   : boolean
     *   colorize    : false to pass raw imagery through (satellite)
     *   outputSize / outputWidth / outputHeight : px (default 256)
     *   blurPasses  : optional level blur passes when smoothing (default 1)
     */
    function renderTile(source, options) {
        options = options || {};
        var dw = options.outputWidth || options.outputSize || 256;
        var dh = options.outputHeight || options.outputSize || dw;
        var smooth = !!options.smoothing;
        if (!source) {
            return { width: dw, height: dh, data: new Uint8ClampedArray(dw * dh * 4) };
        }
        if (options.colorize === false) {
            if (source.data) {
                return { width: dw, height: dh, data: resampleRGBA(source.data, source.width, source.height, dw, dh, smooth) };
            }
            // Prepared record without raw pixels: reconstruct greyscale so a
            // satellite layer never breaks if it shares the radar cache.
            var grey = new Uint8ClampedArray(dw * dh * 4);
            var lf = resampleLevel(source.level, source.width, source.height, dw, dh, smooth);
            var af = resampleAlpha(source.alpha, source.width, source.height, dw, dh, smooth);
            for (var g = 0, gp = 0; g < lf.length; g++, gp += 4) {
                if (isTransparent(lf[g], af[g])) continue;
                grey[gp] = grey[gp + 1] = grey[gp + 2] = lf[g];
                grey[gp + 3] = af[g];
            }
            return { width: dw, height: dh, data: grey };
        }
        var record = source.data ? prepareSource(source.data, source.width, source.height) : source;
        var palette = getPalette(options.colorScheme);
        var level = resampleLevel(record.level, record.width, record.height, dw, dh, smooth);
        var alpha = resampleAlpha(record.alpha, record.width, record.height, dw, dh, smooth);
        if (smooth) {
            level = smoothLevelField(level, dw, dh, options.blurPasses === undefined ? 1 : options.blurPasses);
        }
        return applyPalette(level, alpha, dw, dh, palette);
    }

    function processTileCanvas(canvas, source, options) {
        var image = renderTile(source, options);
        if (canvas.width !== image.width) canvas.width = image.width;
        if (canvas.height !== image.height) canvas.height = image.height;
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        var imageData;
        if (typeof ImageData !== 'undefined') {
            try {
                imageData = new ImageData(image.data, image.width, image.height);
            } catch (e) {
                imageData = null;
            }
        }
        if (!imageData) {
            imageData = ctx.createImageData(image.width, image.height);
            imageData.data.set(image.data);
        }
        ctx.putImageData(imageData, 0, 0);
        return canvas;
    }

    // ------------------------------------------------------------------
    // Raw tile cache
    // ------------------------------------------------------------------
    function defaultLoadPixels(url) {
        return new Promise(function (resolve, reject) {
            if (typeof Image === 'undefined') {
                reject(new Error('Image is not available in this environment'));
                return;
            }
            var img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = function () {
                try {
                    var width = img.naturalWidth || img.width;
                    var height = img.naturalHeight || img.height;
                    var canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    var ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    var pixels = ctx.getImageData(0, 0, width, height);
                    resolve({ width: width, height: height, data: pixels.data });
                } catch (err) {
                    reject(err);
                }
            };
            img.onerror = function () {
                reject(new Error('Failed to load radar tile: ' + url));
            };
            img.src = url;
        });
    }

    /**
     * LRU cache of prepared tiles.  Keys contain the frame path, source tile
     * size and tile coords, but never the colour scheme or smoothing flag -
     * so those switches never create extra copies.  A byte budget bounds the
     * memory spent on intensity fields.
     */
    function createTileCache(options) {
        options = options || {};
        var maxEntries = options.maxEntries || 600;
        var maxBytes = options.maxBytes || (64 * 1024 * 1024);
        var loader = options.loadPixels || defaultLoadPixels;
        var entries = new Map();
        var tick = 0;
        var totalBytes = 0;
        var keepPredicate = null;

        function recordBytes(record) {
            if (!record) return 0;
            if (record._bytes) return record._bytes;
            record._bytes = (record.level ? record.level.length : 0) +
                (record.alpha ? record.alpha.length : 0) +
                (record.data ? record.data.length : 0);
            return record._bytes;
        }

        function drop(key) {
            var entry = entries.get(key);
            if (entry) {
                totalBytes -= entry.bytes;
                entries.delete(key);
            }
        }

        function enforce() {
            if (entries.size <= maxEntries && totalBytes <= maxBytes) return;
            var evictable = [];
            entries.forEach(function (entry, key) {
                if (entry.settled) evictable.push([entry.lastUsed, key]);
            });
            evictable.sort(function (a, b) { return a[0] - b[0]; });
            for (var i = 0; i < evictable.length && (entries.size > maxEntries || totalBytes > maxBytes); i++) {
                drop(evictable[i][1]);
            }
        }

        function get(key, url) {
            tick++;
            var existing = entries.get(key);
            if (existing) {
                existing.lastUsed = tick;
                return existing.promise;
            }
            var entry = { lastUsed: tick, settled: false, bytes: 0, record: null };
            entry.promise = Promise.resolve().then(function () {
                return loader(url);
            }).then(function (raw) {
                var record = raw && raw.level && !raw.data
                    ? raw
                    : prepareSource(raw.data, raw.width, raw.height);
                entry.record = record;
                entry.bytes = recordBytes(record);
                totalBytes += entry.bytes;
                entry.settled = true;
                if (keepPredicate && !keepPredicate(key)) {
                    // A refresh superseded this request while it was in flight.
                    drop(key);
                    // Still hand the record to the requester, but do not retain it.
                    return record;
                }
                enforce();
                return record;
            }).catch(function (err) {
                drop(key);
                throw err;
            });
            entries.set(key, entry);
            enforce();
            return entry.promise;
        }

        function set(key, record) {
            if (keepPredicate && !keepPredicate(key)) return;
            tick++;
            var old = entries.get(key);
            if (old) totalBytes -= old.bytes;
            var bytes = recordBytes(record);
            entries.set(key, {
                lastUsed: tick,
                settled: true,
                bytes: bytes,
                record: record,
                promise: Promise.resolve(record)
            });
            totalBytes += bytes;
            enforce();
        }

        /**
         * Keep only entries belonging to the supplied frame paths (and, when
         * `sizes` is given, only those source tile sizes).  Called on radar
         * refresh so obsolete frames do not pile up.
         */
        function retainFrames(paths, sizes) {
            paths = paths || [];
            var prefixes = [];
            for (var i = 0; i < paths.length; i++) {
                if (sizes && sizes.length) {
                    for (var j = 0; j < sizes.length; j++) prefixes.push(paths[i] + '/' + sizes[j] + '/');
                } else {
                    prefixes.push(paths[i] + '/');
                }
            }
            keepPredicate = function (key) {
                for (var p = 0; p < prefixes.length; p++) {
                    if (key.indexOf(prefixes[p]) === 0) return true;
                }
                return false;
            };
            var doomed = [];
            entries.forEach(function (entry, key) {
                if (!keepPredicate(key)) doomed.push(key);
            });
            doomed.forEach(drop);
        }

        function clear() {
            entries.clear();
            totalBytes = 0;
            keepPredicate = null;
        }

        function stats() {
            var frames = {};
            entries.forEach(function (entry, key) {
                var parts = key.split('/');
                var sizeIndex = parts.length - 4;
                var framePath = parts.slice(0, sizeIndex).join('/');
                if (!frames[framePath]) frames[framePath] = { tiles: 0, pending: 0 };
                frames[framePath].tiles++;
                if (!entry.settled) frames[framePath].pending++;
            });
            var sizes = {};
            entries.forEach(function (entry, key) {
                var parts = key.split('/');
                var size = parts[parts.length - 4];
                sizes[size] = (sizes[size] || 0) + 1;
            });
            return {
                entries: entries.size,
                bytes: totalBytes,
                maxEntries: maxEntries,
                maxBytes: maxBytes,
                frames: frames,
                sizes: sizes
            };
        }

        return {
            get: get,
            set: set,
            retainFrames: retainFrames,
            clear: clear,
            stats: stats,
            peek: function (key) { var e = entries.get(key); return e ? e.record : null; },
            has: function (key) { return entries.has(key); }
        };
    }

    // ------------------------------------------------------------------
    // Leaflet layer
    // ------------------------------------------------------------------
    /**
     * L.GridLayer subclass owning one animation frame.  Canvases are
     * re-rendered in place on state changes, so palette/smoothing switches
     * are visible on tiles already on screen and do not tear down the grid
     * (which is what produced the animation flicker).
     */
    function createRadarLayer(L, options) {
        if (!L || typeof L.GridLayer !== 'function') {
            throw new Error('Leaflet is required for createRadarLayer');
        }
        options = options || {};
        if (!L.__RadarPipelineGridLayer) {
            L.__RadarPipelineGridLayer = L.GridLayer.extend({
                initialize: function (opts) {
                    L.GridLayer.prototype.initialize.call(this, opts);
                    this._radarCache = opts.cache || null;
                    // Explicitly opt out of Leaflet's fade-in: re-rendering a
                    // tile in place must never trigger an opacity animation,
                    // otherwise palette/smoothing changes shimmer.
                    this._radarDisplayTileSize = opts.displayTileSize || opts.tileSize || 256;
                    if (typeof opts.updateWhenIdle === 'undefined') this.options.updateWhenIdle = false;
                    this._radarOptions = {
                        host: opts.host || '',
                        framePath: opts.framePath || '',
                        sourceTileSize: opts.sourceTileSize === 512 ? 512 : 256,
                        snow: opts.snow === undefined ? 1 : opts.snow,
                        colorScheme: opts.colorScheme === undefined ? 6 : Number(opts.colorScheme),
                        smoothing: !!opts.smoothing,
                        colorize: opts.colorize === undefined ? true : !!opts.colorize,
                        renderTileSize: opts.renderTileSize || 256,
                        blurPasses: opts.blurPasses === undefined ? 1 : opts.blurPasses,
                        opacity: opts.opacity === undefined ? 1 : Number(opts.opacity)
                    };
                    this._radarGeneration = 0;
                    this._radarPending = 0;
                    if (this._radarOptions.opacity !== 1) {
                        this.setOpacity(this._radarOptions.opacity);
                    }
                },

                _sourceSize: function () {
                    return this._radarOptions.sourceTileSize === 512 ? 512 : 256;
                },

                _sourceKey: function (coords) {
                    var o = this._radarOptions;
                    return o.framePath + '/' + this._sourceSize() + '/' + coords.z + '/' + coords.x + '/' + coords.y;
                },

                _sourceUrl: function (coords) {
                    var o = this._radarOptions;
                    // Always request raw, server-uncooked tiles: colour mapping
                    // and interpolation are this pipeline's job.
                    return o.host + o.framePath + '/' + this._sourceSize() + '/' +
                        coords.z + '/' + coords.x + '/' + coords.y + '/0/0_' + o.snow + '.png';
                },

                createTile: function (coords, done) {
                    var el = L.DomUtil.create('canvas', 'radar-tile-canvas');
                    var display = this._radarDisplayTileSize;
                    var render = this._radarOptions.renderTileSize || 256;
                    el.width = render;
                    el.height = render;
                    el.style.width = display + 'px';
                    el.style.height = display + 'px';
                    // Re-rendered in place: never fade this canvas in, or a
                    // palette/smoothing change would shimmer.
                    el.style.opacity = '1';
                    el._radarCoords = { x: coords.x, y: coords.y, z: coords.z };
                    var self = this;
                    this._radarPending++;
                    var finish = function (err) {
                        if (!el._radarDone) {
                            el._radarDone = true;
                            self._radarPending = Math.max(0, self._radarPending - 1);
                            if (self._radarPending === 0) self.fire('radarready');
                        }
                        // Leaflet's _tileReady() looks the tile up in _tiles,
                        // which is only populated after createTile returns, so
                        // the callback must never run synchronously here.
                        if (done) {
                            setTimeout(function () { done(err || null, el); }, 0);
                        }
                    };
                    this._drawTile(el, el._radarCoords, finish);
                    return el;
                },

                _drawTile: function (el, coords, finish) {
                    var self = this;
                    var o = this._radarOptions;
                    var key = this._sourceKey(coords);
                    var url = this._sourceUrl(coords);
                    var promise;
                    var cached = (o.colorize && this._radarCache) ? this._radarCache.peek(key) : null;
                    if (cached) {
                        // Already decoded: render synchronously so a palette /
                        // smoothing change repaints every on-screen tile in the
                        // same tick (no half-old composite).
                        try {
                            var syncOpts = {
                                colorScheme: o.colorScheme,
                                smoothing: o.smoothing,
                                colorize: o.colorize,
                                outputSize: o.renderTileSize || 256,
                                blurPasses: o.blurPasses
                            };
                            processTileCanvas(el, cached, syncOpts);
                            el._radarStateVersion = this._radarGeneration;
                        } catch (err) {
                            if (finish) finish(err);
                            return;
                        }
                        if (finish) finish(null);
                        return;
                    }
                    if (o.colorize && this._radarCache) {
                        promise = this._radarCache.get(key, url);
                    } else {
                        promise = Promise.resolve().then(function () {
                            return defaultLoadPixels(url);
                        });
                    }
                    // Snapshot the generation *after* selecting the source:
                    // any state change during the source fetch bumps it again.
                    var gen = this._radarGeneration;
                    promise.then(function (source) {
                        if (gen !== self._radarGeneration) {
                            // State changed while this tile was in flight.  Do
                            // not composite a half-old image: redraw with the
                            // newest state instead.
                            self._drawTile(el, coords, finish);
                            return;
                        }
                        var opts = self._radarOptions;
                        processTileCanvas(el, source, {
                            colorScheme: opts.colorScheme,
                            smoothing: opts.smoothing,
                            colorize: opts.colorize,
                            outputSize: opts.renderTileSize || 256,
                            blurPasses: opts.blurPasses
                        });
                        el._radarStateVersion = gen;
                        if (finish) finish(null);
                    }).catch(function (err) {
                        if (finish) finish(err);
                    });
                },

                pendingTiles: function () {
                    return this._radarPending;
                },

                /**
                 * Re-render every tile already on screen, in place.  Each
                 * redraw counts toward pendingTiles() so callers can wait for
                 * the new state to be fully applied (e.g. after a source-level
                 * switch that needs fresh fetches).
                 */
                refreshTiles: function () {
                    if (!this._tiles) return;
                    var self = this;
                    var jobs = [];
                    for (var key in this._tiles) {
                        var tile = this._tiles[key];
                        if (tile && tile.el && tile.el._radarCoords) {
                            jobs.push({ el: tile.el, coords: tile.el._radarCoords });
                        }
                    }
                    if (!jobs.length) return;
                    // Count every redraw up-front so pendingTiles() never dips
                    // to zero between synchronous redraws of the same batch.
                    this._radarPending += jobs.length;
                    var remaining = jobs.length;
                    var settle = function () {
                        remaining--;
                        self._radarPending = Math.max(0, self._radarPending - 1);
                        if (remaining === 0) self.fire('radarready');
                    };
                    for (var i = 0; i < jobs.length; i++) {
                        this._drawTile(jobs[i].el, jobs[i].coords, settle);
                    }
                },

                /**
                 * Apply a new pipeline state.  Existing canvases re-render
                 * synchronously (from the decoded cache), in-flight fetches
                 * are re-based onto the new state, and a changed source tile
                 * size simply changes the URL for the next fetch - the
                 * current pixels stay on screen until the new source lands.
                 */
                setRenderOptions: function (opts) {
                    opts = opts || {};
                    var o = this._radarOptions;
                    var urlChanged = false;
                    var needsRedraw = false;
                    var keys = ['host', 'framePath', 'sourceTileSize', 'snow', 'colorScheme',
                        'smoothing', 'colorize', 'renderTileSize', 'blurPasses'];
                    for (var i = 0; i < keys.length; i++) {
                        var k = keys[i];
                        if (opts[k] === undefined) continue;
                        if (k === 'sourceTileSize') {
                            var size = opts[k] === 512 ? 512 : 256;
                            if (o[k] !== size) { o[k] = size; urlChanged = true; needsRedraw = true; }
                        } else if (k === 'smoothing' || k === 'colorize') {
                            var next = !!opts[k];
                            if (o[k] !== next) { o[k] = next; needsRedraw = true; }
                        } else if (k === 'renderTileSize') {
                            if (o[k] !== opts[k]) { o[k] = opts[k]; needsRedraw = true; }
                        } else if (o[k] !== opts[k]) {
                            o[k] = opts[k];
                            if (k === 'host' || k === 'framePath' || k === 'snow') urlChanged = true;
                            needsRedraw = true;
                        }
                    }
                    if (opts.opacity !== undefined) {
                        this._radarOptions.opacity = Number(opts.opacity);
                        // Layer opacity is handled by Leaflet on the container,
                        // never multiplied into the pixels.
                        L.GridLayer.prototype.setOpacity.call(this, this._radarOptions.opacity);
                    }
                    if (!needsRedraw) {
                        // Nothing render-visible changed (e.g. a frame switch):
                        // do not touch tiles or bump the generation.
                        return { urlChanged: false, redrawn: false, generation: this._radarGeneration };
                    }
                    this._radarGeneration++;
                    if (o.renderTileSize && o.renderTileSize !== 256) {
                        for (var tileKey in this._tiles) {
                            var t = this._tiles[tileKey];
                            if (t && t.el) {
                                t.el.width = o.renderTileSize;
                                t.el.height = o.renderTileSize;
                            }
                        }
                    }
                    if (needsRedraw) this.refreshTiles();
                    return {
                        urlChanged: urlChanged,
                        redrawn: true,
                        generation: this._radarGeneration
                    };
                },

                /**
                 * Layer (container) opacity only; pixels are untouched so the
                 * slider value is never multiplied into the image.
                 */
                setRadarOpacity: function (opacity) {
                    this._radarOptions.opacity = Number(opacity);
                    L.GridLayer.prototype.setOpacity.call(this, this._radarOptions.opacity);
                },

                getRadarCacheStats: function () {
                    return this._radarCache ? this._radarCache.stats() : null;
                }
            });
        }
        return new L.__RadarPipelineGridLayer(L.extend({}, options));
    }

    return {
        PALETTES: PALETTE_DEFS,
        TRANSPARENT_LEVEL: TRANSPARENT_LEVEL,
        getPalette: getPalette,
        estimateLevelFromRGBA: function (r, g, b, a) { return estimateLevel(r, g, b, a); },
        prepareSource: prepareSource,
        resampleLevel: resampleLevel,
        resampleAlpha: resampleAlpha,
        smoothLevelField: smoothLevelField,
        renderTile: renderTile,
        processTileCanvas: processTileCanvas,
        createTileCache: createTileCache,
        createRadarLayer: createRadarLayer
    };
}));
