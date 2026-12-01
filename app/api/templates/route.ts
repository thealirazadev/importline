import { dataResponse, serverErrorResponse } from "@/lib/errors";
import { listTemplates } from "@/lib/import/templates";
import { logError } from "@/lib/logger";

export const dynamic = "force-dynamic";

/** GET /api/templates: saved mappings, most recently used first (docs/api-contracts.md). */
export async function GET() {
  try {
    return dataResponse(await listTemplates());
  } catch (error) {
    logError("api.failed", error, { route: "GET /api/templates" });
    return serverErrorResponse();
  }
}
