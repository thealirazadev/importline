import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { ApiError } from "../errors";

/** Catalog browse and search shared by GET /api/products and the products page. */

export const PRODUCTS_PER_PAGE_DEFAULT = 50;
export const PRODUCTS_PER_PAGE_MAX = 200;
const QUERY_MAX = 128;

export type ProductQuery = {
  catalogId: number | null;
  q: string | null;
  page: number;
  perPage: number;
};

export type ProductItem = {
  id: number;
  catalog_id: number;
  sku: string;
  name: string;
  price_cents: number;
  stock: number;
  category: string | null;
  image_url: string | null;
  last_import_id: number | null;
  updated_at: string;
};

/** Parses query-string values into a ProductQuery, or throws a 400 listing every problem. */
export function parseProductQuery(params: URLSearchParams): ProductQuery {
  const details: Record<string, string> = {};

  const readInt = (name: string, fallback: number): number => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isInteger(value) ? value : Number.NaN;
  };

  const page = readInt("page", 1);
  if (!(page >= 1)) details.page = "page must be a positive integer.";
  const perPage = readInt("per_page", PRODUCTS_PER_PAGE_DEFAULT);
  if (!(perPage >= 1 && perPage <= PRODUCTS_PER_PAGE_MAX)) {
    details.per_page = `per_page must be between 1 and ${PRODUCTS_PER_PAGE_MAX}.`;
  }

  let catalogId: number | null = null;
  const rawCatalog = params.get("catalog_id");
  if (rawCatalog !== null && rawCatalog.trim() !== "") {
    catalogId = readInt("catalog_id", 0);
    if (!(catalogId >= 1)) details.catalog_id = "catalog_id must be a positive integer.";
  }

  const rawQ = params.get("q");
  const q = rawQ === null ? null : rawQ.normalize("NFC").trim() || null;
  if (q !== null && (q.length > QUERY_MAX || q.includes("\0"))) {
    details.q = `q must be at most ${QUERY_MAX} characters.`;
  }

  if (Object.keys(details).length > 0) {
    throw new ApiError("validation_failed", "Invalid query parameters.", details);
  }
  return { catalogId, q, page, perPage };
}

/** `%` and `_` in a search are literal characters, not LIKE wildcards. */
export function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, (char) => `!${char}`);
}

/**
 * Product ids matching `q` as a literal substring of SKU or name, one page of them in SKU order.
 * Prisma's `contains` compiles to LIKE without an ESCAPE clause on SQLite, so a search for "%"
 * or "_" would match every product; this query escapes them. SQLite's LIKE ignores case for
 * ASCII letters. Values are bound parameters, never interpolated.
 */
async function searchProductIds(
  query: ProductQuery & { q: string },
): Promise<{ ids: number[]; total: number }> {
  const pattern = `%${escapeLike(query.q)}%`;
  const where = Prisma.sql`WHERE ${
    query.catalogId === null ? Prisma.sql`1 = 1` : Prisma.sql`catalog_id = ${query.catalogId}`
  } AND (sku LIKE ${pattern} ESCAPE '!' OR name LIKE ${pattern} ESCAPE '!')`;

  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<Array<{ id: number }>>(
      Prisma.sql`SELECT id FROM products ${where} ORDER BY sku ASC, id ASC
        LIMIT ${query.perPage} OFFSET ${(query.page - 1) * query.perPage}`,
    ),
    prisma.$queryRaw<Array<{ total: bigint | number }>>(
      Prisma.sql`SELECT COUNT(*) AS total FROM products ${where}`,
    ),
  ]);
  return { ids: rows.map((row) => Number(row.id)), total: Number(counted[0]?.total ?? 0) };
}

/** One page of products ordered by SKU, optionally filtered by catalog and a search. */
export async function listProducts(
  query: ProductQuery,
): Promise<{ items: ProductItem[]; total: number }> {
  if (query.catalogId !== null) {
    const catalog = await prisma.catalog.findUnique({
      where: { id: query.catalogId },
      select: { id: true },
    });
    if (catalog === null) throw new ApiError("not_found", "That catalog does not exist.");
  }

  let rows: Prisma.ProductGetPayload<object>[];
  let total: number;
  if (query.q !== null) {
    const found = await searchProductIds({ ...query, q: query.q });
    const byId = new Map(
      (await prisma.product.findMany({ where: { id: { in: found.ids } } })).map((row) => [
        row.id,
        row,
      ]),
    );
    rows = found.ids.flatMap((id) => byId.get(id) ?? []);
    total = found.total;
  } else {
    const where: Prisma.ProductWhereInput =
      query.catalogId === null ? {} : { catalogId: query.catalogId };
    [rows, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: [{ sku: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
      }),
      prisma.product.count({ where }),
    ]);
  }

  return {
    total,
    items: rows.map((row) => ({
      id: row.id,
      catalog_id: row.catalogId,
      sku: row.sku,
      name: row.name,
      price_cents: row.priceCents,
      stock: row.stock,
      category: row.category,
      image_url: row.imageUrl,
      last_import_id: row.lastImportId,
      updated_at: row.updatedAt.toISOString(),
    })),
  };
}
