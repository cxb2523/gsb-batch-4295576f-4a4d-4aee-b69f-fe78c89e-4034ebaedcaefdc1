import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const upstreamPath = path.join(scriptDir, "../scripts/fake-tile-upstream.mjs");
const PORT = 4011;
const BASE = `http://127.0.0.1:${PORT}`;

let upstream: ReturnType<typeof spawn>;

// Capture the native fetch before any stubbing so the interceptor can perform
// real HTTP requests instead of recursively invoking the mocked global.
const nativeFetch = globalThis.fetch;

/**
 * Per-test fake-upstream behaviour. The route builds an OpenWeather host URL;
 * the interceptor rewrites the host to the local fake and injects any
 * configured artificial delay / failure for the requested layer.
 */
const fakeBehaviour: {
  delayMsByLayer: Record<string, number>;
  failingLayers: Set<string>;
} = {
  delayMsByLayer: {},
  failingLayers: new Set(),
};

function installFetchInterceptor() {
  const mocked = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const original = new URL(String(input));
      const layer = original.pathname.split("/")[2] ?? "";
      const qs = new URLSearchParams(original.search);
      const delayMs = fakeBehaviour.delayMsByLayer[layer] ?? 0;
      if (delayMs) qs.set("delayMs", String(delayMs));
      if (fakeBehaviour.failingLayers.has(layer)) qs.set("fail", "1");
      const rewritten = new URL(
        original.pathname + "?" + qs.toString(),
        BASE,
      );
      return nativeFetch(rewritten, init);
    },
  );
  vi.stubGlobal("fetch", mocked);
  return mocked;
}

beforeAll(async () => {
  upstream = spawn(process.execPath, [upstreamPath, String(PORT)], {
    stdio: ["ignore", "pipe", "inherit"],
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("fake upstream did not start in time")),
      10000,
    );
    upstream.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes('"event":"listening"')) {
        clearTimeout(timer);
        resolve();
      }
    });
    upstream.on("exit", (code) =>
      reject(new Error(`fake upstream exited early with code ${code}`)),
    );
  });

  const health = await fetch(`${BASE}/healthz`);
  if (!health.ok) throw new Error("fake upstream health check failed");
}, 15000);

afterAll(() => {
  upstream.kill("SIGTERM");
});

// Stateless route module; importing after the fake is up is sufficient.
const { GET } = await import(
  "@/app/api/weather/[layer]/[z]/[x]/[y]/route"
);
const { WeatherLayerController, removeWeatherLayer } = await import(
  "@/lib/weather/map-layer-pipeline"
);
type RouteGet = (
  request: Request,
  context: {
    params: Promise<{ layer: string; z: string; x: string; y: string }>;
  },
) => Promise<Response>;

function callRoute(layer: string): Promise<Response> {
  return (GET as unknown as RouteGet)(new Request("http://localhost/"), {
    params: Promise.resolve({ layer, z: "5", x: "10", y: "11" }),
  });
}

