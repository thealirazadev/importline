import { ApiError, dataResponse, errorResponse, serverErrorResponse } from "@/lib/errors";
import { cancelImport } from "@/lib/import/actions";
import { toImportDetail } from "@/lib/import/serialize";
import { logError } from "@/lib/logger";

export const dynamic = "force-dynamic";

/** 200 when the import is cancelled at once; 202 when the worker will stop at a boundary. */
export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const importId = Number(id);
    if (!Number.isInteger(importId) || importId < 1) {
      throw new ApiError("not_found", "That import does not exist.");
    }
    const { row, immediate } = await cancelImport(importId);
    return dataResponse(toImportDetail(row), { status: immediate ? 200 : 202 });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "POST /api/imports/[id]/cancel" });
    return serverErrorResponse();
  }
}
