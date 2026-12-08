import { createHash } from "node:crypto";
import { mkdirSync, utimesSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, removeTestEnv } from "./setup";

const dir = createTestEnv();
const tempDir = path.join(dir, "uploads", "tmp");

type Queue = typeof import("@/lib/import/queue");
type Db = typeof import("@/lib/db");

let queue: Queue;
let db: Db;
let importId = 0;
let catalogId = 0;

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  const catalog = await db.prisma.catalog.create({ data: { name: "default" } });
  catalogId = catalog.id;
  const created = await db.prisma.import.create({
    data: {
      catalogId: catalog.id,
      originalFilename: "products.csv",
      storedPath: path.join(dir, "uploads", "1-abc.csv"),
      fileSizeBytes: 10,
      fileSha256: "a".repeat(64),
      delimiter: ",",
      encoding: "utf-8",
      headerJson: JSON.stringify(["sku"]),
      state: "uploaded",
      batchSize: 1000,
    },
  });
  importId = created.id;
  queue = await import("@/lib/import/queue");
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("job queue", () => {
  it("lets exactly one of two workers claim a queued job", async () => {
    const job = await queue.enqueueJob({ type: "validate", importId });
    const [first, second] = await Promise.all([
      queue.claimNextJob("worker-a"),
      queue.claimNextJob("worker-b"),
    ]);
    const winners = [first, second].filter((claimed) => claimed !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.id).toBe(job.id);
    await queue.finishJob(job.id, "done");
  });

  it("heartbeats only for the worker holding the job", async () => {
    const job = await queue.enqueueJob({ type: "apply", importId });
    const claimed = await queue.claimNextJob("worker-a");
    expect(claimed?.id).toBe(job.id);
    expect(await queue.heartbeatJob(job.id, "worker-a")).toBe(true);
    expect(await queue.heartbeatJob(job.id, "worker-b")).toBe(false);
    await queue.finishJob(job.id, "done");
  });

  it("reclaims a running job whose heartbeat went stale", async () => {
    const job = await queue.enqueueJob({ type: "apply", importId });
    await queue.claimNextJob("worker-a");
    await db.prisma.job.update({
      where: { id: job.id },
      data: { heartbeatAt: new Date(Date.now() - queue.STALE_JOB_MS - 1_000) },
    });

    expect(await queue.reclaimStaleJobs()).toBe(1);
    const reclaimed = await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(reclaimed.state).toBe("queued");
    expect(reclaimed.attempts).toBe(1);
    expect(reclaimed.lockedBy).toBeNull();

    const again = await queue.claimNextJob("worker-b");
    expect(again?.id).toBe(job.id);
    await queue.finishJob(job.id, "done");
  });

  async function staleRunningJob(type: "validate" | "apply", state: string, attempts: number) {
    const created = await db.prisma.import.create({
      data: {
        catalogId,
        originalFilename: "loop.csv",
        storedPath: path.join(dir, "uploads", "loop.csv"),
        fileSizeBytes: 10,
        fileSha256: "b".repeat(64),
        delimiter: ",",
        encoding: "utf-8",
        headerJson: JSON.stringify(["sku"]),
        state,
        batchSize: 1000,
      },
    });
    const job = await db.prisma.job.create({
      data: {
        type,
        importId: created.id,
        state: "running",
        attempts,
        lockedBy: "worker-dead",
        runAfter: new Date(),
        heartbeatAt: new Date(Date.now() - queue.STALE_JOB_MS - 1_000),
      },
    });
    return { importId: created.id, jobId: job.id };
  }

  it("still requeues a job below the crash-loop cap", async () => {
    const { jobId } = await staleRunningJob("apply", "applying", queue.MAX_JOB_RECLAIMS - 1);
    expect(await queue.reclaimStaleJobs()).toBe(1);
    const job = await db.prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect([job.state, job.attempts]).toEqual(["queued", queue.MAX_JOB_RECLAIMS]);
    await db.prisma.job.update({ where: { id: jobId }, data: { state: "done" } });
  });

  it("fails a crash-looping apply job and pauses its import with the lock released", async () => {
    const { importId: loopId, jobId } = await staleRunningJob(
      "apply",
      "applying",
      queue.MAX_JOB_RECLAIMS,
    );
    await db.prisma.catalogLock.create({
      data: {
        catalogId,
        importId: loopId,
        workerId: "worker-dead",
        acquiredAt: new Date(),
        heartbeatAt: new Date(),
      },
    });

    expect(await queue.reclaimStaleJobs()).toBe(0);
    const job = await db.prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.state).toBe("failed");
    expect(job.lastError).toMatch(/^job_crash_loop/);
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id: loopId } });
    expect([row.state, row.pauseReason]).toEqual(["paused", "job_crash_loop"]);
    expect(await db.prisma.catalogLock.count({ where: { importId: loopId } })).toBe(0);

    // Nothing is left for a worker to claim.
    expect(await queue.claimNextJob("worker-c")).toBeNull();
  });

  it("fails a crash-looping validation and its import", async () => {
    const { importId: loopId, jobId } = await staleRunningJob(
      "validate",
      "validating",
      queue.MAX_JOB_RECLAIMS,
    );
    expect(await queue.reclaimStaleJobs()).toBe(0);
    expect((await db.prisma.job.findUniqueOrThrow({ where: { id: jobId } })).state).toBe("failed");
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id: loopId } });
    expect([row.state, row.pauseReason]).toEqual(["failed", "job_crash_loop"]);
    expect(row.finishedAt).not.toBeNull();
  });

  /** A claimed job whose import has a stored file that verifies but a mapping that does not parse. */
  async function claimedJobWithUnreadableMapping(type: "validate" | "apply", state: string) {
    mkdirSync(path.join(dir, "uploads"), { recursive: true });
    const content = "sku\nA-1\n";
    const storedPath = path.join(dir, "uploads", `unreadable-${type}.csv`);
    writeFileSync(storedPath, content);
    const created = await db.prisma.import.create({
      data: {
        catalogId,
        originalFilename: "unreadable.csv",
        storedPath,
        fileSizeBytes: content.length,
        fileSha256: createHash("sha256").update(content).digest("hex"),
        delimiter: ",",
        encoding: "utf-8",
        headerJson: JSON.stringify(["sku"]),
        mappingJson: "{not json",
        state,
        batchSize: 1000,
      },
    });
    const job = await queue.enqueueJob({ type, importId: created.id });
    const claimed = await queue.claimNextJob("worker-a");
    expect(claimed?.id).toBe(job.id);
    return { importId: created.id, job: claimed! };
  }

  it("fails a validation whose job body throws instead of leaving it validating", async () => {
    const worker = await import("@/worker/index");
    const { importId: id, job } = await claimedJobWithUnreadableMapping("validate", "validating");

    await worker.runClaimedJob(job, "worker-a");

    const settled = await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } });
    expect(settled.state).toBe("failed");
    expect(settled.lastError).toMatch(/JSON/);
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([row.state, row.pauseReason]).toEqual(["failed", "job_failed"]);
    expect(row.finishedAt).not.toBeNull();
  });

  it("pauses an apply whose job body throws instead of leaving it applying", async () => {
    const worker = await import("@/worker/index");
    const { importId: id, job } = await claimedJobWithUnreadableMapping("apply", "applying");

    await worker.runClaimedJob(job, "worker-a");

    expect((await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } })).state).toBe("failed");
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([row.state, row.pauseReason]).toEqual(["paused", "job_failed"]);
  });

  it("leaves a thrown job alone once another worker holds it", async () => {
    const { importId: id, job } = await claimedJobWithUnreadableMapping("validate", "validating");
    expect(await queue.failJob(job, "worker-b", "boom")).toBe(false);
    expect((await db.prisma.job.findUniqueOrThrow({ where: { id: job.id } })).state).toBe(
      "running",
    );
    expect((await db.prisma.import.findUniqueOrThrow({ where: { id } })).state).toBe("validating");
    await queue.finishJob(job.id, "done");
  });

  it("sweeps orphan temp uploads older than a day and keeps fresh ones", async () => {
    mkdirSync(tempDir, { recursive: true });
    const stale = path.join(tempDir, "stale.part");
    const fresh = path.join(tempDir, "fresh.part");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    const old = new Date(Date.now() - queue.ORPHAN_UPLOAD_MS - 60_000);
    utimesSync(stale, old, old);

    expect(await queue.sweepOrphanUploads()).toBe(1);
    expect(readdirSync(tempDir)).toEqual(["fresh.part"]);
  });
});
