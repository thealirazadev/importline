import type { NextRequest } from "next/server";
import { ApiError, errorResponse } from "@/lib/errors";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The API has no authentication, so any page the operator has open could otherwise submit a
 * form or a no-preflight fetch to it (upload a file, apply an import). Browsers label every
 * request with Sec-Fetch-Site; a write that another site started is refused. Clients that send
 * no such header (curl, scripts) and the app's own pages are unaffected.
 */
export function middleware(request: NextRequest) {
  if (SAFE_METHODS.has(request.method)) return undefined;
  const site = request.headers.get("sec-fetch-site");
  if (site === "cross-site" || site === "same-site") {
    return errorResponse(
      new ApiError("cross_site_request", "Requests from other sites are not accepted."),
    );
  }
  return undefined;
}

export const config = { matcher: "/api/:path*" };