describe("acceptance: tile proxy against the fake upstream", () => {
  let fetchMock: ReturnType<typeof installFetchInterceptor>;

  beforeAll(() => {
    fetchMock = installFetchInterceptor();
    process.env.OPENWEATHER_API_KEY = "acceptance-key";
  });

  it("serves a real PNG for a valid layer", async () => {
    const res = await callRoute("temp_new");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    const bytes = new Uint8Array(await res.arrayBuffer());
    // PNG signature
    expect(Array.from(bytes.slice(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
  });

  it("invalid layer -> 400 (no-store) without touching the upstream", async () => {
    fetchMock.mockClear();
    const res = await callRoute("hacker_layer");
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("missing key -> 500 (no-store) without touching the upstream", async () => {
    fetchMock.mockClear();
    const saved = process.env.OPENWEATHER_API_KEY;
    delete process.env.OPENWEATHER_API_KEY;
    try {
      const res = await callRoute("clouds_new");
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      process.env.OPENWEATHER_API_KEY = saved;
    }
  });

  it("upstream failure -> 500 with no-store (error responses are not cached)", async () => {
    fakeBehaviour.failingLayers.add("precipitation_new");
    try {
      const res = await callRoute("precipitation_new");
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    } finally {
      fakeBehaviour.failingLayers.delete("precipitation_new");
    }
  });

  it("cache keys include the layer: two layers produce two distinct URLs", async () => {
    fetchMock.mockClear();
    await callRoute("wind_new");
    await callRoute("pressure_new");

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toContain("/map/wind_new/");
    expect(urls[1]).toContain("/map/pressure_new/");
    expect(urls[0]).not.toBe(urls[1]);
  });
});

describe("acceptance: switch pipeline under artificial delay", () => {
  beforeAll(() => {
    installFetchInterceptor();
    process.env.OPENWEATHER_API_KEY = "acceptance-key";
  });

  // Fake map recording source replacement; removing a source marks its tile
  // requests as aborted, mirroring mapbox-gl behaviour.
  function createRecordingMap(): import("@/lib/weather/map-layer-pipeline").WeatherMapLike & {
    sources: { id: string; url: string; aborted: boolean }[];
    layers: string[];
  } {
    const sources: { id: string; url: string; aborted: boolean }[] = [];
    const layers: string[] = [];
    return {
      sources,
      layers,
      getLayer: (id: string) =>
        layers.includes(id) ? ({ id } as unknown) : undefined,
      removeLayer(id: string) {
        const idx = layers.indexOf(id);
        if (idx >= 0) layers.splice(idx, 1);
      },
      getSource: (id: string) =>
        sources.find((s) => s.id === id) ?? undefined,
      removeSource(id: string) {
        const idx = sources.findIndex((s) => s.id === id);
        if (idx >= 0) {
          sources[idx].aborted = true;
          sources.splice(idx, 1);
        }
      },
      addSource(id: string, spec: { tiles: string[] }) {
        sources.push({ id, url: spec.tiles[0], aborted: false });
      },
      addLayer(layer: { id: string }) {
        layers.push(layer.id);
      },
    };
  }

  it("rapid switches before load: only the last selection is applied", async () => {
    const map = createRecordingMap();
    const controller = new WeatherLayerController("precipitation_new");

    // User mashes the layer menu while the style is still loading.
    controller.select("clouds_new");
    controller.select("wind_new");
    controller.select("temp_new");
    expect(map.sources).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 10)); // style still loading
    controller.markReady(map);

    expect(map.sources).toHaveLength(1);
    expect(map.sources[0].url).toContain("/temp_new/");
    expect(map.layers).toEqual(["openweather-layer"]);
  });

  it("a slow old-layer response cannot write back after a newer switch", async () => {
    const map = createRecordingMap();
    const controller = new WeatherLayerController("precipitation_new");
    controller.markReady(map);

    // First switch points at a deliberately slow upstream.
    fakeBehaviour.delayMsByLayer.clouds_new = 150;
    const slowToken = controller.select("clouds_new");
    const slowRoute = callRoute("clouds_new");

    // Before it returns, the user switches to a fast layer.
    const fastToken = controller.select("temp_new");
    controller.apply(map, "temp_new", fastToken);

    // The stale slow switch eventually resolves and must be rejected.
    const slowResponse = await slowRoute;
    const appliedStale = controller.apply(map, "clouds_new", slowToken);
    delete fakeBehaviour.delayMsByLayer.clouds_new;

    expect(appliedStale).toBe(false);
    expect(slowResponse.status).toBe(200); // upstream still answered...
    expect(map.sources).toHaveLength(1); // ...but the map kept the new layer
    expect(map.sources[0].url).toContain("/temp_new/");
    expect(fastToken).toBeGreaterThan(slowToken);
  });

  it("unmount invalidates tokens and removes layer/source with nothing left", async () => {
    const map = createRecordingMap();
    const controller = new WeatherLayerController("wind_new");
    controller.markReady(map);
    const token = controller.select("pressure_new");

    // React unmount cleanup ordering.
    controller.dispose();
    removeWeatherLayer(map);

    // A request that was still in flight resolves after unmount: no-op.
    fakeBehaviour.delayMsByLayer.pressure_new = 20;
    const late = await callRoute("pressure_new");
    delete fakeBehaviour.delayMsByLayer.pressure_new;

    expect(late.status).toBe(200);
    expect(controller.apply(map, "pressure_new", token)).toBe(false);
    expect(map.sources).toHaveLength(0);
    expect(map.layers).toHaveLength(0);
    expect(controller.isDisposed).toBe(true);
  });
});
