import { prisma } from "@/lib/db";
import { ApiError, errorResponse, listResponse, serverErrorResponse } from "@/lib/errors";
import { logError } from "@/lib/logger";

export const dynamic = "force-dynamic";

const PER_PAGE_DEFAULT = 50;
const PER_PAGE_MAX = 200;
const ACTIONS = new Set(["create", "update"]);

/** The per-import audit: one entry per created or updated product, in apply order. */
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
    const page = Number(url.searchParams.get("page") ?? 1);
    const perPage = Number(url.searchParams.get("per_page") ?? PER_PAGE_DEFAULT);
    const action = url.searchParams.get("action");
    const details: Record<string, string> = {};
    if (!Number.isInteger(page) || page < 1) details.page = "page must be a positive integer.";
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
      details.per_page = `per_page must be between 1 and ${PER_PAGE_MAX}.`;
    }
    if (action !== null && action !== "" && !ACTIONS.has(action)) {
      details.action = "action must be create or update.";
    }
    if (Object.keys(details).length > 0) {
      throw new ApiError("validation_failed", "Invalid query parameters.", details);
    }

    const where = { importId, ...(action ? { action } : {}) };
    const [rows, total] = await Promise.all([
      prisma.importChange.findMany({
        where,
        orderBy: { id: "asc" },
        skip: (page - 1) * perPage,
        take: perPage,
      }),
      prisma.importChange.count({ where }),
    ]);

    const data = rows.map((row) => ({
      sku: row.sku,
      action: row.action,
      batch_number: row.batchNumber,
      fields: JSON.parse(row.fieldsJson) as Record<string, unknown>,
    }));
    return listResponse(data, { page, per_page: perPage, total });
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "GET /api/imports/[id]/changes" });
    return serverErrorResponse();
  }
}
