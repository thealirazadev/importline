import { unlinkSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, multipartBody, removeTestEnv } from "./setup";

const dir = createTestEnv();

let db: typeof import("@/lib/db");
let uploadRoute: typeof import("@/app/api/imports/route");
let mappingRoute: typeof import("@/app/api/imports/[id]/mapping/route");
let job: typeof import("@/lib/validate/job");

const MAPPING = { SKU: "sku", Name: "name", Price: "price" };
const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });

async function upload(content: Buffer): Promise<number> {
  const { body, contentType } = multipartBody([
    { name: "catalog_id", value: "1" },
    { name: "file", filename: "products.csv", content },
  ]);
  const response = await uploadRoute.POST(
    new Request("http://localhost/api/imports", {
      method: "POST",
      headers: { "content-type": contentType },
      body: new Uint8Array(body),
    }),
  );
  return ((await response.json()) as { data: { id: number } }).data.id;
}

async function map(id: number, extra: Record<string, unknown> = {}): Promise<void> {
  const response = await mappingRoute.PUT(
    new Request(`http://localhost/api/imports/${id}/mapping`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapping: MAPPING, ...extra }),
    }),
    params(id),
  );
  expect(response.status).toBe(200);
}

function csv(rows: number, trailer = "\n"): Buffer {
  const lines = ["SKU;Name;Price"];
  for (let i = 1; i <= rows; i += 1) lines.push(`S-${i};Item ${i};1,00`);
  return Buffer.from(lines.join("\n") + trailer, "utf8");
}

const load = (id: number) => db.prisma.import.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  await db.prisma.catalog.create({ data: { name: "default" } });
  uploadRoute = await import("@/app/api/imports/route");
  mappingRoute = await import("@/app/api/imports/[id]/mapping/route");
  job = await import("@/lib/validate/job");
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("validation job", () => {
  it("publishes processed_rows and finishes with it equal to total_rows", async () => {
    const id = await upload(csv(1200));
    await map(id);
    await job.runValidationJob(id);
    const row = await load(id);
    expect([row.state, row.totalRows, row.processedRows]).toEqual(["validated", 1200, 1200]);
    expect(row.wouldCreate).toBe(1200);
  });

  it("does not count trailing blank lines toward the row cap", async () => {
    const atCap = await upload(csv(3, "\n\n\n\n"));
    await map(atCap);
    await job.runValidationJob(atCap, { rowLimit: 3 });
    expect((await load(atCap)).state).toBe("validated");

    const overCap = await upload(csv(4));
    await map(overCap);
    await job.runValidationJob(overCap, { rowLimit: 3 });
    const row = await load(overCap);
    expect([row.state, row.pauseReason]).toEqual(["failed", "row_limit_exceeded"]);
  });

  it("reports invalid bytes as an encoding_replacement warning on a row that still applies", async () => {
    const bytes = Buffer.concat([
      Buffer.from("SKU;Name;Price\nE-1;Plain;1,00\nE-2;Caf", "utf8"),
      Buffer.from([0xff]), // not valid UTF-8
      Buffer.from(";2,00\nE-3;Last;3,00\n", "utf8"),
    ]);
    const id = await upload(bytes);
    await map(id, { encoding: "utf-8" }); // the operator overrides the detected windows-1252
    await job.runValidationJob(id);

    const row = await load(id);
    expect([row.state, row.errorRows, row.warningRows, row.wouldCreate]).toEqual([
      "validated",
      0,
      1,
      3,
    ]);
    const warnings = await db.prisma.importRowError.findMany({ where: { importId: id } });
    expect(warnings.map((w) => [w.rowNumber, w.columnName, w.code, w.severity])).toEqual([
      [3, "Name", "encoding_replacement", "warning"],
    ]);
  });

  it("fails with file_missing when the stored upload is gone", async () => {
    const id = await upload(csv(2));
    await map(id);
    unlinkSync((await load(id)).storedPath);
    await job.runValidationJob(id);
    const row = await load(id);
    expect([row.state, row.pauseReason]).toEqual(["failed", "file_missing"]);
  });

  it("never overwrites a state set while the job was queued", async () => {
    const id = await upload(csv(2));
    await map(id);
    await db.prisma.import.update({ where: { id }, data: { state: "cancelled" } });
    await job.runValidationJob(id);
    const row = await load(id);
    expect([row.state, row.totalRows]).toEqual(["cancelled", null]);
  });

  it("stops without writing once another worker holds its job", async () => {
    const id = await upload(csv(1200));
    await map(id);
    const queued = await db.prisma.job.findFirstOrThrow({
      where: { importId: id, type: "validate" },
    });
    await db.prisma.job.update({
      where: { id: queued.id },
      data: { state: "running", lockedBy: "worker-b", heartbeatAt: new Date() },
    });
    await job.runValidationJob(id, { jobId: queued.id, workerId: "worker-a" });
    const row = await load(id);
    expect([row.state, row.processedRows, row.totalRows]).toEqual(["validating", 0, null]);
  });

  it("cancels at a chunk boundary when a cancel was requested", async () => {
    const id = await upload(csv(1200));
    await map(id);
    await db.prisma.import.update({ where: { id }, data: { cancelRequested: true } });
    await job.runValidationJob(id);
    const row = await load(id);
    expect(row.state).toBe("cancelled");
    expect(row.finishedAt).not.toBeNull();
    expect(row.processedRows).toBe(500);
  });
});
