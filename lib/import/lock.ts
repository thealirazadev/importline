import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { logInfo } from "../logger";

/**
 * Per-catalog lock (docs/architecture.md, "Concurrency: catalog lock"). `catalog_locks` is keyed
 * by catalog id, so acquisition is a plain INSERT that either succeeds or hits the primary key.
 * A lock is taken over only when its heartbeat is stale and its holder has no running job.
 */

export const STALE_LOCK_MS = 120_000;

const MAX_ACQUIRE_ROUNDS = 5;

export type LockAttempt = { acquired: true } | { acquired: false; holderImportId: number };

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export async function acquireCatalogLock(
  input: { catalogId: number; importId: number; workerId: string },
  now: Date = new Date(),
): Promise<LockAttempt> {
  const { catalogId, importId, workerId } = input;
  for (let round = 0; round < MAX_ACQUIRE_ROUNDS; round += 1) {
    try {
      await prisma.catalogLock.create({
        data: { catalogId, importId, workerId, acquiredAt: now, heartbeatAt: now },
      });
      logInfo("lock.acquired", { catalog_id: catalogId, import_id: importId, worker_id: workerId });
      return { acquired: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }

    const held = await prisma.catalogLock.findUnique({ where: { catalogId } });
    if (held === null) continue; // released between our insert and this read

    if (held.importId === importId) {
      // Left behind by an earlier attempt of this same import (a crashed or reclaimed job).
      const adopted = await prisma.catalogLock.updateMany({
        where: { catalogId, importId, heartbeatAt: held.heartbeatAt },
        data: { workerId, heartbeatAt: now },
      });
      if (adopted.count === 1) {
        logInfo("lock.takeover", { catalog_id: catalogId, import_id: importId, from: "self" });
        return { acquired: true };
      }
      continue;
    }

    const stale = now.getTime() - held.heartbeatAt.getTime() > STALE_LOCK_MS;
    const holderRunning =
      (await prisma.job.count({ where: { importId: held.importId, state: "running" } })) > 0;
    if (!stale || holderRunning) return { acquired: false, holderImportId: held.importId };

    // Conditional delete: only the exact stale row we inspected, so two takers cannot both win.
    const removed = await prisma.catalogLock.deleteMany({
      where: { catalogId, importId: held.importId, heartbeatAt: held.heartbeatAt },
    });
    if (removed.count === 1) {
      logInfo("lock.takeover", {
        catalog_id: catalogId,
        import_id: importId,
        from_import_id: held.importId,
      });
    }
  }
  const held = await prisma.catalogLock.findUnique({ where: { catalogId } });
  return { acquired: false, holderImportId: held?.importId ?? 0 };
}

/** Returns false when the lock is no longer held by this import and worker. */
export async function heartbeatCatalogLock(input: {
  catalogId: number;
  importId: number;
  workerId: string;
}): Promise<boolean> {
  const updated = await prisma.catalogLock.updateMany({
    where: { catalogId: input.catalogId, importId: input.importId, workerId: input.workerId },
    data: { heartbeatAt: new Date() },
  });
  return updated.count === 1;
}

/** Releases the import's lock; with `workerId`, only while that worker still holds it. */
export async function releaseCatalogLock(input: {
  catalogId: number;
  importId: number;
  workerId?: string;
}): Promise<void> {
  const removed = await prisma.catalogLock.deleteMany({
    where: {
      catalogId: input.catalogId,
      importId: input.importId,
      ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
    },
  });
  if (removed.count > 0) {
    logInfo("lock.released", { catalog_id: input.catalogId, import_id: input.importId });
  }
}

/**
 * The API's pre-check before enqueueing an apply: the id of another import holding a fresh lock
 * on this catalog, or null. The worker re-checks when it acquires, so this only covers the
 * common case and never grants anything.
 */
export async function catalogLockHolder(
  catalogId: number,
  importId: number,
  now: Date = new Date(),
): Promise<number | null> {
  const held = await prisma.catalogLock.findUnique({ where: { catalogId } });
  if (held === null || held.importId === importId) return null;
  if (now.getTime() - held.heartbeatAt.getTime() > STALE_LOCK_MS) {
    const holderRunning =
      (await prisma.job.count({ where: { importId: held.importId, state: "running" } })) > 0;
    if (!holderRunning) return null;
  }
  return held.importId;
}
