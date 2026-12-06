import type { LayerSpecification } from "mapbox-gl";
import type { OpenWeatherWeatherMapLayer } from "@/types/openweather";

export const WEATHER_SOURCE_ID = "openweather-tiles";
export const WEATHER_LAYER_ID = "openweather-layer";

/** Minimal structural shape of a raster source the pipeline actually reads. */
export interface WeatherRasterSourceSpec {
  type: "raster";
  tiles: string[];
  tileSize?: number;
  // Mirrors mapbox-gl's source-spec index signature so a real mapboxgl.Map
  // remains assignable to WeatherMapLike.
  [key: string]: unknown;
}

/**
 * Structural subset of mapboxgl.Map that the weather pipeline touches.
 * The real mapboxgl.Map satisfies this interface; tests can supply a fake.
 */
export interface WeatherMapLike {
  getLayer(id: string): unknown;
  removeLayer(id: string): void;
  getSource(id: string): unknown;
  removeSource(id: string): void;
  addSource(id: string, spec: WeatherRasterSourceSpec): void;
  addLayer(layer: LayerSpecification): void;
}

/**
 * Build the raster source descriptor for a layer. The layer name is part of
 * the tile URL path, so every layer gets distinct URLs and therefore distinct
 * HTTP cache entries - cached tiles are never shared (or reused) across
 * layers.
 */
export function buildWeatherSourceSpec(
  layer: OpenWeatherWeatherMapLayer,
): WeatherRasterSourceSpec {
  return {
    type: "raster",
    tiles: [`/api/weather/${layer}/{z}/{x}/{y}`],
    tileSize: 256,
  };
}

/**
 * Remove the weather raster layer and its source. A layer must be removed
 * before the source it references. Missing layer/source is tolerated so the
 * function is safe to call at any point in the map lifecycle.
 */
export function removeWeatherLayer(map: WeatherMapLike): void {
  if (map.getLayer(WEATHER_LAYER_ID)) {
    map.removeLayer(WEATHER_LAYER_ID);
  }
  if (map.getSource(WEATHER_SOURCE_ID)) {
    map.removeSource(WEATHER_SOURCE_ID);
  }
}

/**
 * Add a fresh weather raster source + layer. Callers must remove any previous
 * weather layer first (see {@link rebuildWeatherLayer}) so the map never
 * carries two weather layers at once.
 */
export function addWeatherLayer(
  map: WeatherMapLike,
  layer: OpenWeatherWeatherMapLayer,
): void {
  map.addSource(WEATHER_SOURCE_ID, buildWeatherSourceSpec(layer));
  map.addLayer({
    id: WEATHER_LAYER_ID,
    type: "raster",
    source: WEATHER_SOURCE_ID,
    paint: {
      "raster-opacity": 0.8,
      "raster-saturation": 1, // >1 = more saturated (default 1)
      "raster-brightness-min": 0.15, // lifts shadows so colors pop on white
      "raster-brightness-max": 1, // slight highlight boost
      "raster-contrast": 1, // more separation from base map
    },
  });
}

/**
 * Tear down the old raster layer/source and build the new one. Removing the
 * source also cancels its in-flight tile requests, so a previous switch can
 * never finish painting onto the map.
 */
export function rebuildWeatherLayer(
  map: WeatherMapLike,
  layer: OpenWeatherWeatherMapLayer,
): void {
  removeWeatherLayer(map);
  addWeatherLayer(map, layer);
}

/**
 * Coordinates weather-layer selection with the asynchronous map style
 * lifecycle. Every selection receives a monotonic generation token; any
 * callback holding a stale token is rejected, so a late response from an
 * earlier selection can never write an outdated layer back onto the map.
 *
 * Guarantees:
 *  - Selections made before the map style finishes loading are coalesced:
 *    only the most recent selection is applied once the map becomes ready.
 *  - On a ready map every selection triggers a full rebuild (remove old
 *    source/layer, then add the new one), leaving exactly one weather layer.
 *  - {@link dispose} invalidates all tokens, making unmount-time callbacks
 *    no-ops.
 */
export class WeatherLayerController {
  private generation = 0;
  private selection: OpenWeatherWeatherMapLayer;
  private ready = false;
  private disposed = false;

  constructor(initialLayer: OpenWeatherWeatherMapLayer) {
    this.selection = initialLayer;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get currentLayer(): OpenWeatherWeatherMapLayer {
    return this.selection;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  /**
   * Record a user selection and return the token representing it. Before the
   * map is ready the selection is queued (only the latest one survives).
   */
  select(layer: OpenWeatherWeatherMapLayer): number {
    this.selection = layer;
    this.generation += 1;
    return this.generation;
  }

  /**
   * Mark the map style as loaded and apply the most recent queued selection.
   * No-op after disposal or a previous markReady call. Returns the token that
   * was applied, or the current token when nothing was applied.
   */
  markReady(map: WeatherMapLike): number {
    if (this.disposed || this.ready) return this.generation;
    this.ready = true;
    rebuildWeatherLayer(map, this.selection);
    return this.generation;
  }

  /**
   * Apply `layer` only when `token` is still current and the map is ready.
   * Stale or post-dispose calls return false and leave the map untouched.
   */
  apply(
    map: WeatherMapLike,
    layer: OpenWeatherWeatherMapLayer,
    token: number,
  ): boolean {
    if (this.disposed || !this.ready || token !== this.generation) {
      return false;
    }
    rebuildWeatherLayer(map, layer);
    return true;
  }

  /** Invalidate every outstanding token when the map is torn down. */
  dispose(): void {
    this.disposed = true;
    this.ready = false;
    this.generation += 1;
  }
}
