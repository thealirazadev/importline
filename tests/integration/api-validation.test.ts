import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, removeTestEnv } from "./setup";

const dir = createTestEnv();

type Db = typeof import("@/lib/db");
let db: Db;
let mappingRoute: typeof import("@/app/api/imports/[id]/mapping/route");
let errorsRoute: typeof import("@/app/api/imports/[id]/errors/route");
let catalogsRoute: typeof import("@/app/api/catalogs/route");
let importsRoute: typeof import("@/app/api/imports/route");

const params = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const MAPPING = { SKU: "sku", Name: "name", Price: "price" };

type ErrorBody = { error: { code: string; details?: Record<string, unknown> } };

async function createImport(state = "uploaded"): Promise<number> {
  const created = await db.prisma.import.create({
    data: {
      catalogId: 1,
      originalFilename: "products.csv",
      storedPath: "/nonexistent/products.csv",
      fileSizeBytes: 10,
      fileSha256: "a".repeat(64),
      delimiter: ",",
      encoding: "utf-8",
      headerJson: JSON.stringify(["SKU", "Name", "Price"]),
      state,
      batchSize: 1000,
    },
  });
  return created.id;
}

function putMapping(id: number, body: string) {
  return mappingRoute.PUT(
    new Request(`http://localhost/api/imports/${id}/mapping`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
    }),
    params(id),
  );
}

function getErrors(id: number, query = "") {
  return errorsRoute.GET(
    new Request(`http://localhost/api/imports/${id}/errors${query}`),
    params(id),
  );
}

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  await db.prisma.catalog.create({ data: { name: "default" } });
  mappingRoute = await import("@/app/api/imports/[id]/mapping/route");
  errorsRoute = await import("@/app/api/imports/[id]/errors/route");
  catalogsRoute = await import("@/app/api/catalogs/route");
  importsRoute = await import("@/app/api/imports/route");
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("PUT /api/imports/{id}/mapping request body", () => {
  it("rejects unknown fields and leaves the import untouched", async () => {
    const id = await createImport();
    const response = await putMapping(
      id,
      JSON.stringify({ mapping: MAPPING, delimeter: ";", apply: true }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as ErrorBody;
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details).toEqual({ unknown_fields: ["delimeter", "apply"] });

    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect(row.state).toBe("uploaded");
    expect(await db.prisma.job.count({ where: { importId: id } })).toBe(0);
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["a string", '"mapping"'],
    ["invalid JSON", "{"],
  ])("answers 400, not 500, for %s", async (_label, raw) => {
    const id = await createImport();
    const response = await putMapping(id, raw);
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.code).toBe("validation_failed");
  });

  it("rejects wrongly typed overrides field by field instead of failing with 500", async () => {
    const id = await createImport();
    const response = await putMapping(
      id,
      JSON.stringify({ mapping: MAPPING, delimiter: 59, encoding: ["utf-8"], save_template: 7 }),
    );
    expect(response.status).toBe(400);
    const details = ((await response.json()) as ErrorBody).error.details ?? {};
    expect(Object.keys(details).sort()).toEqual(["delimiter", "encoding", "save_template"]);
  });

  it("still accepts the documented body, with null meaning not set", async () => {
    const id = await createImport();
    const response = await putMapping(
      id,
      JSON.stringify({ mapping: MAPPING, delimiter: ";", encoding: null, save_template: " x " }),
    );
    expect(response.status).toBe(200);
    const row = await db.prisma.import.findUniqueOrThrow({ where: { id } });
    expect([row.state, row.delimiter, row.encoding]).toEqual(["validating", ";", "utf-8"]);
    expect(await db.prisma.mappingTemplate.count({ where: { name: "x" } })).toBe(1);
  });
});

describe("POST /api/catalogs request body", () => {
  it("keeps rejecting unknown fields through the shared reader", async () => {
    const response = await catalogsRoute.POST(
      new Request("http://localhost/api/catalogs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "wholesale", currency: "EUR" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.details).toEqual({
      unknown_fields: ["currency"],
    });
  });
});

describe("POST /api/catalogs name clash", () => {
  it("answers 400, not 500, to the second of two simultaneous creates of one name", async () => {
    const create = () =>
      catalogsRoute.POST(
        new Request("http://localhost/api/catalogs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "outlet" }),
        }),
      );
    const statuses = (await Promise.all([create(), create()])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
  });
});

describe("GET /api/imports/{id}/errors pagination", () => {
  let id = 0;

  beforeAll(async () => {
    id = await createImport("validated");
    // Two problems on most rows, so ordering by row number alone would not be stable.
    await db.prisma.importRowError.createMany({
      data: Array.from({ length: 250 }, (_, i) => ({
        importId: id,
        phase: "validate",
        rowNumber: 2 + Math.floor(i / 2),
        columnName: i % 2 === 0 ? "Price" : "Link",
        code: i % 2 === 0 ? "price_invalid" : "duplicate_sku",
        severity: i % 2 === 0 ? "error" : "warning",
        message: `problem ${i}`,
      })),
    });
  });

  it("honours per_page up to the documented 200", async () => {
    const response = await getErrors(id, "?per_page=200");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[]; meta: Record<string, number> };
    expect(body.data).toHaveLength(200);
    expect(body.meta).toEqual({ page: 1, per_page: 200, total: 250 });
  });

  it.each(["?per_page=201", "?per_page=0", "?per_page=abc", "?page=0", "?page=1.5"])(
    "rejects %s with validation_failed like the other list endpoints",
    async (query) => {
      const response = await getErrors(id, query);
      expect(response.status).toBe(400);
      expect(((await response.json()) as ErrorBody).error.code).toBe("validation_failed");
    },
  );

  it("rejects an unknown severity filter", async () => {
    const response = await getErrors(id, "?severity=fatal");
    expect(response.status).toBe(400);
    expect(((await response.json()) as ErrorBody).error.details).toHaveProperty("severity");
  });

  it("pages through every entry exactly once when rows share a row number", async () => {
    const seen: string[] = [];
    for (let page = 1; page <= 9; page += 1) {
      const response = await getErrors(id, `?per_page=30&page=${page}`);
      const body = (await response.json()) as { data: Array<{ message: string }> };
      seen.push(...body.data.map((entry) => entry.message));
    }
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
  });

  it("uses the same rules on GET /api/imports", async () => {
    const ok = await importsRoute.GET(new Request("http://localhost/api/imports?per_page=200"));
    expect(ok.status).toBe(200);
    const bad = await importsRoute.GET(new Request("http://localhost/api/imports?per_page=201"));
    expect(bad.status).toBe(400);
  });
});
