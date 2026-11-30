import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, removeTestEnv } from "./setup";

const dir = createTestEnv();

type Db = typeof import("@/lib/db");
let db: Db;
let templates: typeof import("@/lib/import/templates");
let listRoute: typeof import("@/app/api/templates/route");
let deleteRoute: typeof import("@/app/api/templates/[id]/route");

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  templates = await import("@/lib/import/templates");
  listRoute = await import("@/app/api/templates/route");
  deleteRoute = await import("@/app/api/templates/[id]/route");

  await db.prisma.mappingTemplate.createMany({
    data: [
      {
        name: "never-used",
        headerSignature: "a".repeat(64),
        mappingJson: JSON.stringify({ sku: "SKU", name: "Title", price: "Price" }),
      },
      {
        name: "supplier-x",
        headerSignature: "b".repeat(64),
        mappingJson: JSON.stringify({ sku: "SKU", name: "Title", price: "EUR", stock: "Qty" }),
        lastUsedAt: new Date("2026-07-27T10:05:00Z"),
      },
      {
        name: "corrupt",
        headerSignature: "c".repeat(64),
        mappingJson: "{not json",
        lastUsedAt: new Date("2026-07-20T09:00:00Z"),
      },
      {
        name: "odd-shape",
        headerSignature: "d".repeat(64),
        mappingJson: JSON.stringify({ sku: "SKU", colour: "Colour", price: 3 }),
      },
    ],
  });
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("mapping templates", () => {
  it("lists most recently used first and never-used ones last", async () => {
    const list = await templates.listTemplates();
    expect(list.map((t) => t.name)).toEqual(["supplier-x", "corrupt", "odd-shape", "never-used"]);
    expect(list[0]).toEqual({
      id: expect.any(Number),
      name: "supplier-x",
      header_signature: "b".repeat(64),
      mapping: { SKU: "sku", Title: "name", EUR: "price", Qty: "stock" },
      last_used_at: "2026-07-27T10:05:00.000Z",
    });
  });

  it("does not let one malformed row break the list", async () => {
    const response = await listRoute.GET();
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as {
      data: Array<{ name: string; mapping: Record<string, string> }>;
    };
    expect(data.find((t) => t.name === "corrupt")?.mapping).toEqual({});
    // Unknown fields and non-string headers are dropped rather than shown as mapped.
    expect(data.find((t) => t.name === "odd-shape")?.mapping).toEqual({ SKU: "sku" });
  });

  it("deletes a template and answers not_found for one that is gone", async () => {
    const [first] = await templates.listTemplates();
    const params = { params: Promise.resolve({ id: String(first.id) }) };
    const deleted = await deleteRoute.DELETE(new Request("http://localhost/x"), params);
    expect(await deleted.json()).toEqual({ data: { deleted: true } });
    expect((await templates.listTemplates()).map((t) => t.name)).not.toContain(first.name);

    const again = await deleteRoute.DELETE(new Request("http://localhost/x"), params);
    expect(again.status).toBe(404);
  });
});
