import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../db";

/**
 * The import state machine (docs/architecture.md). Every transition is a conditional update on
 * the current state, so two racing callers produce exactly one winner and the loser sees `false`.
 */

export const IMPORT_STATES = [
  "uploaded",
  "validating",
  "validated",
  "applying",
  "completed",
  "paused",
  "cancelled",
  "failed",
] as const;
export type ImportState = (typeof IMPORT_STATES)[number];

/** Why an apply stopped short of completion; stored in `imports.pause_reason`. */
export type PauseReason = "batch_failed" | "catalog_locked" | "job_crash_loop";

type DbClient = PrismaClient | Prisma.TransactionClient;

export async function transitionImport(
  importId: number,
  from: ImportState | readonly ImportState[],
  to: ImportState,
  data: Omit<Prisma.ImportUpdateManyMutationInput, "state"> = {},
  client: DbClient = prisma,
): Promise<boolean> {
  const fromStates = typeof from === "string" ? [from] : [...from];
  const updated = await client.import.updateMany({
    where: { id: importId, state: { in: fromStates } },
    data: { ...data, state: to },
  });
  return updated.count === 1;
}

/**
 * An import may resume when it is paused, or when it was cancelled after it had entered
 * applying. "Entered applying" is answered by the existence of an apply job, because
 * `started_at` is also set when validation starts.
 */
export async function canResume(
  row: { id: number; state: string },
  client: DbClient = prisma,
): Promise<boolean> {
  if (row.state === "paused") return true;
  if (row.state !== "cancelled") return false;
  const applyJobs = await client.job.count({ where: { importId: row.id, type: "apply" } });
  return applyJobs > 0;
}
