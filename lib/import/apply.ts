import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { env } from "../env";
import { logError, logInfo } from "../logger";
import { csvOptionsFor, isBlankRecord, readRecords } from "../csv/stream";
import {
  type Mapping,
  type NormalizedRow,
  toRawRow,
  validateAndNormalizeRow,
} from "../validate/row";
import { verifyStoredFile } from "./file";
import {
  acquireCatalogLock,
  heartbeatCatalogLock,
  isUniqueViolation,
  releaseCatalogLock,
} from "./lock";
import { transitionImport } from "./status";

/**
 * The apply engine (docs/architecture.md, "Exactly-once batch application").
 *
 * Valid rows are re-derived from the immutable file in file order and grouped into batches of
 * `imports.batch_size`. Each batch is one transaction whose first statement inserts its
 * `import_batches` ledger row; the unique (import_id, batch_number) makes a second application of
 * a committed batch abort before any product write. Resume skips every record up to the last
 * committed batch's `last_row`, so batch boundaries are reproduced exactly.
 */

export const LOCK_HEARTBEAT_MS = 10_000;
const SKU_LOOKUP_CHUNK = 500; // SQLite's default host-parameter cap is 999
const BATCH_TX_TIMEOUT_MS = 120_000;
const BATCH_TX_MAX_WAIT_MS = 30_000;

export type PlannedRow = {
  rowNumber: number;
  value: NormalizedRow;
  hash: string;
  /** Stock left empty keeps the stored stock on update (and defaults to 0 on create). */
  stockProvided: boolean;
};

export type BatchCounts = { created: number; updated: number; skipped: number };

export type ApplyOutcome =
  | { state: "completed" | "cancelled" | "skipped" | "lost" }
  | { state: "paused"; reason: "batch_failed" | "catalog_locked"; error?: string }
  | { state: "failed"; reason: string };

export type ApplyOptions = {
  workerId: string;
  /** When set, the run stops as soon as this job is no longer held by `workerId`. */
  jobId?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
};

class BatchAlreadyAppliedError extends Error {
  constructor(importId: number, batchNumber: number) {
    super(`batch ${batchNumber} of import ${importId} is already in the ledger`);
    this.name = "BatchAlreadyAppliedError";
  }
}

