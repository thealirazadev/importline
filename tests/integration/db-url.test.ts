import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestEnv, removeTestEnv } from "./setup";

const dir = createTestEnv();
const dbFile = path.join(dir, "test.db");

type Db = typeof import("@/lib/db");
let db: Db;

beforeAll(async () => {
  // lib/env snapshots the configuration on import; a padded value proves the trimmed, validated
  // URL is the one Prisma connects to.
  process.env.DATABASE_URL = `  file:${dbFile}  `;
  db = await import("@/lib/db");
  // Prisma must not need the variable after lib/env has read it.
  delete process.env.DATABASE_URL;
  await db.dbReady;
});

afterAll(async () => {
  await db.prisma.$disconnect();
  removeTestEnv(dir);
});

describe("database URL", () => {
  it("connects through the validated config, not the raw environment variable", async () => {
    expect(process.env.DATABASE_URL).toBeUndefined();
    const rows =
      await db.prisma.$queryRawUnsafe<Array<{ name: string; file: string }>>(
        "PRAGMA database_list;",
      );
    expect(rows.find((row) => row.name === "main")?.file).toBe(dbFile);
    await db.prisma.catalog.create({ data: { name: "default" } });
    expect(await db.prisma.catalog.count()).toBe(1);
  });
});

describe("npm run prisma", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "importline-cli-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("hands the validated DATABASE_URL to the Prisma CLI", () => {
    const target = path.join(scratch, "cli.db");
    const tsx = path.join(process.cwd(), "node_modules", ".bin", "tsx");
    execFileSync(tsx, ["scripts/prisma.ts", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: ` file:${target} ` },
      stdio: "ignore",
    });
    expect(existsSync(target)).toBe(true);
  });

  it("refuses a URL the config rejects before Prisma runs", () => {
    const tsx = path.join(process.cwd(), "node_modules", ".bin", "tsx");
    expect(() =>
      execFileSync(tsx, ["scripts/prisma.ts", "migrate", "deploy"], {
        env: { ...process.env, DATABASE_URL: "postgresql://localhost/importline" },
        stdio: "pipe",
      }),
    ).toThrow(/DATABASE_URL must be a SQLite file: URL/);
  });
});
