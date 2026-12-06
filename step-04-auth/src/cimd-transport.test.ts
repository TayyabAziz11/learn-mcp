// Better Auth's CIMD plugin revalidates a cached client metadata document
// with If-None-Match and expects a 304 Not Modified to reach it, while any
// 3xx redirect must be refused outright (see cimd-transport.ts's own
// comment on why: Workers' fetch() can't pin a DNS-resolved address for the
// request's lifetime, so a redirect is the one thing this transport can
// and must still block itself). These tests stub global fetch to return
// each status without making a real network call.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResourceWorkers } from "./cimd-transport";

const URL_UNDER_TEST = "https://client.example.com/.well-known/client-id-metadata.json";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetchReturning(status: number): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status })),
  );
}

describe("fetchClientMetadataResourceWorkers", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      stubFetchReturning(status);
      await expect(fetchClientMetadataResourceWorkers(URL_UNDER_TEST)).rejects.toThrow(
        /refusing redirect/,
      );
    });
  }

  it("lets a 304 Not Modified through unchanged", async () => {
    stubFetchReturning(304);
    const response = await fetchClientMetadataResourceWorkers(URL_UNDER_TEST);
    expect(response.status).toBe(304);
  });

  it("lets a normal 200 through unchanged", async () => {
    stubFetchReturning(200);
    const response = await fetchClientMetadataResourceWorkers(URL_UNDER_TEST);
    expect(response.status).toBe(200);
  });

  it("refuses a non-HTTPS URL without calling fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      fetchClientMetadataResourceWorkers("http://client.example.com/client.json"),
    ).rejects.toThrow(/non-HTTPS/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "169.254.169.254", "10.0.0.5", "192.168.1.1"])(
    "refuses the private/special-use hostname %s without calling fetch",
    async (hostname) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      await expect(
        fetchClientMetadataResourceWorkers(`https://${hostname}/client.json`),
      ).rejects.toThrow(/private\/special-use hostname/);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );
});
