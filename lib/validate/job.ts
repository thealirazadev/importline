import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logInfo, logError } from "@/lib/logger";
import { readRecords, csvOptionsFor, isBlankRecord } from "@/lib/csv/stream";
import { verifyStoredFile } from "@/lib/import/file";
import { fieldsDigest, snapshotOf, writtenFields, writtenKeys } from "@/lib/import/apply";
import { validateAndNormalizeRow, type Mapping } from "./row";

export const ROW_LIMIT = 500_000;
const BATCH_SIZE = 500;
// Existing SKUs are looked up 500 at a time: SQLite's default host-parameter cap is 999.
const SKU_CHUNK_SIZE = 500;
const REPLACEMENT_CHAR = "\uFFFD";

/**
 * Leaves `validating` only if the import is still there. Every exit of the job goes through
 * this conditional update, so a validation run never overwrites a state someone else set.
 */
async function settle(
  importId: number,
  data: Omit<Prisma.ImportUpdateManyMutationInput, "state"> & { state: string },
): Promise<boolean> {
  const updated = await prisma.import.updateMany({
    where: { id: importId, state: "validating" },
    data,
  });
  return updated.count === 1;
}

export type ValidationOptions = {
  rowLimit?: number;
  /** With `workerId`: the run stops as soon as this job is no longer held by that worker. */
  jobId?: number;
  workerId?: string;
};

/**
 * False once the job was re-claimed (its heartbeat went stale) and another worker holds it. That
 * worker validates the file afresh, so this run stops without writing anything more.
 */
async function holdsJob(options: ValidationOptions): Promise<boolean> {
  if (options.jobId === undefined || options.workerId === undefined) return true;
  const held = await prisma.job.count({
    where: { id: options.jobId, state: "running", lockedBy: options.workerId },
  });
  return held === 1;
}

