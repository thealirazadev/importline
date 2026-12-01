import { spawnSync } from "node:child_process";
import path from "node:path";
import { env } from "../lib/env";

/**
 * Runs the Prisma CLI with DATABASE_URL taken from the validated config, so `migrate`, `studio`
 * and friends use the same database as the app, including the default when nothing is set.
 * Usage: npm run prisma -- migrate dev
 */
const cli = path.join(process.cwd(), "node_modules", ".bin", "prisma");
const result = spawnSync(cli, process.argv.slice(2), {
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: env.DATABASE_URL },
});
if (result.error) {
  process.stderr.write(`could not start the prisma CLI: ${result.error.message}\n`);
}
process.exitCode = result.status ?? 1;
