import { ApiError, errorResponse, listResponse, serverErrorResponse } from "@/lib/errors";
import { logError } from "@/lib/logger";
import { listProducts, parseProductQuery } from "@/lib/products/list";

export const dynamic = "force-dynamic";

/** Browse or search a catalog's products (docs/api-contracts.md). */
export async function GET(request: Request) {
  try {
    const query = parseProductQuery(new URL(request.url).searchParams);
    const { items, total } = await listProducts(query);
    return listResponse(items, { page: query.page, per_page: query.perPage, total });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "GET /api/products" });
    return serverErrorResponse();
  }
}
