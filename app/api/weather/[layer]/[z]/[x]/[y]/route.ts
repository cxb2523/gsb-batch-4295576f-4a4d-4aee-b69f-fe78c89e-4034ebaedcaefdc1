import { OpenWeatherWeatherMapLayer } from "@/types/openweather";
import { NextRequest, NextResponse } from "next/server";

const VALID_LAYERS: Set<string> = new Set<OpenWeatherWeatherMapLayer>([
  "clouds_new",
  "precipitation_new",
  "pressure_new",
  "wind_new",
  "temp_new",
]);

/** Error responses must never be cached by browsers, CDNs or the data cache. */
const ERROR_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function GET(
  _request: NextRequest,
  {
    params,
  }: { params: Promise<{ layer: string; z: string; x: string; y: string }> },
) {
  const { layer, z, x, y } = await params;

  if (!VALID_LAYERS.has(layer)) {
    return NextResponse.json(
      { error: "Invalid layer" },
      { status: 400, headers: ERROR_HEADERS },
    );
  }

  const apiKey = process.env.OPENWEATHER_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: "Weather API key is not set" },
      { status: 500, headers: ERROR_HEADERS },
    );
  }

  // The layer is part of the upstream URL, which is the server-side fetch
  // cache key, and of this route's path, which is the browser/CDN cache key.
  // The per-layer cache tag additionally allows invalidating one layer at a
  // time. Tiles of different layers therefore can never share a cache entry.
  // The base URL can be overridden via OPENWEATHER_TILE_BASE_URL for local
  // testing against a fake upstream; production leaves it unset.
  const tileBaseUrl =
    process.env.OPENWEATHER_TILE_BASE_URL ??
    "https://tile.openweathermap.org";
  const tileUrl = `${tileBaseUrl}/map/${layer}/${z}/${x}/${y}.png?appid=${apiKey}`;

  let res: Response;
  try {
    res = await fetch(tileUrl, {
      next: {
        revalidate: 1800,
        tags: [`weather-tile:${layer}`],
      },
    });
  } catch {
    // Network failure / DNS error / aborted upstream connection.
    return NextResponse.json(
      { error: "Failed to fetch weather tile" },
      { status: 500, headers: ERROR_HEADERS },
    );
  }

  if (!res.ok) {
    return NextResponse.json(
      { error: "Failed to fetch weather tile" },
      { status: 500, headers: ERROR_HEADERS },
    );
  }

  const buffer = await res.arrayBuffer();

  return new NextResponse(buffer, {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=1800, s-maxage=1800",
    },
  });
}
