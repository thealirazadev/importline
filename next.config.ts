import type { NextConfig } from "next";

/**
 * Sent with every page and API response. The app has no sign-in, and the API middleware
 * refuses writes another site starts, but a page that framed importline could still get the
 * operator to click "Apply" through an invisible overlay: those clicks are the app's own
 * same-origin requests. Refusing to be framed closes that path.
 */
export const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ["@prisma/client"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
