import { prisma } from "@/lib/db";
import { ApiError, listResponse, errorResponse, serverErrorResponse } from "@/lib/errors";
import { logError } from "@/lib/logger";
import { parsePagination } from "@/lib/request";

export const dynamic = "force-dynamic";

const SEVERITIES = ["error", "warning"];

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const importId = Number(id);
    if (!Number.isInteger(importId) || importId < 1) {
      throw new ApiError("not_found", "That import does not exist.");
    }

    const exists = await prisma.import.findUnique({
      where: { id: importId },
      select: { id: true },
    });
    if (exists === null) throw new ApiError("not_found", "That import does not exist.");

    const url = new URL(request.url);
    const { page, perPage: per_page } = parsePagination(url);
    const severity = url.searchParams.get("severity");
    const code = url.searchParams.get("code");
    if (severity && !SEVERITIES.includes(severity)) {
      throw new ApiError("validation_failed", "Invalid severity filter.", {
        severity: `severity must be one of ${SEVERITIES.join(", ")}.`,
      });
    }

    const where: { importId: number; severity?: string; code?: string } = { importId };
    if (severity) where.severity = severity;
    if (code) where.code = code;

    const [total, errors] = await Promise.all([
      prisma.importRowError.count({ where }),
      prisma.importRowError.findMany({
        where,
        orderBy: [{ rowNumber: "asc" }, { id: "asc" }],
        skip: (page - 1) * per_page,
        take: per_page,
      }),
    ]);

    // docs/api-contracts.md shape; storage stays camelCase.
    const data = errors.map((e) => ({
      row_number: e.rowNumber,
      column: e.columnName,
      code: e.code,
      severity: e.severity,
      phase: e.phase,
      message: e.message,
    }));
    return listResponse(data, { page, per_page, total });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "GET /api/imports/[id]/errors" });
    return serverErrorResponse();
  }
}
