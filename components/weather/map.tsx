"use client";

import { useEffect, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import { Layers2 } from "lucide-react";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { OpenWeatherWeatherMapLayer } from "@/types/openweather";
import {
  WeatherLayerController,
  removeWeatherLayer,
} from "@/lib/weather/map-layer-pipeline";

const MAPBOX_ACCESS_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;

const DEFAULT_LAYER = "precipitation_new";

const WEATHER_MAP_LAYERS: {
  value: OpenWeatherWeatherMapLayer;
  label: string;
}[] = [
  { value: "precipitation_new", label: "Precipitation" },
  { value: "clouds_new", label: "Clouds" },
  { value: "pressure_new", label: "Pressure" },
  { value: "wind_new", label: "Wind Speed" },
  { value: "temp_new", label: "Temperature" },
];

export default function Map({ lat, lon }: { lat: number; lon: number }) {
  const [layer, setLayer] = useState<OpenWeatherWeatherMapLayer>(DEFAULT_LAYER);

  const mapRef = useRef<mapboxgl.Map | null>(null);
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<WeatherLayerController | null>(null);
  // Always points at the latest layer selection, including selections made
  // before the map style has finished loading.
  const layerRef = useRef<OpenWeatherWeatherMapLayer>(DEFAULT_LAYER);

  useEffect(() => {
    layerRef.current = layer;
  }, [layer]);

  /**
   * Create the map exactly once. Layer switching is driven by the controller
   * inside this effect so that every asynchronous callback (the style "load"
   * handler and each selection's apply step) is guarded by a generation
   * token: a stale switch cannot write an old layer back onto the map.
   */
  useEffect(() => {
    const token = MAPBOX_ACCESS_TOKEN;
    if (!token) {
      console.error("Mapbox API key is missing.");
      return;
    }

    const container = mapContainerRef.current;
    if (!container) return;

    mapboxgl.accessToken = token;

    const map = new mapboxgl.Map({
      container,
      style: "mapbox://styles/mapbox/light-v11",
      center: [lon, lat],
      zoom: 5,
      maxTileCacheSize: 100,
      refreshExpiredTiles: false,
    });

    const controller = new WeatherLayerController(layerRef.current);
    mapRef.current = map;
    controllerRef.current = controller;

    map.addControl(new mapboxgl.NavigationControl(), "top-right");

    const handleLoad = () => {
      // Selections made while the style was still loading were coalesced in
      // the controller; this applies only the most recent one.
      controller.markReady(map);
    };
    map.on("load", handleLoad);

    return () => {
      // Invalidate every token first so in-flight callbacks become no-ops,
      // then remove the weather layer explicitly (cancelling its tile
      // requests) before destroying the map and its listeners.
      controller.dispose();
      // Explicitly tear down the raster layer/source so its tile requests
      // are cancelled before the map instance is destroyed.
      removeWeatherLayer(map);
      map.off("load", handleLoad);
      map.remove();
      mapRef.current = null;
      controllerRef.current = null;
    };
    // The map is created once; center changes are handled by the flyTo effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Fly to the map to the center of the map when the lat and lon state changes
   */
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const center = map.getCenter();
    if (center.lng === lon && center.lat === lat) return;
    map.flyTo({ center: [lon, lat], zoom: 5 });
  }, [lat, lon]);

  /**
   * Rebuild the weather raster layer for every selection. The controller
   * queues the selection while the style is still loading (only the last one
   * is applied on load) and rejects stale tokens afterwards, so late results
   * from a previous switch can never repaint an old layer.
   */
  useEffect(() => {
    const map = mapRef.current;
    const controller = controllerRef.current;
    if (!map || !controller) return;

    const token = controller.select(layer);
    controller.apply(map, layer, token);
  }, [layer]);

  return (
    <div className="relative size-full">
      <div
        ref={mapContainerRef}
        className="absolute inset-0 size-full rounded-xl"
      />

      {/* Layer toggle button */}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size={"icon"}
              aria-label="Change weather layer"
              className="text-primary outline-accent hover:bg-muted absolute top-2.5 right-12 size-[29px] rounded-sm bg-white shadow-[0_0_0_1px_#0000001a] dark:bg-white dark:text-black [&_svg:not([class*='size-'])]:size-4"
            >
              <Layers2 strokeWidth={3} />
            </Button>
          }
        />
        <DropdownMenuContent align="end" side="bottom" className="w-34">
          <DropdownMenuRadioGroup value={layer} onValueChange={setLayer}>
            {WEATHER_MAP_LAYERS.map((l) => (
              <DropdownMenuRadioItem key={l.value} value={l.value}>
                {l.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