export async function runValidationJob(
  importId: number,
  options: ValidationOptions = {},
): Promise<void> {
  const rowLimit = options.rowLimit ?? ROW_LIMIT;
  const importRow = await prisma.import.findUnique({ where: { id: importId } });
  if (!importRow) {
    logError("validate.failed", new Error("Import not found"), { import_id: importId });
    return;
  }
  if (importRow.state !== "validating") return; // cancelled or re-mapped before the job ran

  if (!importRow.mappingJson) {
    await settle(importId, { state: "failed", pauseReason: "no_mapping" });
    logError("validate.failed", new Error("No mapping"), { import_id: importId });
    return;
  }

  // The stored upload is immutable; a missing or altered file fails the import cleanly.
  const file = await verifyStoredFile(importRow.storedPath, importRow.fileSha256).catch(
    () => "missing" as const,
  );
  if (file !== "ok") {
    await settle(importId, { state: "failed", pauseReason: "file_missing" });
    logError("validate.failed", new Error(`stored file ${file}`), { import_id: importId });
    return;
  }

  const mapping = JSON.parse(importRow.mappingJson) as Mapping;
  const headers = JSON.parse(importRow.headerJson) as string[];

  try {
    // Clear any prior validation rows and progress
    await prisma.importRowError.deleteMany({ where: { importId } });
    await prisma.import.update({ where: { id: importId }, data: { processedRows: 0 } });

    let rowNumber = 0;
    let errorRows = 0;
    let warningRows = 0;
    const errors: Array<{
      phase: string;
      rowNumber: number;
      columnName: string | null;
      code: string;
      severity: string;
      message: string;
    }> = [];
    // Per SKU, what the dry run needs to reach apply's verdict without keeping the row: its
    // hash, whether its stock cell was filled (which decides the written fields) and a digest
    // of the values an update would write.
    const skuMap = new Map<
      string,
      { hash: string; rowNumber: number; stockProvided: boolean; updateDigest: string }
    >();

    const records = readRecords(importRow.storedPath, csvOptionsFor(importRow));

    for await (const record of records) {
      // Skip header and blank rows; blank lines never count toward the row cap.
      if (record.rowNumber === 1 || isBlankRecord(record.cells)) {
        continue;
      }

      rowNumber++;
      if (rowNumber > rowLimit) {
        await settle(importId, { state: "failed", pauseReason: "row_limit_exceeded" });
        logError("validate.failed", new Error("Row limit exceeded"), { import_id: importId });
        return;
      }

      // At chunk boundaries: publish progress and honor cancel (one write and one read per
      // BATCH_SIZE rows, not per row).
      if (rowNumber % BATCH_SIZE === 0) {
        if (!(await holdsJob(options))) return;
        await prisma.import.update({
          where: { id: importId },
          data: { processedRows: rowNumber },
        });
        const check = await prisma.import.findUnique({
          where: { id: importId },
          select: { state: true, cancelRequested: true },
        });
        if (check?.state !== "validating") return; // moved on without us
        if (check.cancelRequested) {
          await settle(importId, { state: "cancelled", finishedAt: new Date() });
          logInfo("import.cancelled", { import_id: importId });
          return;
        }
      }

      // Convert cells array to object using headers
      const rawRow: Record<string, string> = {};
      headers.forEach((header, index) => {
        rawRow[header] = record.cells[index] || "";
      });

      const validation = validateAndNormalizeRow(
        rawRow,
        mapping,
        headers.length,
        record.cells.length,
      );

      // Invalid byte sequences were decoded leniently to U+FFFD (docs/architecture.md).
      let rowHasWarning = false;
      const replacedAt = record.cells.findIndex((cell) => cell.includes(REPLACEMENT_CHAR));
      if (replacedAt !== -1) {
        rowHasWarning = true;
        errors.push({
          phase: "validate",
          rowNumber: record.rowNumber,
          columnName: headers[replacedAt] ?? null,
          code: "encoding_replacement",
          severity: "warning",
          message: "The row contains bytes that are not valid in the file's encoding.",
        });
      }

      if (!validation.ok) {
        errorRows++;
        for (const err of validation.errors) {
          errors.push({
            phase: "validate",
            // The CSV record number with the header as row 1, as spreadsheets count.
            rowNumber: record.rowNumber,
            columnName: err.field || null,
            code: err.code,
            severity: "error",
            message: err.message,
          });
        }
      } else {
        const normalized = validation.value;
        // Check for duplicate SKU
        const prior = skuMap.get(normalized.sku);
        if (prior) {
          rowHasWarning = true;
          errors.push({
            phase: "validate",
            rowNumber: record.rowNumber,
            columnName: mapping.sku ?? "sku",
            code: "duplicate_sku",
            severity: "warning",
            message: `SKU "${normalized.sku}" also appears at row ${prior.rowNumber}; the last occurrence wins.`,
          });
        }
        // Same rule as apply's plan: an empty stock cell keeps the stored stock.
        const stockCell = mapping.stock === undefined ? "" : (rawRow[mapping.stock] ?? "");
        const stockProvided = stockCell.trim() !== "";
        const planned = {
          rowNumber: record.rowNumber,
          value: normalized,
          hash: validation.hash,
          stockProvided,
        };
        skuMap.set(normalized.sku, {
          hash: validation.hash,
          rowNumber: record.rowNumber,
          stockProvided,
          updateDigest: fieldsDigest(writtenFields(planned, mapping, false)),
        });
      }
      if (rowHasWarning) warningRows++;

      // Write errors in batches
      if (errors.length >= BATCH_SIZE) {
        if (!(await holdsJob(options))) return;
        await prisma.importRowError.createMany({
          data: errors.map((e) => ({ ...e, importId })),
        });
        errors.length = 0;
      }
    }

    // Write remaining errors
    if (!(await holdsJob(options))) return;
    if (errors.length > 0) {
      await prisma.importRowError.createMany({
        data: errors.map((e) => ({ ...e, importId })),
      });
    }

    // Compute dry-run counts
    const skuList = Array.from(skuMap.keys());
    let wouldCreate = 0;
    let wouldUpdate = 0;
    let wouldSkip = 0;

    for (let i = 0; i < skuList.length; i += SKU_CHUNK_SIZE) {
      const chunk = skuList.slice(i, i + SKU_CHUNK_SIZE);
      const existing = await prisma.product.findMany({
        where: {
          catalogId: importRow.catalogId,
          sku: { in: chunk },
        },
        select: {
          sku: true,
          name: true,
          priceCents: true,
          stock: true,
          category: true,
          description: true,
          imageUrl: true,
          rowHash: true,
        },
      });

      const existingMap = new Map(existing.map((p) => [p.sku, snapshotOf(p)]));
      for (const sku of chunk) {
        const rowData = skuMap.get(sku);
        if (!rowData) continue; // Should never happen, but safe guard
        const before = existingMap.get(sku);
        if (before === undefined) {
          wouldCreate++;
        } else if (before.rowHash === rowData.hash) {
          wouldSkip++;
        } else {
          // Apply's comparison: a moved hash with no written field changed (an emptied
          // stock cell, for example) is a skip, not an update.
          const stored: Record<string, string | number | null> = {};
          for (const key of writtenKeys(mapping, rowData.stockProvided, false)) {
            stored[key] = before[key];
          }
          if (fieldsDigest(stored) === rowData.updateDigest) wouldSkip++;
          else wouldUpdate++;
        }
      }
    }

    // Transition to validated, unless the import was cancelled or moved meanwhile.
    if (!(await holdsJob(options))) return;
    const settled = await settle(importId, {
      state: "validated",
      totalRows: rowNumber,
      processedRows: rowNumber,
      errorRows,
      warningRows,
      wouldCreate,
      wouldUpdate,
      wouldSkip,
    });
    if (!settled) return;

    logInfo("validate.completed", {
      import_id: importId,
      total_rows: rowNumber,
      error_rows: errorRows,
      would_create: wouldCreate,
      would_update: wouldUpdate,
      would_skip: wouldSkip,
    });
  } catch (error) {
    await settle(importId, { state: "failed", pauseReason: "validation_error" });
    logError("validate.failed", error, { import_id: importId });
  }
}
