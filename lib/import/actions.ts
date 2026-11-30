import type { Import } from "@prisma/client";
import { prisma } from "../db";
import { ApiError } from "../errors";
import { logInfo } from "../logger";
import { catalogLockHolder } from "./lock";
import { enqueueJob } from "./queue";
import { canResume, transitionImport } from "./status";

/**
 * Operator actions on an import (docs/api-contracts.md). Each one is a conditional state
 * transition, and the transitions that start work enqueue their job in the same transaction, so
 * a double click or two racing tabs produce one job and one 409.
 */

async function loadImport(importId: number): Promise<Import> {
  const row = await prisma.import.findUnique({ where: { id: importId } });
  if (row === null) throw new ApiError("not_found", "That import does not exist.");
  return row;
}

function conflict(row: Import, action: string): ApiError {
  return new ApiError("state_conflict", `This import is ${row.state}; it cannot be ${action}.`, {
    state: row.state,
  });
}

async function assertCatalogFree(row: Import): Promise<void> {
  const holder = await catalogLockHolder(row.catalogId, row.id);
  if (holder !== null) {
    throw new ApiError("catalog_locked", "Another import is applying to this catalog.", {
      holder_import_id: holder,
    });
  }
}

async function reload(importId: number): Promise<Import> {
  return loadImport(importId);
}

/** validated -> applying, with a fresh apply job. */
export async function startApply(importId: number): Promise<Import> {
  const row = await loadImport(importId);
  if (row.state !== "validated") throw conflict(row, "applied");
  await assertCatalogFree(row);

  const moved = await prisma.$transaction(async (tx) => {
    const ok = await transitionImport(
      importId,
      "validated",
      "applying",
      {
        processedRows: 0,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        lastCommittedBatch: 0,
        failingBatch: null,
        pauseReason: null,
        cancelRequested: false,
        startedAt: new Date(),
        finishedAt: null,
      },
      tx,
    );
    if (ok) await enqueueJob({ type: "apply", importId }, tx);
    return ok;
  });
  if (!moved) throw conflict(await reload(importId), "applied");
  logInfo("apply.started", { import_id: importId, trigger: "operator" });
  return reload(importId);
}

/** paused (or cancelled mid-apply) -> applying, resuming after the last committed batch. */
export async function resumeApply(importId: number): Promise<Import> {
  const row = await loadImport(importId);
  if (!(await canResume(row))) throw conflict(row, "resumed");
  await assertCatalogFree(row);

  const moved = await prisma.$transaction(async (tx) => {
    const live = await tx.job.count({ where: { importId, state: { in: ["queued", "running"] } } });
    if (live > 0) return false;
    const ok = await transitionImport(
      importId,
      row.state as "paused" | "cancelled",
      "applying",
      { cancelRequested: false, pauseReason: null, failingBatch: null, finishedAt: null },
      tx,
    );
    if (ok) await enqueueJob({ type: "apply", importId }, tx);
    return ok;
  });
  if (!moved) throw conflict(await reload(importId), "resumed");
  logInfo("import.resumed", { import_id: importId, from: row.state });
  return reload(importId);
}

/**
 * Before any work starts the import is cancelled at once. While a job runs, the request is
 * recorded and the worker stops at the next chunk or batch boundary.
 */
export async function cancelImport(importId: number): Promise<{ row: Import; immediate: boolean }> {
  const row = await loadImport(importId);
  if (row.state === "uploaded" || row.state === "validated") {
    const ok = await transitionImport(importId, row.state, "cancelled", {
      finishedAt: new Date(),
    });
    if (!ok) throw conflict(await reload(importId), "cancelled");
    logInfo("import.cancelled", { import_id: importId, from: row.state });
    return { row: await reload(importId), immediate: true };
  }
  if (row.state === "validating" || row.state === "applying") {
    const updated = await prisma.import.updateMany({
      where: { id: importId, state: { in: ["validating", "applying"] } },
      data: { cancelRequested: true },
    });
    if (updated.count === 0) throw conflict(await reload(importId), "cancelled");
    return { row: await reload(importId), immediate: false };
  }
  throw conflict(row, "cancelled");
}
