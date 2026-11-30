import Link from "next/link";
import { prisma } from "@/lib/db";
import { ApiError } from "@/lib/errors";
import { type ProductItem, listProducts, parseProductQuery } from "@/lib/products/list";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function toSearchParams(raw: Record<string, string | string[] | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") params.set(key, value);
    else if (Array.isArray(value) && value[0] !== undefined) params.set(key, value[0]);
  }
  return params;
}

function formatPrice(cents: number): string {
  const whole = Math.floor(cents / 100).toLocaleString("en-US");
  return `${whole}.${String(cents % 100).padStart(2, "0")}`;
}

/** Catalog browse (docs/design.md): catalog select, SKU or name search, paginated table. */
export default async function ProductsPage({ searchParams }: { searchParams: SearchParams }) {
  const params = toSearchParams(await searchParams);
  const catalogs = await prisma.catalog.findMany({ orderBy: { id: "asc" } });
  if (!params.get("catalog_id") && catalogs.length > 0) {
    params.set("catalog_id", String(catalogs[0].id));
  }

  let items: ProductItem[] = [];
  let total = 0;
  let page = 1;
  let perPage = 50;
  let problem = "";
  try {
    const query = parseProductQuery(params);
    ({ items, total } = await listProducts(query));
    page = query.page;
    perPage = query.perPage;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    problem = error.message;
  }

  const q = params.get("q") ?? "";
  const catalogId = params.get("catalog_id") ?? "";
  const pages = Math.max(1, Math.ceil(total / perPage));
  const pageHref = (target: number) => {
    const next = new URLSearchParams(params);
    next.set("page", String(target));
    return `/products?${next}`;
  };

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Products</h1>

      <form method="get" className="flex flex-wrap items-end gap-3">
        <label className="text-[0.8125rem]">
          Catalog{" "}
          <select
            name="catalog_id"
            defaultValue={catalogId}
            className="rounded-card border border-border bg-surface px-2 py-1"
          >
            {catalogs.map((catalog) => (
              <option key={catalog.id} value={catalog.id}>
                {catalog.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[0.8125rem]">
          Search SKU or name{" "}
          <input
            type="search"
            name="q"
            defaultValue={q}
            maxLength={128}
            className="rounded-card border border-border bg-surface px-2 py-1"
          />
        </label>
        <button type="submit" className="rounded-card bg-accent px-3 py-1.5 font-medium text-white">
          Search
        </button>
      </form>

      {problem ? (
        <p role="alert" className="rounded-card border border-border bg-surface p-4">
          {problem}
        </p>
      ) : items.length === 0 ? (
        <p className="rounded-card border border-border bg-surface p-4 text-muted">
          {q ? (
            <>
              No products match &ldquo;{q}&rdquo;.{" "}
              <Link href={`/products?catalog_id=${catalogId}`} className="text-accent">
                Clear search
              </Link>
            </>
          ) : (
            "This catalog has no products yet. Apply an import to add some."
          )}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-border bg-surface">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-border text-[0.8125rem] font-medium text-muted">
                {["SKU", "Name", "Price", "Stock", "Category", "Updated", "Last import"].map(
                  (heading) => (
                    <th key={heading} scope="col" className="px-3 py-2">
                      {heading}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((product) => (
                <tr key={product.id} className="border-b border-border last:border-0">
                  <td className="px-3 py-2 font-mono">{product.sku}</td>
                  <td className="px-3 py-2">{product.name}</td>
                  <td className="px-3 py-2 font-mono">{formatPrice(product.price_cents)}</td>
                  <td className="px-3 py-2">{product.stock.toLocaleString("en-US")}</td>
                  <td className="px-3 py-2">{product.category ?? "-"}</td>
                  <td className="px-3 py-2">{product.updated_at.slice(0, 10)}</td>
                  <td className="px-3 py-2">
                    {product.last_import_id === null ? (
                      "-"
                    ) : (
                      <Link href={`/imports/${product.last_import_id}`} className="text-accent">
                        #{product.last_import_id}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <nav aria-label="Product pages" className="flex items-center gap-3">
          {page > 1 ? <Link href={pageHref(page - 1)}>Previous</Link> : <span>Previous</span>}
          <span>
            Page {page} of {pages} ({total.toLocaleString("en-US")} products)
          </span>
          {page < pages ? <Link href={pageHref(page + 1)}>Next</Link> : <span>Next</span>}
        </nav>
      )}
    </div>
  );
}
