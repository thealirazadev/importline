import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, multipartBody, removeTestEnv } from "./setup";

const dir = createTestEnv();

let db: typeof import("@/lib/db");
let uploadRoute: typeof import("@/app/api/imports/route");
let mappingRoute: typeof import("@/app/api/imports/[id]/mapping/route");
let applyRoute: typeof import("@/app/api/imports/[id]/apply/route");
let resumeRoute: typeof import("@/app/api/imports/[id]/resume/route");
let cancelRoute: typeof import("@/app/api/imports/[id]/cancel/route");
let changesRoute: typeof import("@/app/api/imports/[id]/changes/route");
let worker: typeof import("@/worker/index");
let apply: typeof import("@/lib/import/apply");

const HEADER = "SKU;Name;Price;Stock;Group";
const MAPPING = { SKU: "sku", Name: "name", Price: "price", Stock: "stock", Group: "category" };

const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const post = (url: string) => new Request(url, { method: "POST" });

let catalogCounter = 0;
async function newCatalog(): Promise<number> {
  catalogCounter += 1;
  const catalog = await db.prisma.catalog.create({ data: { name: `c${catalogCounter}` } });
  return catalog.id;
}

/** Upload, map and validate through the real routes and worker; returns a validated import. */
async function validatedImport(
  catalogId: number,
  lines: string[],
  batchSize = 2,
  mapping: Record<string, string | null> = MAPPING,
): Promise<number> {
  const { body, contentType } = multipartBody([
    { name: "catalog_id", value: String(catalogId) },
    {
      name: "file",
      filename: "products.csv",
      content: Buffer.from([HEADER, ...lines].join("\n") + "\n"),
    },
  ]);
  const uploaded = await uploadRoute.POST(
    new Request("http://localhost/api/imports", {
      method: "POST",
      headers: { "content-type": contentType },
      body: new Uint8Array(body),
    }),
  );
  const { id } = ((await uploaded.json()) as { data: { id: number } }).data;
  await mappingRoute.PUT(
    new Request(`http://localhost/api/imports/${id}/mapping`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapping }),
    }),
    params(id),
  );
  expect(await worker.pollOnce("validator")).toBe(true);
  await db.prisma.import.update({ where: { id }, data: { batchSize } });
  const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
  expect(row.state).toBe("validated");
  return id;
}

async function postApply(id: number): Promise<Response> {
  return applyRoute.POST(post(`http://localhost/api/imports/${id}/apply`), params(id));
}

async function ledger(id: number) {
  return db.prisma.importBatch.findMany({
    where: { importId: id },
    orderBy: { batchNumber: "asc" },
    select: {
      batchNumber: true,
      firstRow: true,
      lastRow: true,
      createdCount: true,
      updatedCount: true,
      skippedCount: true,
    },
  });
}

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  uploadRoute = await import("@/app/api/imports/route");
  mappingRoute = await import("@/app/api/imports/[id]/mapping/route");
  applyRoute = await import("@/app/api/imports/[id]/apply/route");
  resumeRoute = await import("@/app/api/imports/[id]/resume/route");
  cancelRoute = await import("@/app/api/imports/[id]/cancel/route");
  changesRoute = await import("@/app/api/imports/[id]/changes/route");
  worker = await import("@/worker/index");
  apply = await import("@/lib/import/apply");
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

const FIRST = [
  "A-1;Linen shirt;19,99;12;shirts",
  "A-2;Wool scarf;5,00;3;scarves",
  "A-3;Cap;abc;5;hats", // invalid price: reported by validation, never applied
  "A-4;Belt;12,50;7;belts",
  "",
  "A-5;Socks;3,00;40;socks",
  "A-6;Gloves;8,00;9;gloves",
];

