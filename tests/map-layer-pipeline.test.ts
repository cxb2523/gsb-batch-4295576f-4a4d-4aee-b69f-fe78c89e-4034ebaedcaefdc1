import { describe, expect, it } from "vitest";
import {
  WEATHER_LAYER_ID,
  WEATHER_SOURCE_ID,
  WeatherLayerController,
  addWeatherLayer,
  buildWeatherSourceSpec,
  rebuildWeatherLayer,
  removeWeatherLayer,
  type WeatherMapLike,
} from "@/lib/weather/map-layer-pipeline";

/**
 * Minimal in-memory fake of the mapbox-gl.Map surface the pipeline uses.
 * Records every call so tests can assert ordering and cancellation behaviour
 * without a browser or WebGL.
 */
function createFakeMap(): WeatherMapLike & {
  calls: string[];
  sourceUrl: () => string;
} {
  const layers = new Set<string>();
  const sources = new Map<string, { tiles: string[] }>();
  const calls: string[] = [];

  return {
    calls,
    getLayer: (id) => (layers.has(id) ? ({ id } as unknown) : undefined),
    removeLayer: (id) => {
      calls.push(`removeLayer:${id}`);
      layers.delete(id);
    },
    getSource: (id) => sources.get(id) ?? undefined,
    removeSource: (id) => {
      calls.push(`removeSource:${id}`);
      sources.delete(id);
    },
    addSource: (id, spec) => {
      calls.push(`addSource:${id}`);
      sources.set(id, { tiles: [...spec.tiles] });
    },
    addLayer: (layer) => {
      calls.push(`addLayer:${layer.id}`);
      layers.add(layer.id);
    },
    sourceUrl: () => sources.get(WEATHER_SOURCE_ID)?.tiles[0] ?? "",
  };
}

describe("buildWeatherSourceSpec", () => {
  it("embeds the layer in the tile URL so cache keys differ per layer", () => {
    const precip = buildWeatherSourceSpec("precipitation_new");
    const clouds = buildWeatherSourceSpec("clouds_new");

    expect(precip.tiles[0]).toBe(
      "/api/weather/precipitation_new/{z}/{x}/{y}",
    );
    expect(clouds.tiles[0]).toBe("/api/weather/clouds_new/{z}/{x}/{y}");
    expect(precip.tiles[0]).not.toBe(clouds.tiles[0]);
  });
});

describe("removeWeatherLayer", () => {
  it("removes the layer before its source", () => {
    const map = createFakeMap();
    addWeatherLayer(map, "temp_new");
    map.calls.length = 0;

    removeWeatherLayer(map);

    expect(map.calls).toEqual([
      `removeLayer:${WEATHER_LAYER_ID}`,
      `removeSource:${WEATHER_SOURCE_ID}`,
    ]);
    expect(map.getLayer(WEATHER_LAYER_ID)).toBeUndefined();
    expect(map.getSource(WEATHER_SOURCE_ID)).toBeUndefined();
  });

  it("is safe to call when nothing was added", () => {
    const map = createFakeMap();
    expect(() => removeWeatherLayer(map)).not.toThrow();
    expect(map.calls).toEqual([]);
  });

  it("still removes the source when the layer is already gone", () => {
    const map = createFakeMap();
    addWeatherLayer(map, "temp_new");
    map.removeLayer(WEATHER_LAYER_ID);
    map.calls.length = 0;

    removeWeatherLayer(map);

    expect(map.calls).toEqual([`removeSource:${WEATHER_SOURCE_ID}`]);
  });
});

