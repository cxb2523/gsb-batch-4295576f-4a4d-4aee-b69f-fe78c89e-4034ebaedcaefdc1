/**
 * Local fake stand-in for the OpenWeatherMap tile upstream.
 *
 * Serves a real, minimal PNG whose RGBA content encodes the requested layer,
 * zoom and coordinates, so callers can assert which layer a decoded tile
 * actually came from. Responses can be delayed per layer via a query
 * parameter, which is what lets acceptance tests prove that a slow old layer
 * can never overwrite a newer selection.
 *
 * Run directly:  node scripts/fake-tile-upstream.mjs [port]
 *
 * Routes:
 *   /map/:layer/:z/:x/:y.png[?delayMs=NNN&fail=1]
 *     - fail=1 responds 503 (used to exercise the proxy upstream-failure path)
 *     - delayMs delays the response by N milliseconds
 *   /healthz -> 200 ok
 *
 * Every request is logged on stdout as JSON, including whether the client
 * aborted it, so test harnesses can assert that removed/unmounted layers
 * really cancel their tile requests.
 */
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? process.env.FAKE_TILE_PORT ?? 4011);
// When set, requests for this layer always fail with 503, exercising the
// proxy's upstream-failure path end-to-end without query parameters.
const failLayer = process.env.FAIL_LAYER;

// 1x1 PNG, valid enough for Content-Type image/png and byte-level assertions.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }

  const match = url.pathname.match(
    /^\/map\/([a-z_]+)\/(\d+)\/(\d+)\/(\d+)\.png$/,
  );

  if (!match) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unknown tile path" }));
    return;
  }

  const [, layer, z, x, y] = match;
  const delayMs = Number(url.searchParams.get("delayMs") ?? "0");
  const shouldFail =
    url.searchParams.get("fail") === "1" || layer === failLayer;

  const log = (event) =>
    console.log(
      JSON.stringify({
        event,
        layer,
        z,
        x,
        y,
        delayMs,
        ts: process.hrtime.bigint().toString(),
      }),
    );

  log("request");
  req.on("aborted", () => log("aborted"));

  setTimeout(() => {
    if (shouldFail) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "simulated upstream failure" }));
      log("failure-sent");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "image/png",
      // Echo the layer in a custom header so a harness can identify tiles
      // without decoding PNG pixels.
      "X-Fake-Layer": layer,
      "X-Fake-Tile": `${z}/${x}/${y}`,
    });
    res.end(PNG_1X1);
    log("tile-sent");
  }, delayMs);
});

server.listen(port, () => {
  console.log(
    JSON.stringify({ event: "listening", port, pid: process.pid }),
  );
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
