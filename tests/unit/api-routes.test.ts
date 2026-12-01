import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * docs/api-contracts.md ends with a route summary and says "Anything not listed does not exist".
 * This keeps the app/api tree honest against that table: every exported handler must be listed.
 */

const root = process.cwd();
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function documentedRoutes(): Set<string> {
  const contract = readFileSync(path.join(root, "docs", "api-contracts.md"), "utf8");
  const summary = contract.slice(contract.indexOf("## Route summary"));
  const routes = new Set<string>();
  for (const match of summary.matchAll(/^\| (GET|POST|PUT|PATCH|DELETE) \| `([^`]+)` \|/gm)) {
    routes.add(`${match[1]} ${match[2]}`);
  }
  return routes;
}

function implementedRoutes(): string[] {
  const apiDir = path.join(root, "app", "api");
  const routes: string[] = [];
  const entries = readdirSync(apiDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || entry.name !== "route.ts") continue;
    const file = path.join(entry.parentPath, entry.name);
    const segments = path.relative(apiDir, entry.parentPath).split(path.sep).filter(Boolean);
    const urlPath = ["/api", ...segments.map((s) => s.replace(/^\[(.+)\]$/, "{$1}"))].join("/");
    const source = readFileSync(file, "utf8");
    for (const method of METHODS) {
      if (new RegExp(`export\\s+(async\\s+)?function\\s+${method}\\b`).test(source)) {
        routes.push(`${method} ${urlPath}`);
      }
    }
  }
  return routes.sort();
}

describe("API routes", () => {
  it("reads a non-empty route summary from the contract", () => {
    expect(documentedRoutes().size).toBeGreaterThan(10);
    expect(implementedRoutes()).toContain("POST /api/imports");
  });

  it("implements no endpoint that the contract does not list", () => {
    const documented = documentedRoutes();
    expect(implementedRoutes().filter((route) => !documented.has(route))).toEqual([]);
  });
});