/** Delay before retry `attempt + 1`: 5 s, 10 s, 20 s, 40 s, then capped at 60 s. */
export function retryDelayMs(attempt: number): number {
  return Math.min(5 * 2 ** (attempt - 1), 60) * 1000;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type ProductSnapshot = {
  name: string;
  price_cents: number;
  stock: number;
  category: string | null;
  description: string | null;
  image_url: string | null;
  rowHash: string;
};

export type AuditValue = string | number | null;

type WrittenField = keyof Omit<ProductSnapshot, "rowHash">;

export function snapshotOf(product: {
  name: string;
  priceCents: number;
  stock: number;
  category: string | null;
  description: string | null;
  imageUrl: string | null;
  rowHash: string;
}): ProductSnapshot {
  return {
    name: product.name,
    price_cents: product.priceCents,
    stock: product.stock,
    category: product.category,
    description: product.description,
    image_url: product.imageUrl,
    rowHash: product.rowHash,
  };
}

/**
 * The product fields a row writes: required fields always, optional ones only when mapped, and
 * stock on update only when its cell was filled (an empty cell keeps the stored stock).
 */
export function writtenKeys(
  mapping: Mapping,
  stockProvided: boolean,
  forCreate: boolean,
): WrittenField[] {
  const keys: WrittenField[] = ["name", "price_cents"];
  if (forCreate || (mapping.stock !== undefined && stockProvided)) keys.push("stock");
  if (mapping.category !== undefined) keys.push("category");
  if (mapping.description !== undefined) keys.push("description");
  if (mapping.image_url !== undefined) keys.push("image_url");
  return keys;
}

/** The values a row writes, for the keys `writtenKeys` picks. */
export function writtenFields(
  row: PlannedRow,
  mapping: Mapping,
  forCreate: boolean,
): Partial<Record<WrittenField, AuditValue>> {
  const fields: Partial<Record<WrittenField, AuditValue>> = {};
  for (const key of writtenKeys(mapping, row.stockProvided, forCreate)) {
    fields[key] = row.value[key];
  }
  return fields;
}

/**
 * The written fields whose value differs from the stored product, as [old, new]. Empty means
 * the update would change nothing a reader sees, which apply (and the dry run) count as a skip.
 */
export function changedFields(
  before: ProductSnapshot,
  fields: Partial<Record<WrittenField, AuditValue>>,
): Record<string, [AuditValue, AuditValue]> {
  const diff: Record<string, [AuditValue, AuditValue]> = {};
  for (const [field, next] of Object.entries(fields)) {
    const previous = before[field as WrittenField];
    if (previous !== next) diff[field] = [previous, next as AuditValue];
  }
  return diff;
}

/**
 * A digest of field values, so the dry run can hold one string per SKU instead of the row and
 * still tell whether `changedFields` would be empty: equal digests over the same keys mean
 * equal values. Types are kept apart (5 and "5" differ), as `!==` keeps them apart.
 */
export function fieldsDigest(fields: Partial<Record<WrittenField, AuditValue>>): string {
  const entries = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function toProductData(fields: Partial<Record<string, AuditValue>>) {
  const data: Prisma.ProductUncheckedUpdateInput = {};
  if (fields.name !== undefined) data.name = fields.name as string;
  if (fields.price_cents !== undefined) data.priceCents = fields.price_cents as number;
  if (fields.stock !== undefined) data.stock = fields.stock as number;
  if (fields.category !== undefined) data.category = fields.category as string | null;
  if (fields.description !== undefined) data.description = fields.description as string | null;
  if (fields.image_url !== undefined) data.imageUrl = fields.image_url as string | null;
  return data;
}

/**
 * Applies one batch atomically. Throws `BatchAlreadyAppliedError` when the ledger already holds
 * this batch number; any other error rolls the whole batch back.
 */
export async function applyBatch(input: {
  importId: number;
  catalogId: number;
  batchNumber: number;
  rows: readonly PlannedRow[];
  mapping: Mapping;
}): Promise<BatchCounts> {
  const { importId, catalogId, batchNumber, rows, mapping } = input;
  if (rows.length === 0) throw new Error("a batch needs at least one row");

  return prisma.$transaction(
    async (tx) => {
      // First statement: the ledger row. A committed batch stops here on the unique key.
      try {
        await tx.importBatch.create({
          data: {
            importId,
            batchNumber,
            firstRow: rows[0].rowNumber,
            lastRow: rows[rows.length - 1].rowNumber,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            appliedAt: new Date(),
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw new BatchAlreadyAppliedError(importId, batchNumber);
        throw error;
      }

      const skus = [...new Set(rows.map((row) => row.value.sku))];
      const current = new Map<string, ProductSnapshot>();
      for (let i = 0; i < skus.length; i += SKU_LOOKUP_CHUNK) {
        const found = await tx.product.findMany({
          where: { catalogId, sku: { in: skus.slice(i, i + SKU_LOOKUP_CHUNK) } },
        });
        for (const product of found) current.set(product.sku, snapshotOf(product));
      }

      const counts: BatchCounts = { created: 0, updated: 0, skipped: 0 };
      const changes: Prisma.ImportChangeCreateManyInput[] = [];

      // Rows run in file order, so a SKU repeated inside a batch ends with its last occurrence.
      for (const row of rows) {
        const sku = row.value.sku;
        const before = current.get(sku);

        if (before === undefined) {
          const fields = writtenFields(row, mapping, true);
          const created = await tx.product.create({
            data: {
              catalogId,
              sku,
              name: row.value.name,
              priceCents: row.value.price_cents,
              stock: row.value.stock,
              category: row.value.category,
              description: row.value.description,
              imageUrl: row.value.image_url,
              rowHash: row.hash,
              lastImportId: importId,
            },
          });
          current.set(sku, snapshotOf(created));
          changes.push({
            importId,
            batchNumber,
            sku,
            action: "create",
            fieldsJson: JSON.stringify(fields),
          });
          counts.created += 1;
          continue;
        }

        if (before.rowHash === row.hash) {
          counts.skipped += 1;
          continue;
        }

        const fields = writtenFields(row, mapping, false);
        const diff = changedFields(before, fields);
        if (Object.keys(diff).length === 0) {
          // The hash moved but no written field did (for example an empty stock cell that
          // keeps the stored stock). Record the new hash so the next identical file skips, but
          // count it as a skip: the product a reader sees is unchanged.
          await tx.product.update({
            where: { catalogId_sku: { catalogId, sku } },
            data: { rowHash: row.hash },
          });
          current.set(sku, { ...before, rowHash: row.hash });
          counts.skipped += 1;
          continue;
        }
        const updated = await tx.product.update({
          where: { catalogId_sku: { catalogId, sku } },
          data: { ...toProductData(fields), rowHash: row.hash, lastImportId: importId },
        });
        current.set(sku, snapshotOf(updated));
        changes.push({
          importId,
          batchNumber,
          sku,
          action: "update",
          fieldsJson: JSON.stringify(diff),
        });
        counts.updated += 1;
      }

      if (changes.length > 0) await tx.importChange.createMany({ data: changes });

      await tx.importBatch.update({
        where: { importId_batchNumber: { importId, batchNumber } },
        data: {
          createdCount: counts.created,
          updatedCount: counts.updated,
          skippedCount: counts.skipped,
        },
      });
      await tx.import.update({
        where: { id: importId },
        data: {
          createdCount: { increment: counts.created },
          updatedCount: { increment: counts.updated },
          skippedCount: { increment: counts.skipped },
          processedRows: { increment: rows.length },
          lastCommittedBatch: batchNumber,
        },
      });
      return counts;
    },
    { timeout: BATCH_TX_TIMEOUT_MS, maxWait: BATCH_TX_MAX_WAIT_MS },
  );
}

/** Valid rows after `resumeAfterRow`, in file order, grouped into batches of `batchSize`. */
export async function* planBatches(input: {
  filePath: string;
  delimiter: string;
  encoding: string;
  headers: readonly string[];
  mapping: Mapping;
  batchSize: number;
  resumeAfterRow: number;
}): AsyncGenerator<PlannedRow[]> {
  const { headers, mapping, batchSize, resumeAfterRow } = input;
  let batch: PlannedRow[] = [];
  for await (const record of readRecords(input.filePath, csvOptionsFor(input))) {
    if (record.rowNumber === 1 || record.rowNumber <= resumeAfterRow) continue;
    if (isBlankRecord(record.cells)) continue;
    const rawRow = toRawRow(headers, record.cells);
    const result = validateAndNormalizeRow(rawRow, mapping, headers.length, record.cells.length);
    if (!result.ok) continue; // reported by validation; never applied
    const stockCell = mapping.stock === undefined ? "" : (rawRow[mapping.stock] ?? "");
    batch.push({
      rowNumber: record.rowNumber,
      value: result.value,
      hash: result.hash,
      stockProvided: stockCell.trim() !== "",
    });
    if (batch.length >= batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

type Gate = "continue" | "cancel" | "lost";

async function checkGate(importId: number, options: ApplyOptions): Promise<Gate> {
  const current = await prisma.import.findUnique({
    where: { id: importId },
    select: { state: true, cancelRequested: true },
  });
  if (current === null || current.state !== "applying") return "lost";
  if (options.jobId !== undefined) {
    const held = await prisma.job.count({
      where: { id: options.jobId, state: "running", lockedBy: options.workerId },
    });
    if (held === 0) return "lost";
  }
  return current.cancelRequested ? "cancel" : "continue";
}

/** Body of an `apply` job. Leaves the import completed, paused, cancelled or failed. */
export async function runApplyJob(importId: number, options: ApplyOptions): Promise<ApplyOutcome> {
  const maxAttempts = options.maxAttempts ?? env.BATCH_MAX_ATTEMPTS;
  const sleep = options.sleep ?? defaultSleep;

  const row = await prisma.import.findUnique({ where: { id: importId } });
  if (row === null || row.state !== "applying") return { state: "skipped" };
  const lockKey = { catalogId: row.catalogId, importId, workerId: options.workerId };

  const fail = async (reason: string): Promise<ApplyOutcome> => {
    await transitionImport(importId, "applying", "failed", {
      pauseReason: reason,
      finishedAt: new Date(),
    });
    await releaseCatalogLock(lockKey);
    logError("import.failed", new Error(reason), { import_id: importId });
    return { state: "failed", reason };
  };

  const file = await verifyStoredFile(row.storedPath, row.fileSha256);
  if (file !== "ok") return fail("file_missing");
  if (row.mappingJson === null) return fail("no_mapping");
  const mapping = JSON.parse(row.mappingJson) as Mapping;
  const headers = JSON.parse(row.headerJson) as string[];

  const lock = await acquireCatalogLock(lockKey);
  if (!lock.acquired) {
    await transitionImport(importId, "applying", "paused", { pauseReason: "catalog_locked" });
    logInfo("import.paused", {
      import_id: importId,
      reason: "catalog_locked",
      holder_import_id: lock.holderImportId,
    });
    return { state: "paused", reason: "catalog_locked" };
  }

  const lockBeat = setInterval(() => {
    void heartbeatCatalogLock(lockKey).catch((error: unknown) => {
      logError("job.failed", error, { import_id: importId, task: "lock_heartbeat" });
    });
  }, LOCK_HEARTBEAT_MS);

  let batchNumber = 0;
  try {
    // The ledger, not the denormalized counter, is the resume authority.
    const tail = await prisma.importBatch.findFirst({
      where: { importId },
      orderBy: { batchNumber: "desc" },
    });
    batchNumber = (tail?.batchNumber ?? 0) + 1;
    logInfo("apply.started", {
      import_id: importId,
      catalog_id: row.catalogId,
      first_batch: batchNumber,
      resume_after_row: tail?.lastRow ?? 0,
    });

    const batches = planBatches({
      filePath: row.storedPath,
      delimiter: row.delimiter,
      encoding: row.encoding,
      headers,
      mapping,
      batchSize: row.batchSize,
      resumeAfterRow: tail?.lastRow ?? 0,
    });

    for await (const rows of batches) {
      const gate = await checkGate(importId, options);
      if (gate === "lost") return { state: "lost" };
      if (gate === "cancel") {
        await transitionImport(importId, "applying", "cancelled", { finishedAt: new Date() });
        logInfo("import.cancelled", { import_id: importId, next_batch: batchNumber });
        return { state: "cancelled" };
      }

      let lastError: unknown = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const counts = await applyBatch({
            importId,
            catalogId: row.catalogId,
            batchNumber,
            rows,
            mapping,
          });
          logInfo("batch.applied", {
            import_id: importId,
            batch_number: batchNumber,
            created: counts.created,
            updated: counts.updated,
            skipped: counts.skipped,
          });
          lastError = null;
          break;
        } catch (error) {
          if (error instanceof BatchAlreadyAppliedError) {
            lastError = null; // committed by an earlier attempt; the ledger makes this a no-op
            break;
          }
          lastError = error;
          if (attempt < maxAttempts) {
            const delay = retryDelayMs(attempt);
            logError("batch.retry", error, {
              import_id: importId,
              batch_number: batchNumber,
              attempt,
              delay_ms: delay,
            });
            await sleep(delay);
          }
        }
      }

      if (lastError !== null) {
        const message = lastError instanceof Error ? lastError.message : String(lastError);
        logError("batch.failed", lastError, { import_id: importId, batch_number: batchNumber });
        await transitionImport(importId, "applying", "paused", {
          pauseReason: "batch_failed",
          failingBatch: batchNumber,
        });
        logInfo("import.paused", {
          import_id: importId,
          reason: "batch_failed",
          batch_number: batchNumber,
        });
        return { state: "paused", reason: "batch_failed", error: message };
      }
      batchNumber += 1;
    }

    const completed = await transitionImport(importId, "applying", "completed", {
      finishedAt: new Date(),
      failingBatch: null,
      pauseReason: null,
    });
    if (!completed) return { state: "lost" };
    logInfo("import.completed", { import_id: importId, batches: batchNumber - 1 });
    return { state: "completed" };
  } catch (error) {
    // Reading or parsing the file failed outside a batch transaction. Nothing partial was
    // written, so the import pauses and can resume from the ledger.
    const message = error instanceof Error ? error.message : String(error);
    logError("batch.failed", error, { import_id: importId, batch_number: batchNumber });
    await transitionImport(importId, "applying", "paused", {
      pauseReason: "batch_failed",
      failingBatch: batchNumber,
    });
    return { state: "paused", reason: "batch_failed", error: message };
  } finally {
    clearInterval(lockBeat);
    // Scoped to this worker: if the job was reclaimed, the new holder's lock stays in place.
    await releaseCatalogLock(lockKey).catch((error: unknown) => {
      logError("job.failed", error, { import_id: importId, task: "lock_release" });
    });
  }
}
