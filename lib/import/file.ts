import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/**
 * Stored uploads are immutable inputs. A job re-hashes the file before it trusts it, because
 * batch composition is only reproducible on resume when the bytes are exactly the uploaded ones.
 */
export async function verifyStoredFile(
  filePath: string,
  expectedSha256: string,
): Promise<"ok" | "missing" | "mismatch"> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(filePath)) {
      hash.update(chunk as Buffer);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return hash.digest("hex") === expectedSha256 ? "ok" : "mismatch";
}
