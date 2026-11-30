import { ApiError } from "./errors";

/**
 * Shared request parsing for the JSON API (docs/api-contracts.md): pagination query params and
 * JSON object bodies with a closed set of fields. Every failure is a 400 `validation_failed`.
 */

export const PER_PAGE_DEFAULT = 50;
export const PER_PAGE_MAX = 200;

/** `page` (default 1) and `per_page` (default 50, max 200); anything else is rejected. */
export function parsePagination(url: URL): { page: number; perPage: number } {
  const page = Number(url.searchParams.get("page") ?? 1);
  const perPage = Number(url.searchParams.get("per_page") ?? PER_PAGE_DEFAULT);
  if (!Number.isInteger(page) || page < 1) {
    throw new ApiError("validation_failed", "Invalid pagination parameters.", {
      page: "page must be a positive integer.",
    });
  }
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
    throw new ApiError("validation_failed", "Invalid pagination parameters.", {
      per_page: `per_page must be between 1 and ${PER_PAGE_MAX}.`,
    });
  }
  return { page, perPage };
}

/**
 * Reads the body as a JSON object whose keys are all in `allowed`. Non-JSON, non-object bodies
 * and unknown fields are rejected, as the contract promises for every mutating route.
 */
export async function readJsonObject(
  request: Request,
  allowed: readonly string[],
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError("validation_failed", "Request body must be valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError("validation_failed", "Request body must be a JSON object.");
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ApiError("validation_failed", "Unknown fields in request body.", {
      unknown_fields: unknown,
    });
  }
  return body as Record<string, unknown>;
}
