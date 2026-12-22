import { describe, expect, it } from "vitest";
import nextConfig from "@/next.config";

describe("security headers", () => {
  it("are sent on every route", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe("/:path*");
  });

  it("refuse framing, MIME sniffing and cross-origin referrers", async () => {
    const [rule] = (await nextConfig.headers?.()) ?? [];
    const headers = Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]));
    expect(headers["Content-Security-Policy"]).toBe("frame-ancestors 'none'");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("same-origin");
  });

  it("do not advertise the framework", () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });
});
