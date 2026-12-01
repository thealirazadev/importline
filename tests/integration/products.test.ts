import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, removeTestEnv } from "./setup";

const dir = createTestEnv();

let db: typeof import("@/lib/db");
let route: typeof import("@/app/api/products/route");
let main = 0;
let other = 0;

type Listing = {
  data: Array<{ sku: string; name: string; catalog_id: number; price_cents: number }>;
  meta: { page: number; per_page: number; total: number };
};
type Failure = { error: { code: string; details?: Record<string, string> } };

async function get(query: string): Promise<{ status: number; body: Listing & Failure }> {
  const response = await route.GET(new Request(`http://localhost/api/products?${query}`));
  return { status: response.status, body: (await response.json()) as Listing & Failure };
}

beforeAll(async () => {
  db = await import("@/lib/db");
  await db.dbReady;
  main = (await db.prisma.catalog.create({ data: { name: "main" } })).id;
  other = (await db.prisma.catalog.create({ data: { name: "other" } })).id;
  const product = (catalogId: number, sku: string, name: string) => ({
    catalogId,
    sku,
    name,
    priceCents: 100,
    rowHash: "h",
  });
  await db.prisma.product.createMany({
    data: [
      product(main, "B-2", "Wool Scarf"),
      product(main, "A-1", "Linen shirt"),
      product(main, "C-3", "Scarf clip"),
      product(main, "D_4", "100% cotton tee"),
      product(other, "A-1", "Other catalog shirt"),
    ],
  });
  route = await import("@/app/api/products/route");
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("GET /api/products", () => {
  it("pages a catalog ordered by SKU", async () => {
    const first = await get(`catalog_id=${main}&per_page=2`);
    expect(first.status).toBe(200);
    expect(first.body.data.map((p) => p.sku)).toEqual(["A-1", "B-2"]);
    expect(first.body.meta).toEqual({ page: 1, per_page: 2, total: 4 });

    const second = await get(`catalog_id=${main}&per_page=2&page=2`);
    expect(second.body.data.map((p) => p.sku)).toEqual(["C-3", "D_4"]);
  });

  it("matches SKU or name as a case-insensitive substring", async () => {
    const byName = await get(`catalog_id=${main}&q=SCARF`);
    expect(byName.body.data.map((p) => p.sku)).toEqual(["B-2", "C-3"]);

    const bySku = await get(`catalog_id=${main}&q=a-1`);
    expect(bySku.body.data.map((p) => p.name)).toEqual(["Linen shirt"]);
  });

  it("treats LIKE wildcards in q literally", async () => {
    expect((await get(`catalog_id=${main}&q=%25`)).body.data.map((p) => p.sku)).toEqual(["D_4"]);
    expect((await get(`catalog_id=${main}&q=_`)).body.data.map((p) => p.sku)).toEqual(["D_4"]);
    expect((await get(`catalog_id=${main}&q=!`)).body.meta.total).toBe(0);
    expect((await import("@/lib/products/list")).escapeLike("50%_off!")).toBe("50!%!_off!!");
  });

  it("lists every catalog when no catalog is given", async () => {
    const all = await get("q=shirt");
    expect(all.body.data.map((p) => [p.sku, p.catalog_id])).toEqual([
      ["A-1", main],
      ["A-1", other],
    ]);
  });

  it("returns the documented item shape", async () => {
    const { body } = await get(`catalog_id=${other}`);
    expect(Object.keys(body.data[0]).sort()).toEqual(
      [
        "catalog_id",
        "category",
        "id",
        "image_url",
        "last_import_id",
        "name",
        "price_cents",
        "sku",
        "stock",
        "updated_at",
      ].sort(),
    );
  });

  it("rejects bad parameters and unknown catalogs", async () => {
    const bad = await get("page=0&per_page=500&catalog_id=abc");
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.details ?? {}).sort()).toEqual([
      "catalog_id",
      "page",
      "per_page",
    ]);

    const missing = await get("catalog_id=999");
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("not_found");
  });
});
