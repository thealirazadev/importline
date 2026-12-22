import type { Job } from "@prisma/client";
import { dbReady, prisma } from "../lib/db";
import { logError, logInfo } from "../lib/logger";
import { runValidationJob } from "../lib/validate/job";
import { runApplyJob } from "../lib/import/apply";
import {
  HEARTBEAT_INTERVAL_MS,
  IDLE_POLL_INTERVAL_MS,
  POLL_INTERVAL_MS,
  claimNextJob,
  createWorkerId,
  failJob,
  finishJob,
  heartbeatJob,
  reclaimStaleJobs,
  sweepOrphanUploads,
} from "../lib/import/queue";

/** Long-running worker: claim a job, heartbeat while it runs, sweep stale work when idle. */

const JANITOR_INTERVAL_MS = 30_000;

let stopping = false;

export function requestStop(): void {
  stopping = true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Dispatch a claimed job to its body. Returns a note for `jobs.last_error` when the work ended
 * short of success without the job itself failing (jobs are transport; the import is truth).
 */
async function runJobBody(job: Job, workerId: string): Promise<string | undefined> {
  if (job.type === "validate") {
    await runValidationJob(job.importId, { jobId: job.id, workerId });
    return undefined;
  }
  if (job.type === "apply") {
    const outcome = await runApplyJob(job.importId, { workerId, jobId: job.id });
    if (outcome.state === "paused") return outcome.error ?? outcome.reason;
    if (outcome.state === "failed") return outcome.reason;
    return undefined;
  }
  throw new Error(`no handler for job type "${job.type}"`);
}

export async function runClaimedJob(job: Job, workerId: string): Promise<void> {
  const heartbeat = setInterval(() => {
    void heartbeatJob(job.id, workerId).catch((error: unknown) => {
      logError("job.failed", error, { job_id: job.id, import_id: job.importId, task: "heartbeat" });
    });
  }, HEARTBEAT_INTERVAL_MS);
  try {
    const note = await runJobBody(job, workerId);
    await finishJob(job.id, "done", note, workerId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logError("job.failed", error, { job_id: job.id, import_id: job.importId });
    // Fails the job and stops its import, so the import is not left mid-state with no job.
    await failJob(job, workerId, message).catch((failure: unknown) => {
      logError("job.failed", failure, { job_id: job.id });
    });
  } finally {
    clearInterval(heartbeat);
  }
}

/** One poll tick. Returns true when a job was claimed and run. */
export async function pollOnce(workerId: string): Promise<boolean> {
  const job = await claimNextJob(workerId);
  if (job === null) return false;
  await runClaimedJob(job, workerId);
  return true;
}

export async function runJanitor(): Promise<void> {
  try {
    await reclaimStaleJobs();
  } catch (error) {
    logError("janitor.failed", error, { task: "reclaim_stale_jobs" });
  }
  try {
    await sweepOrphanUploads();
  } catch (error) {
    logError("janitor.failed", error, { task: "sweep_orphan_uploads" });
  }
}

export async function runWorker(): Promise<void> {
  await dbReady;
  const workerId = createWorkerId();
  logInfo("worker.started", { worker_id: workerId, pid: process.pid });

  let lastJanitorAt = 0;
  while (!stopping) {
    let worked = false;
    try {
      if (Date.now() - lastJanitorAt >= JANITOR_INTERVAL_MS) {
        lastJanitorAt = Date.now();
        await runJanitor();
      }
      worked = await pollOnce(workerId);
    } catch (error) {
      logError("worker.failed", error, { worker_id: workerId });
    }
    if (!stopping) await sleep(worked ? POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS);
  }
}

async function main(): Promise<void> {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      requestStop();
    });
  }
  try {
    await runWorker();
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// Started as `npm run worker`; importing this module from tests must not start the loop.
const startedDirectly =
  process.argv[1] !== undefined && /worker[\\/]index\.tsx?$/.test(process.argv[1]);
if (startedDirectly) {
  void main();
}