describe("rebuildWeatherLayer", () => {
  it("tears down the old layer/source before adding the new one", () => {
    const map = createFakeMap();
    addWeatherLayer(map, "precipitation_new");
    map.calls.length = 0;

    rebuildWeatherLayer(map, "clouds_new");

    expect(map.calls).toEqual([
      `removeLayer:${WEATHER_LAYER_ID}`,
      `removeSource:${WEATHER_SOURCE_ID}`,
      `addSource:${WEATHER_SOURCE_ID}`,
      `addLayer:${WEATHER_LAYER_ID}`,
    ]);
    expect(map.sourceUrl("x")).toContain("/clouds_new/");
  });

  it("leaves exactly one weather layer and source after many switches", () => {
    const map = createFakeMap();
    const layers = [
      "precipitation_new",
      "clouds_new",
      "pressure_new",
      "wind_new",
      "temp_new",
    ] as const;

    for (const layer of layers) rebuildWeatherLayer(map, layer);

    let layerCount = 0;
    let sourceCount = 0;
    if (map.getLayer(WEATHER_LAYER_ID)) layerCount += 1;
    if (map.getSource(WEATHER_SOURCE_ID)) sourceCount += 1;
    expect(layerCount).toBe(1);
    expect(sourceCount).toBe(1);
    expect(map.sourceUrl("x")).toContain("/temp_new/");
  });
});

describe("WeatherLayerController", () => {
  it("queues selections made before readiness and applies only the last one", () => {
    const map = createFakeMap();
    const controller = new WeatherLayerController("precipitation_new");

    // Rapid switches while the style is still loading.
    controller.select("clouds_new");
    controller.select("wind_new");
    const lastToken = controller.select("temp_new");
    expect(lastToken).toBe(3);

    // Nothing may be applied before the map is ready.
    expect(map.calls).toEqual([]);

    controller.markReady(map);

    expect(map.sourceUrl("x")).toContain("/temp_new/");
    expect(controller.currentLayer).toBe("temp_new");
  });

  it("applies every selection after readiness as a full rebuild", () => {
    const map = createFakeMap();
    const controller = new WeatherLayerController("precipitation_new");
    controller.markReady(map);
    map.calls.length = 0;

    const token = controller.select("pressure_new");
    const applied = controller.apply(map, "pressure_new", token);

    expect(applied).toBe(true);
    expect(map.calls).toEqual([
      `removeLayer:${WEATHER_LAYER_ID}`,
      `removeSource:${WEATHER_SOURCE_ID}`,
      `addSource:${WEATHER_SOURCE_ID}`,
      `addLayer:${WEATHER_LAYER_ID}`,
    ]);
    expect(map.sourceUrl("x")).toContain("/pressure_new/");
  });

  it("rejects stale tokens so a late old response cannot write back", () => {
    const map = createFakeMap();
    const controller = new WeatherLayerController("precipitation_new");
    controller.markReady(map);

    const firstToken = controller.select("clouds_new");
    // User switches again before the first switch resolves.
    const secondToken = controller.select("temp_new");
    controller.apply(map, "temp_new", secondToken);
    map.calls.length = 0;

    // The delayed first switch finally completes with its stale token.
    const appliedStale = controller.apply(map, "clouds_new", firstToken);

    expect(appliedStale).toBe(false);
    expect(map.calls).toEqual([]);
    expect(map.sourceUrl("x")).toContain("/temp_new/");
  });

  it("ignores markReady and apply after disposal (unmount safety)", () => {
    const map = createFakeMap();
    const controller = new WeatherLayerController("precipitation_new");
    const token = controller.select("clouds_new");

    controller.dispose();
    controller.markReady(map);
    const applied = controller.apply(map, "clouds_new", token);

    expect(applied).toBe(false);
    expect(map.calls).toEqual([]);
    expect(controller.isDisposed).toBe(true);
  });

  it("markReady is idempotent and the initial layer is applied on first load", () => {
    const map = createFakeMap();
    const controller = new WeatherLayerController("wind_new");

    controller.markReady(map);
    controller.markReady(map);

    expect(map.sourceUrl("x")).toContain("/wind_new/");
    let layerCount = 0;
    if (map.getLayer(WEATHER_LAYER_ID)) layerCount += 1;
    expect(layerCount).toBe(1);
  });

  it("generation increments monotonically across selections and disposal", () => {
    const controller = new WeatherLayerController("precipitation_new");
    const t1 = controller.select("clouds_new");
    const t2 = controller.select("temp_new");
    expect(t2).toBeGreaterThan(t1);
    const before = controller.currentGeneration;
    controller.dispose();
    expect(controller.currentGeneration).toBeGreaterThan(before);
  });
});
