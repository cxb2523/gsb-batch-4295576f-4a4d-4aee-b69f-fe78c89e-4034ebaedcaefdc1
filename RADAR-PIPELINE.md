# Radar tile pipeline

The radar overlay now runs every RainViewer tile through one client-side image
pipeline before it is drawn. The four settings (colour scheme, smoothing,
high/low resolution, opacity) are no longer independent HTTP parameters on
tile URLs — they are render state applied by `radar-pipeline.js`.

## How it works

1. **Fetch once, raw.** Each tile is requested in RainViewer's uncooked form
   (`.../0/0_1.png`: no server-side palette, no server-side smoothing).
2. **Decode to an intensity field.** `prepareSource()` turns the RGBA pixels
   into 2 bytes per pixel (precipitation level + source alpha). This buffer is
   palette- and smoothing-independent, so it is the only per-tile data kept
   in the cache.
3. **Render per state.** For each visible canvas, `renderTile()` maps the
   level through the active palette LUT, resamples to the output size using
   nearest-neighbour (smoothing off) or area-average + a 1-2-1 blur
   (smoothing on), and composites the palette's intrinsic alpha.
4. **Layer opacity** is applied by Leaflet to the tile container only. It is
   never multiplied into the pixels.
5. **Re-render in place.** Changing a palette or smoothing re-draws the
   canvases already on screen from the cached intensity fields. There is no
   layer teardown, no network request, and no flicker.

The single source of truth in `script.js` is `radarState`
(`colorScheme`, `smoothing`, `highRes`, `opacity`, `kind`). Every control
handler (`setColors`, `toggleSmoothing`, `toggleHighRes`,
`updateRadarOpacity`, `setRadarType`) calls `setRadarPipelineState()`, which
mutates that one object and then `syncRadarControls()` writes the button
labels, dropdown value and slider from it. The map layer and the controls
therefore cannot disagree.

## Cache behaviour

- Cache keys include the frame path, the source tile size (256/512) and tile
  coords — but **not** the palette or smoothing flag. Switching those never
  adds cache entries.
- A byte budget (64 MB) plus an entry cap bound memory.
- `retainFrames(frames, sizes)` is called on every radar refresh and on a
  resolution switch, dropping tiles for frames/source levels that are no
  longer live. Alternating palettes therefore never accumulates parallel
  copies, and a refresh does not grow the cache.

## Timeline / animation

Frame layers are persistent. A frame change cross-fades layer opacity instead
of removing and re-adding a layer. If the incoming frame has not finished
loading, the outgoing frame stays visible until the incoming one is ready
(`applyRadarStateToLayers`), so playback never shows a blank frame. Every
layer is state-synced before the swap, and any tile drawn under an older state
generation is re-drawn with the newest state, so a frame can never surface a
half-old composite.

## Verification

```bash
# Raster-stage unit tests (no DOM)
node --test tests/radar-pipeline.test.js

# Browser acceptance (headless Chrome, local synthetic tiles)
chrome --headless=new --virtual-time-budget=25000 --dump-dom \
  tests/browser/radar-pipeline.harness.html      # pipeline behaviour
chrome --headless=new --virtual-time-budget=25000 --dump-dom \
  tests/browser/radar-controls-sync.harness.html # real buttons + real script.js

# Same pipeline over real HTTP Image loads (local tile server)
node tests/serve-tiles.mjs --port 8765 --root . &
chrome --headless=new --virtual-time-budget=25000 --dump-dom \
  http://127.0.0.1:8765/tests/browser/radar-pipeline-http.harness.html
```

Acceptance points covered:

- switching palette re-colours **already-loaded** tiles (no extra fetches);
- turning smoothing off restores hard pixel edges and is reversible;
- a palette/smoothing change during in-flight fetches ends on the newest state;
- layer opacity never changes tile pixels;
- alternating palettes/smoothing does not grow the cache;
- a refresh prunes the cache to the live frames;
- real buttons and the map layer always reflect the same `radarState`
  (button text, `aria-pressed`, dropdown value, slider, and exactly one visible
  radar layer at the slider opacity).
