# Radar pipeline tests

## Unit (no DOM)

```bash
node --test tests/radar-pipeline.test.js
```

## Browser acceptance (headless Chrome)

Synthetic tiles are generated on a local canvas, so no network imagery is
needed. The page writes a `<pre id="harness-results">` / `sync-results` node
containing JSON when it finishes.

```bash
CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe"

# Pipeline raster / cache / concurrency behaviour
"$CHROME" --headless=new --disable-gpu --no-sandbox \
  --virtual-time-budget=25000 --dump-dom \
  "tests/browser/radar-pipeline.harness.html"

# Real buttons + real script.js: label/state/layer synchronisation
"$CHROME" --headless=new --disable-gpu --no-sandbox \
  --virtual-time-budget=25000 --dump-dom \
  "tests/browser/radar-controls-sync.harness.html"
```

## HTTP smoke test (real Image -> canvas -> getImageData)

```bash
node tests/serve-tiles.mjs --port 8765 --root . &
"$CHROME" --headless=new --disable-gpu --no-sandbox \
  --virtual-time-budget=25000 --dump-dom \
  "http://127.0.0.1:8765/tests/browser/radar-pipeline-http.harness.html"
```

The tile server is deterministic and serves same-origin PNGs plus a
`/weather-maps.json` manifest, so the pipeline's default `Image` loader is
exercised end to end.
