/**
 * tests/unit/entraProxyQuery.test.ts
 *
 * The Entra ID API console proxies a Graph read with the stored client
 * credentials. Its path must stay under /v1.0/ or /beta/ AFTER URL parsing,
 * which collapses dot segments, so `/v1.0/../x` is refused before any request
 * (token or Graph) leaves the process.
 */

import { describe, it, expect, vi, afterEach } from "vitest";

import { proxyQuery } from "../../src/services/entraIdService.js";

const CONFIG = { tenantId: "t-proxy", clientId: "c", clientSecret: "s" } as any;

afterEach(() => { vi.unstubAllGlobals(); });

describe("entraIdService.proxyQuery — path confinement", () => {
  it("refuses a path that leaves /v1.0/ or /beta/ once normalized", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const path of ["/v1.0/../me", "/beta/%2e%2e/me", "/v1.0/./../../x", "/me"]) {
      await expect(proxyQuery(CONFIG, path)).rejects.toMatchObject({ httpStatus: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
