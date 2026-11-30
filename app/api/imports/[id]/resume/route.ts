import { ApiError, dataResponse, errorResponse, serverErrorResponse } from "@/lib/errors";
import { resumeApply } from "@/lib/import/actions";
import { toImportDetail } from "@/lib/import/serialize";
import { logError } from "@/lib/logger";

export const dynamic = "force-dynamic";

/** Resumes a paused or cancelled apply after its last committed batch. */
export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const importId = Number(id);
    if (!Number.isInteger(importId) || importId < 1) {
      throw new ApiError("not_found", "That import does not exist.");
    }
    const row = await resumeApply(importId);
    return dataResponse(toImportDetail(row), { status: 202 });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "POST /api/imports/[id]/resume" });
    return serverErrorResponse();
  }
}
