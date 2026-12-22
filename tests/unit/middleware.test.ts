import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { config, middleware } from "@/middleware";

function request(method: string, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost:3000/api/imports/1/apply", { method, headers });
}

describe("API middleware", () => {
  it("applies to the API routes only", () => {
    expect(config.matcher).toBe("/api/:path*");
  });

  it.each(["cross-site", "same-site"])("refuses a write sent from a %s page", async (site) => {
    const response = middleware(request("POST", { "sec-fetch-site": site }));
    expect(response?.status).toBe(403);
    expect(await response?.json()).toEqual({
      error: {
        code: "cross_site_request",
        message: "Requests from other sites are not accepted.",
      },
    });
  });

  it.each(["PUT", "DELETE"])("refuses a cross-site %s", (method) => {
    expect(middleware(request(method, { "sec-fetch-site": "cross-site" }))?.status).toBe(403);
  });

  it("lets the app's own pages and header-less clients write", () => {
    expect(middleware(request("POST", { "sec-fetch-site": "same-origin" }))).toBeUndefined();
    expect(middleware(request("POST"))).toBeUndefined();
  });

  it("lets cross-site reads through", () => {
    expect(middleware(request("GET", { "sec-fetch-site": "cross-site" }))).toBeUndefined();
  });
});
