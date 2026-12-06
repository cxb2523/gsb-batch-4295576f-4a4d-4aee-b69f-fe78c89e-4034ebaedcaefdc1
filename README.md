# Vertex Weather

Apple Weather inspired web app integrating Mapbox and OpenWeather APIs to deliver real-time forecasts, interactive map with weather layers, and location search.

<img width="3976" height="2534" alt="CleanShot 2026-03-05 at 21 05 44@2x" src="https://github.com/user-attachments/assets/3cfcb021-b7cd-4995-b022-ef30aef3ac4c" />

## Features

- **Weather overview** — Current conditions, hourly and 10-day forecasts, and detailed metrics (air quality, UV, wind, pressure, precipitation, humidity, visibility, sunrise/sunset).
- **Interactive map** — Mapbox map with OpenWeather layers (clouds, precipitation, pressure, wind, temperature).
- **Locations** — Search and add cities via Mapbox. Saved locations are stored in **localStorage**.
- **Theme** — Light / dark / system (next-themes).

## Tech Stack

- **Framework** — Next.js 16, React 19
- **UI & styling** — Tailwind CSS, Base UI / shadcn, Lucide, tailwind-merge, class-variance-authority
- **Animation** — Motion
- **State** — Zustand
- **Data** — OpenWeather API, Mapbox (map + search)
- **Utils** — date-fns

## Data fetching

**OpenWeather:** The app uses several OpenWeather APIs (current weather, hourly/daily forecasts, air pollution, UV) because the free tier doesn’t include everything in one call. A [paid or student plan](https://openweathermap.org/price) (e.g. Developer) is required. OpenWeather also offers [One Call](https://openweathermap.org/api/one-call-3) and similar paid APIs that return more data in a single request, this project uses the multi-endpoint approach.

- **Weather data** — Fetched on the server in the dashboard page via [Next.js Server Actions](https://nextjs.org/docs/app/building-your-application/data-fetching/server-actions-and-mutations) (`actions/weather.ts`). Current weather, hourly forecast, 10-day forecast, air pollution, and UV are requested in parallel with `Promise.all`. Responses are cached with `next: { revalidate: 3000 }` (30 minutes).
- **Map tiles** — Served through a Next.js API route (`/api/weather/[layer]/[z]/[x]/[y]`) that proxies to OpenWeather’s tile API. The route keeps `OPENWEATHER_API_KEY` on the server and returns tiles with a short cache (`Cache-Control: max-age=1800`). The layer is part of both the route path and the upstream URL, so cache entries are always scoped per layer; error responses (invalid layer, missing key, upstream failure) carry `Cache-Control: no-store` and are never cached.
- **Location search** — Uses Mapbox Search JS in the browser. The map and search box need `NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN` because they run client-side.

## Getting Started

First, create a .env.local file and add the following variables:

```
NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN=your_mapbox_access_token
OPENWEATHER_API_KEY=your_openweather_api_key
```

Then, install dependencies:

```bash
npm install
# or
yarn install
# or
pnpm install
# or
bun install
```

Finally, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result. The app defaults to Cupertino, CA. Use the sidebar to search and change locations.

## Map layer pipeline

Switching a weather map layer is a cancellable, single-owner pipeline (`lib/weather/map-layer-pipeline.ts`):

- Every switch removes the old raster layer **and** its source before rebuilding the new one, so exactly one weather layer is ever on the map. Removing the source cancels its in-flight tile requests.
- A monotonic generation token guards every asynchronous callback. A late response from an earlier switch carries a stale token and is discarded — it can never write an old layer back onto the map.
- Selections made before the map style finishes loading are coalesced: only the most recent selection is applied on `load`.
- On unmount, tokens are invalidated, the layer/source are removed (cancelling tile requests), the load listener is detached, and the map is destroyed — no timers or hanging requests remain.

## Testing

Unit, route, and integration tests run on [Vitest](https://vitest.dev/):

```bash
npm test          # one-shot run
npm run test:watch
```

- `tests/map-layer-pipeline.test.ts` — layer/source rebuild ordering, single-layer invariant, stale-token rejection, pre-load coalescing, disposal.
- `tests/weather-tile-route.test.ts` — proxy status codes (400 invalid layer, 500 missing key / upstream failure), `no-store` on errors, PNG pass-through, per-layer cache keys/tags.
- `tests/acceptance.integration.test.ts` — boots a local fake tile upstream (`scripts/fake-tile-upstream.mjs`) with artificial response delays and failure injection, then verifies rapid switching ends on the correct layer, slow old responses never write back, and unmount leaves no residue.

A full-stack smoke test builds and starts the real Next server in front of the fake upstream (override the upstream host with `OPENWEATHER_TILE_BASE_URL`, which defaults to the real OpenWeather host when unset):

```bash
npm run build
node scripts/e2e-smoke.mjs
```
