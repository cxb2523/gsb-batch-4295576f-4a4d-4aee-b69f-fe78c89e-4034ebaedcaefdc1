import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock next/server so the tests run under plain node without the Next runtime.
const jsonMock = vi.fn(
  (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), init),
);
vi.mock("next/server", () => ({
  NextRequest: class NextRequest extends Request {},
  NextResponse: class NextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return jsonMock(body, init);
    }
  },
}));

import { GET } from "@/app/api/weather/[layer]/[z]/[x]/[y]/route";

type RouteGet = (
  request: Request,
  context: {
    params: Promise<{ layer: string; z: string; x: string; y: string }>;
  },
) => Promise<Response>;
const callRoute = GET as unknown as RouteGet;

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function params(layer: string, z = "5", x = "10", y = "11") {
  return Promise.resolve({ layer, z, x, y });
}

describe("weather tile proxy route", () => {
  const originalKey = process.env.OPENWEATHER_API_KEY;

  beforeEach(() => {
    jsonMock.mockClear();
    globalThis.fetch = vi.fn();
    process.env.OPENWEATHER_API_KEY = "test-key";
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalKey === undefined) {
      delete process.env.OPENWEATHER_API_KEY;
    } else {
      process.env.OPENWEATHER_API_KEY = originalKey;
    }
  });

  it("returns 400 with no-store for an invalid layer and never calls upstream", async () => {
    const res = await callRoute(new Request("http://localhost/"), {
      params: params("not_a_layer"),
    });

    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("returns 500 with no-store when the API key is missing", async () => {
    delete process.env.OPENWEATHER_API_KEY;

    const res = await callRoute(new Request("http://localhost/"), {
      params: params("clouds_new"),
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("returns 500 with no-store when the upstream responds with an error", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response("upstream boom", { status: 503 }),
    );

    const res = await callRoute(new Request("http://localhost/"), {
      params: params("precipitation_new"),
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns 500 with no-store when the upstream fetch rejects", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(
      new TypeError("network down"),
    );

    const res = await callRoute(new Request("http://localhost/"), {
      params: params("wind_new"),
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("passes successful tiles through as PNG with caching headers", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(PNG_BYTES, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      }),
    );

    const res = await callRoute(new Request("http://localhost/"), {
      params: params("temp_new"),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=1800, s-maxage=1800",
    );
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(body)).toEqual(Array.from(PNG_BYTES));
  });

  it("uses distinct upstream URLs and cache tags per layer", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(
      async () => new Response(PNG_BYTES, { status: 200 }),
    );

    await callRoute(new Request("http://localhost/"), {
      params: params("clouds_new", "5", "10", "11"),
    });
    await callRoute(new Request("http://localhost/"), {
      params: params("pressure_new", "5", "10", "11"),
    });

    const calls = vi.mocked(globalThis.fetch).mock.calls;
    const url0 = calls[0][0] as string;
    const url1 = calls[1][0] as string;

    expect(url0).toContain("/map/clouds_new/5/10/11.png");
    expect(url1).toContain("/map/pressure_new/5/10/11.png");
    expect(url0).not.toBe(url1);

    const init0 = calls[0][1] as RequestInit & {
      next?: { revalidate?: number; tags?: string[] };
    };
    const init1 = calls[1][1] as RequestInit & {
      next?: { revalidate?: number; tags?: string[] };
    };
    expect(init0.next?.tags).toEqual(["weather-tile:clouds_new"]);
    expect(init1.next?.tags).toEqual(["weather-tile:pressure_new"]);
    expect(init0.next?.revalidate).toBe(1800);
  });

  it("forwards z/x/y coordinates and the API key to the upstream URL", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(PNG_BYTES, { status: 200 }),
    );

    await callRoute(new Request("http://localhost/"), {
      params: params("wind_new", "3", "4", "5"),
    });

    const url = vi.mocked(globalThis.fetch).mock.calls[0][0] as string;
    expect(url).toBe(
      "https://tile.openweathermap.org/map/wind_new/3/4/5.png?appid=test-key",
    );
  });
});
