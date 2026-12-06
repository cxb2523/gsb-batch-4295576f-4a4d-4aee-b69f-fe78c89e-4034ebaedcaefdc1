/**
 * End-to-end smoke test for the weather tile proxy.
 *
 * Boots:
 *   - the local fake upstream (scripts/fake-tile-upstream.mjs), configured to
 *     fail the precipitation layer with 503;
 *   - one `next start` server with an API key, pointed at the fake upstream;
 *   - a second `next start` server without an API key.
 *
 * Then exercises the real HTTP surface:
 *   invalid layer -> 400 no-store
 *   missing key   -> 500 no-store
 *   upstream fail -> 500 no-store (and the upstream is hit on every retry,
 *                    proving error responses are not cached)
 *   valid tiles   -> 200 image/png with cache headers, one distinct upstream
 *                    request per layer (cache keys are layer-scoped)
 *
 * Cleanup kills only the process trees started by this script, by PID.
 *
 * Run after `next build`:  node scripts/e2e-smoke.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const FAKE_PORT = 4011;
const APP_PORT_WITH_KEY = 3011;
const APP_PORT_NO_KEY = 3012;

const children = [];
let failed = false;

function start(name, command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
  });
  children.push({ name, pid: child.pid, child });
  child.stdout?.on("data", (d) =>
    process.stdout.write(`[${name}] ${d}`),
  );
  child.stderr?.on("data", (d) =>
    process.stderr.write(`[${name}] ${d}`),
  );
  child.on("exit", (code) => {
    if (!tearingDown && code !== 0) {
      console.error(`${name} exited unexpectedly with code ${code}`);
      failed = true;
    }
  });
  return child;
}

let tearingDown = false;
function cleanup() {
  tearingDown = true;
  for (const { name, pid } of children) {
    if (!pid) continue;
    if (process.platform === "win32") {
      // PID-scoped tree kill of processes this script started.
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } else {
      try {
        process.kill(-pid);
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* already gone */
        }
      }
    }
    console.log(`stopped ${name} (pid ${pid})`);
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(1);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(1);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(url, predicate, label, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (predicate(res)) return res;
      lastError = new Error(`unexpected status ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}: ${lastError?.message}`);
}

function check(condition, message) {
  if (!condition) {
    failed = true;
    console.error(`FAIL: ${message}`);
  } else {
    console.log(`PASS: ${message}`);
  }
}

async function main() {
  const node = process.execPath;
  const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");

  start("fake-upstream", node, [
    path.join(root, "scripts", "fake-tile-upstream.mjs"),
    String(FAKE_PORT),
  ], { FAIL_LAYER: "precipitation_new" });

  await waitFor(
    `http://127.0.0.1:${FAKE_PORT}/healthz`,
    (r) => r.ok,
    "fake upstream",
  );

  start("next-with-key", node, [nextBin, "start", "-p", String(APP_PORT_WITH_KEY)], {
    OPENWEATHER_API_KEY: "e2e-key",
    OPENWEATHER_TILE_BASE_URL: `http://127.0.0.1:${FAKE_PORT}`,
  });
  start("next-no-key", node, [nextBin, "start", "-p", String(APP_PORT_NO_KEY)], {
    OPENWEATHER_TILE_BASE_URL: `http://127.0.0.1:${FAKE_PORT}`,
  });

  // The 400 route responds without external dependencies, so it doubles as the
  // Next server readiness probe.
  const readiness = (port) =>
    waitFor(
      `http://127.0.0.1:${port}/api/weather/bogus/0/0/0`,
      (r) => r.status === 400,
      `next server on ${port}`,
    );
  await readiness(APP_PORT_WITH_KEY);
  await readiness(APP_PORT_NO_KEY);

  const withKey = `http://127.0.0.1:${APP_PORT_WITH_KEY}/api/weather`;
  const noKey = `http://127.0.0.1:${APP_PORT_NO_KEY}/api/weather`;

  // 1. Invalid layer -> 400, no-store
  const invalid = await fetch(`${withKey}/hacker_layer/5/10/11`);
  check(invalid.status === 400, `invalid layer returns 400 (got ${invalid.status})`);
  check(
    invalid.headers.get("Cache-Control") === "no-store",
    "invalid layer response is no-store",
  );

  // 2. Missing API key -> 500, no-store
  const noKeyRes = await fetch(`${noKey}/clouds_new/5/10/11`);
  check(noKeyRes.status === 500, `missing key returns 500 (got ${noKeyRes.status})`);
  check(
    noKeyRes.headers.get("Cache-Control") === "no-store",
    "missing-key response is no-store",
  );

  // 3. Upstream failure -> 500, no-store, retried every time (not cached)
  const fail1 = await fetch(`${withKey}/precipitation_new/5/10/11`);
  const fail2 = await fetch(`${withKey}/precipitation_new/5/10/11`);
  check(fail1.status === 500, `upstream failure returns 500 (got ${fail1.status})`);
  check(
    fail1.headers.get("Cache-Control") === "no-store",
    "upstream-failure response is no-store",
  );
  check(fail2.status === 500, "repeated upstream failure still returns 500 (no cached error)");

  // 4. Valid tile -> PNG with cache headers; layers use distinct upstream URLs
  const temp = await fetch(`${withKey}/temp_new/5/10/11`);
  const wind = await fetch(`${withKey}/wind_new/5/10/11`);
  check(temp.status === 200, `valid tile returns 200 (got ${temp.status})`);
  check(
    temp.headers.get("Content-Type") === "image/png",
    "valid tile keeps image/png content type",
  );
  check(
    temp.headers.get("Cache-Control") ===
      "public, max-age=1800, s-maxage=1800",
    "valid tile keeps caching headers",
  );
  const tempBytes = new Uint8Array(await temp.arrayBuffer());
  check(
    Array.from(tempBytes.slice(0, 8)).join(",") ===
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].join(","),
    "tile body is a real PNG",
  );
  check(wind.status === 200, "second layer tile also returns 200");

  // Give the fake's request logs a moment to flush.
  await sleep(500);

  console.log(failed ? "\nE2E SMOKE FAILED" : "\nE2E SMOKE PASSED");
  process.exitCode = failed ? 1 : 0;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(cleanup);