describe("apply", () => {
  it("applies valid rows in ledgered batches and records an audit", async () => {
    const catalogId = await newCatalog();
    const id = await validatedImport(catalogId, FIRST);

    const response = await postApply(id);
    expect(response.status).toBe(202);
    expect(((await response.json()) as { data: { state: string } }).data.state).toBe("applying");
    expect((await postApply(id)).status).toBe(409); // a double click enqueues nothing

    expect(await worker.pollOnce("applier")).toBe(true);

    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect(row.state).toBe("completed");
    expect([row.createdCount, row.updatedCount, row.skippedCount]).toEqual([5, 0, 0]);
    expect([row.processedRows, row.lastCommittedBatch]).toEqual([5, 3]);
    expect(row.finishedAt).not.toBeNull();

    // Record numbers count the header as 1; the invalid row 4 and blank row 6 are skipped.
    expect(await ledger(id)).toEqual([
      {
        batchNumber: 1,
        firstRow: 2,
        lastRow: 3,
        createdCount: 2,
        updatedCount: 0,
        skippedCount: 0,
      },
      {
        batchNumber: 2,
        firstRow: 5,
        lastRow: 7,
        createdCount: 2,
        updatedCount: 0,
        skippedCount: 0,
      },
      {
        batchNumber: 3,
        firstRow: 8,
        lastRow: 8,
        createdCount: 1,
        updatedCount: 0,
        skippedCount: 0,
      },
    ]);

    const products = await db.prisma.product.findMany({
      where: { catalogId },
      orderBy: { sku: "asc" },
    });
    expect(products.map((p) => [p.sku, p.priceCents, p.stock, p.lastImportId])).toEqual([
      ["A-1", 1999, 12, id],
      ["A-2", 500, 3, id],
      ["A-4", 1250, 7, id],
      ["A-5", 300, 40, id],
      ["A-6", 800, 9, id],
    ]);

    const changes = await changesRoute.GET(
      new Request(`http://localhost/api/imports/${id}/changes?per_page=2`),
      params(id),
    );
    const body = (await changes.json()) as {
      data: Array<{ sku: string; action: string; batch_number: number; fields: object }>;
      meta: { total: number };
    };
    expect(body.meta.total).toBe(5);
    expect(body.data[0]).toEqual({
      sku: "A-1",
      action: "create",
      batch_number: 1,
      fields: { name: "Linen shirt", price_cents: 1999, stock: 12, category: "shirts" },
    });

    const job = await db.prisma.job.findFirstOrThrow({ where: { importId: id, type: "apply" } });
    expect(job.state).toBe("done");
    expect(await db.prisma.catalogLock.count({ where: { catalogId } })).toBe(0);
  });

  it("skips every row when the identical file is applied again", async () => {
    const catalogId = await newCatalog();
    const first = await validatedImport(catalogId, FIRST);
    await postApply(first);
    await worker.pollOnce("applier");

    const second = await validatedImport(catalogId, FIRST);
    const validated = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    expect(validated.wouldSkip).toBe(5);
    await postApply(second);
    await worker.pollOnce("applier");

    const row = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    expect([row.state, row.createdCount, row.updatedCount, row.skippedCount]).toEqual([
      "completed",
      0,
      0,
      5,
    ]);
    expect(await db.prisma.importChange.count({ where: { importId: second } })).toBe(0);
    const untouched = await db.prisma.product.findMany({ where: { catalogId } });
    expect(untouched.every((p) => p.lastImportId === first)).toBe(true);
  });

  it("updates only changed products, keeps stock when the cell is empty, and audits old and new", async () => {
    const catalogId = await newCatalog();
    const first = await validatedImport(catalogId, FIRST);
    await postApply(first);
    await worker.pollOnce("applier");

    const second = await validatedImport(catalogId, [
      "A-1;Linen shirt;21,00;12;shirts", // price change
      "A-2;Wool scarf;5,00;;scarves", // empty stock: stored stock is kept
      "A-9;Hat;9,00;1;hats", // new
    ]);
    await postApply(second);
    await worker.pollOnce("applier");

    const row = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    // A-2's hash moved but no written field did, so it counts as a skip with no audit entry.
    expect([row.createdCount, row.updatedCount, row.skippedCount]).toEqual([1, 1, 1]);

    const a2 = await db.prisma.product.findUniqueOrThrow({
      where: { catalogId_sku: { catalogId, sku: "A-2" } },
    });
    expect(a2.stock).toBe(3);

    const audit = await db.prisma.importChange.findMany({
      where: { importId: second, action: "update" },
      orderBy: { id: "asc" },
    });
    expect(audit.map((c) => [c.sku, JSON.parse(c.fieldsJson)])).toEqual([
      ["A-1", { price_cents: [1999, 2100] }],
    ]);
  });

  it("counts in the dry run what apply then does when only the stock cell was emptied", async () => {
    const catalogId = await newCatalog();
    const first = await validatedImport(catalogId, FIRST);
    await postApply(first);
    await worker.pollOnce("applier");

    const second = await validatedImport(catalogId, [
      "A-1;Linen shirt;21,00;12;shirts", // price change: update
      "A-2;Wool scarf;5,00;;scarves", // empty stock keeps the stored stock: skip
      "A-9;Hat;9,00;1;hats", // new: create
    ]);
    const validated = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    expect([validated.wouldCreate, validated.wouldUpdate, validated.wouldSkip]).toEqual([1, 1, 1]);

    await postApply(second);
    await worker.pollOnce("applier");
    const applied = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    expect([applied.createdCount, applied.updatedCount, applied.skippedCount]).toEqual([1, 1, 1]);
  });

  it("still counts an update in the dry run when a field other than stock changed", async () => {
    const catalogId = await newCatalog();
    const first = await validatedImport(catalogId, ["S-1;Shirt;10,00;4;shirts"]);
    await postApply(first);
    await worker.pollOnce("applier");

    const second = await validatedImport(catalogId, ["S-1;Shirt;10,00;;tops"]);
    const validated = await db.prisma.import.findUniqueOrThrow({ where: { id: second } });
    expect([validated.wouldCreate, validated.wouldUpdate, validated.wouldSkip]).toEqual([0, 1, 0]);
  });

  it("writes a stock of 0 after an import that left the stock cell empty", async () => {
    const catalogId = await newCatalog();
    for (const stock of ["7", "", "0"]) {
      const id = await validatedImport(catalogId, [`S-1;Shirt;10,00;${stock};shirts`]);
      await postApply(id);
      await worker.pollOnce("applier");
    }
    const product = await db.prisma.product.findUniqueOrThrow({
      where: { catalogId_sku: { catalogId, sku: "S-1" } },
    });
    expect(product.stock).toBe(0);
  });

  it("clears a category after an import that did not map the category column", async () => {
    const catalogId = await newCatalog();
    const withoutCategory = { ...MAPPING, Group: null };
    const runs: Array<[string, Record<string, string | null>]> = [
      ["S-1;Shirt;10,00;5;shirts", MAPPING],
      ["S-1;Shirt;10,00;5;shirts", withoutCategory],
      ["S-1;Shirt;10,00;5;", MAPPING],
    ];
    let last = 0;
    for (const [line, mapping] of runs) {
      last = await validatedImport(catalogId, [line], 2, mapping);
      await postApply(last);
      await worker.pollOnce("applier");
    }
    const validated = await db.prisma.import.findUniqueOrThrow({ where: { id: last } });
    expect(validated.updatedCount).toBe(1);
    const product = await db.prisma.product.findUniqueOrThrow({
      where: { catalogId_sku: { catalogId, sku: "S-1" } },
    });
    expect(product.category).toBeNull();
  });

  it("pauses after exhausting retries and resumes from the ledger exactly once", async () => {
    const catalogId = await newCatalog();
    const id = await validatedImport(catalogId, [
      "B-1;One;1,00;1;x",
      "B-2;Two;2,00;1;x",
      "B-3;Boom;3,00;1;x", // batch 2 fails while the trigger exists
      "B-4;Four;4,00;1;x",
      "B-5;Five;5,00;1;x",
    ]);
    await db.prisma.$executeRawUnsafe(
      "CREATE TRIGGER fail_boom BEFORE INSERT ON products WHEN NEW.sku = 'B-3' " +
        "BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
    );
    await postApply(id);
    const job = await db.prisma.job.findFirstOrThrow({ where: { importId: id, type: "apply" } });

    const delays: number[] = [];
    const outcome = await apply.runApplyJob(id, {
      workerId: "applier",
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(outcome).toMatchObject({ state: "paused", reason: "batch_failed" });
    expect(delays).toEqual([5_000, 10_000]); // three attempts with exponential backoff

    const paused = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([paused.state, paused.pauseReason, paused.failingBatch]).toEqual([
      "paused",
      "batch_failed",
      2,
    ]);
    expect((await ledger(id)).map((b) => b.batchNumber)).toEqual([1]);
    expect(await db.prisma.product.count({ where: { catalogId } })).toBe(2);
    expect(await db.prisma.catalogLock.count({ where: { catalogId } })).toBe(0);

    // The job that ran is settled so resume may enqueue a fresh one.
    await db.prisma.job.update({ where: { id: job.id }, data: { state: "done" } });
    await db.prisma.$executeRawUnsafe("DROP TRIGGER fail_boom");

    const resumed = await resumeRoute.POST(
      post(`http://localhost/api/imports/${id}/resume`),
      params(id),
    );
    expect(resumed.status).toBe(202);
    expect(await worker.pollOnce("applier")).toBe(true);

    const done = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([done.state, done.createdCount, done.pauseReason, done.failingBatch]).toEqual([
      "completed",
      5,
      null,
      null,
    ]);
    expect((await ledger(id)).map((b) => [b.batchNumber, b.firstRow, b.lastRow])).toEqual([
      [1, 2, 3],
      [2, 4, 5],
      [3, 6, 6],
    ]);
    expect(await db.prisma.importChange.count({ where: { importId: id } })).toBe(5);
  });

  it("never applies a committed batch twice", async () => {
    const catalogId = await newCatalog();
    const id = await validatedImport(catalogId, ["C-1;One;1,00;1;x"]);
    const rows = [
      {
        rowNumber: 2,
        value: {
          sku: "C-1",
          name: "One",
          price_cents: 100,
          stock: 1,
          category: "x",
          description: null,
          image_url: null,
        },
        hash: "h1",
        stockProvided: true,
      },
    ];
    const mapping = { sku: "SKU", name: "Name", price: "Price", stock: "Stock" };
    await apply.applyBatch({ importId: id, catalogId, batchNumber: 1, rows, mapping });
    await expect(
      apply.applyBatch({
        importId: id,
        catalogId,
        batchNumber: 1,
        rows: [{ ...rows[0], value: { ...rows[0].value, price_cents: 999 }, hash: "h2" }],
        mapping,
      }),
    ).rejects.toThrow(/already in the ledger/);

    const product = await db.prisma.product.findUniqueOrThrow({
      where: { catalogId_sku: { catalogId, sku: "C-1" } },
    });
    expect(product.priceCents).toBe(100);
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect(row.createdCount).toBe(1);
  });

  it("refuses to apply while another import holds the catalog lock", async () => {
    const catalogId = await newCatalog();
    const holder = await validatedImport(catalogId, ["D-1;One;1,00;1;x"]);
    const id = await validatedImport(catalogId, ["D-2;Two;2,00;1;x"]);
    await db.prisma.catalogLock.create({
      data: {
        catalogId,
        importId: holder,
        workerId: "other",
        acquiredAt: new Date(),
        heartbeatAt: new Date(),
      },
    });

    const refused = await postApply(id);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
      "catalog_locked",
    );

    // The worker re-checks: an import that got past the pre-check pauses instead of waiting.
    await db.prisma.import.update({ where: { id }, data: { state: "applying" } });
    const outcome = await apply.runApplyJob(id, { workerId: "applier" });
    expect(outcome).toEqual({ state: "paused", reason: "catalog_locked" });

    // A stale lock whose holder has no running job is taken over.
    await db.prisma.catalogLock.update({
      where: { catalogId },
      data: { heartbeatAt: new Date(Date.now() - 10 * 60_000) },
    });
    await db.prisma.import.update({ where: { id }, data: { state: "applying" } });
    expect(await apply.runApplyJob(id, { workerId: "applier" })).toEqual({ state: "completed" });
    expect(await db.prisma.catalogLock.count({ where: { catalogId } })).toBe(0);
  });

  it("cancels between batches and can resume a cancelled apply", async () => {
    const catalogId = await newCatalog();
    const before = await validatedImport(catalogId, ["E-0;Zero;1,00;1;x"]);
    const cancelled = await cancelRoute.POST(
      post(`http://localhost/api/imports/${before}/cancel`),
      params(before),
    );
    expect(cancelled.status).toBe(200);
    const pre = await db.prisma.import.findUniqueOrThrow({ where: { id: before } });
    expect(pre.state).toBe("cancelled");
    // Cancelled before applying is terminal.
    const noResume = await resumeRoute.POST(
      post(`http://localhost/api/imports/${before}/resume`),
      params(before),
    );
    expect(noResume.status).toBe(409);

    const id = await validatedImport(catalogId, ["E-1;One;1,00;1;x", "E-2;Two;2,00;1;x"]);
    await postApply(id);
    const requested = await cancelRoute.POST(
      post(`http://localhost/api/imports/${id}/cancel`),
      params(id),
    );
    expect(requested.status).toBe(202);
    expect(await worker.pollOnce("applier")).toBe(true);
    const stopped = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([stopped.state, stopped.createdCount]).toEqual(["cancelled", 0]);
    expect(await db.prisma.catalogLock.count({ where: { catalogId } })).toBe(0);

    const resumed = await resumeRoute.POST(
      post(`http://localhost/api/imports/${id}/resume`),
      params(id),
    );
    expect(resumed.status).toBe(202);
    expect(await worker.pollOnce("applier")).toBe(true);
    const done = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([done.state, done.createdCount, done.cancelRequested]).toEqual(["completed", 2, false]);

    const late = await cancelRoute.POST(
      post(`http://localhost/api/imports/${id}/cancel`),
      params(id),
    );
    expect(late.status).toBe(409);
  });

  it("fails the import when the stored file no longer matches its hash", async () => {
    const catalogId = await newCatalog();
    const id = await validatedImport(catalogId, ["F-1;One;1,00;1;x"]);
    await postApply(id);
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    const { appendFileSync } = await import("node:fs");
    appendFileSync(row.storedPath, "F-2;Smuggled;1,00;1;x\n");

    expect(await apply.runApplyJob(id, { workerId: "applier" })).toEqual({
      state: "failed",
      reason: "file_missing",
    });
    const failed = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([failed.state, failed.pauseReason]).toEqual(["failed", "file_missing"]);
    expect(await db.prisma.product.count({ where: { catalogId } })).toBe(0);
  });
});

describe("retryDelayMs", () => {
  it("doubles from 5 s and caps at 60 s", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => apply.retryDelayMs(n))).toEqual([
      5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
  });
});
