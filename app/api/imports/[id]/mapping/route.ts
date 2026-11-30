import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { ApiError, dataResponse, errorResponse, serverErrorResponse } from "@/lib/errors";
import { headerSignature, validateMapping } from "@/lib/import/mapping";
import { toImportDetail } from "@/lib/import/serialize";
import { logError, logInfo } from "@/lib/logger";
import { readJsonObject } from "@/lib/request";

export const dynamic = "force-dynamic";

/** `template_name` is accepted for older clients; `save_template` is the documented name. */
const MAPPING_REQUEST_FIELDS = [
  "mapping",
  "delimiter",
  "encoding",
  "save_template",
  "template_name",
] as const;

const VALID_DELIMITERS = [",", ";", "\t", "|"];
const VALID_ENCODINGS = ["utf-8", "utf-16le", "utf-16be", "windows-1252"];
const MAX_TEMPLATE_NAME = 128;
const INVALID = Symbol("invalid");

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const importId = Number(id);
    if (!Number.isInteger(importId) || importId < 1) {
      throw new ApiError("not_found", "That import does not exist.");
    }

    const row = await prisma.import.findUnique({ where: { id: importId } });
    if (row === null) throw new ApiError("not_found", "That import does not exist.");

    const payload = await readJsonObject(request, MAPPING_REQUEST_FIELDS);

    const headers = JSON.parse(row.headerJson) as string[];
    const result = validateMapping(headers, payload.mapping);
    if (result.errors) throw new ApiError("validation_failed", "Invalid mapping", result.errors);

    const details: Record<string, string> = {};
    const delimiter = readChoice(payload.delimiter, VALID_DELIMITERS);
    if (delimiter === INVALID) details.delimiter = "must be one of , ; tab |";
    const encoding = readChoice(payload.encoding, VALID_ENCODINGS);
    if (encoding === INVALID) details.encoding = `must be one of ${VALID_ENCODINGS.join(", ")}`;
    const templateName = readTemplateName(payload.save_template ?? payload.template_name);
    if (templateName === INVALID) {
      details.save_template = `a name of at most ${MAX_TEMPLATE_NAME} characters`;
    }
    if (delimiter === INVALID || encoding === INVALID || templateName === INVALID) {
      throw new ApiError("validation_failed", "Invalid mapping request", details);
    }

    const mappingJson = JSON.stringify(result.fieldMap);
    let updated;
    try {
      updated = await prisma.$transaction(async (tx) => {
        const moved = await tx.import.update({
          where: { id: importId, state: { in: ["uploaded", "validated"] } },
          data: {
            mappingJson,
            delimiter: delimiter ?? row.delimiter,
            encoding: encoding ?? row.encoding,
            state: "validating",
            startedAt: new Date(),
          },
        });
        await tx.job.create({
          data: { type: "validate", importId, state: "queued", runAfter: new Date() },
        });
        if (templateName !== null) {
          const signature = headerSignature(headers);
          await tx.mappingTemplate.upsert({
            where: { name: templateName },
            create: { name: templateName, mappingJson, headerSignature: signature },
            update: { mappingJson, headerSignature: signature, lastUsedAt: new Date() },
          });
        }
        return moved;
      });
    } catch (error) {
      // The guarded update matched no row: the import left uploaded/validated meanwhile.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new ApiError("state_conflict", `The import is ${row.state}; mapping is not allowed.`);
      }
      throw error;
    }

    logInfo("mapping.saved", { import_id: importId, template_name: templateName });
    return dataResponse(toImportDetail(updated));
  } catch (error) {
    if (error instanceof ApiError) return errorResponse(error);
    logError("api.failed", error, { route: "PUT /api/imports/[id]/mapping" });
    return serverErrorResponse();
  }
}

/** An optional choice: undefined when absent or null, INVALID for a non-string or unlisted value. */
function readChoice(
  value: unknown,
  allowed: readonly string[],
): string | undefined | typeof INVALID {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && allowed.includes(value) ? value : INVALID;
}

/** The optional template name, trimmed; null when absent or blank. */
function readTemplateName(value: unknown): string | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return INVALID;
  const name = value.trim();
  if (name === "") return null;
  return name.length > MAX_TEMPLATE_NAME || name.includes("\0") ? INVALID : name;
}
