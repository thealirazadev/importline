import { normalizeText } from "./text";

/**
 * URL field rules from docs/architecture.md: normalized like every text field (NFC, controls
 * stripped, trimmed), then it must parse as an absolute http/https URL with a host. The
 * normalized text is stored as written, not re-serialized by the URL parser.
 */

export type UrlError = "invalid";
export type UrlResult = { ok: true; value: string } | { ok: false; error: UrlError };

const ABSOLUTE_URL = /^https?:\/\/\S/i;

export function normalizeUrl(raw: string): UrlResult {
  const value = normalizeText(raw);
  if (value.length === 0) return { ok: true, value: "" };
  if (!ABSOLUTE_URL.test(value)) return { ok: false, error: "invalid" };
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
    if (parsed.hostname === "") throw new Error("host");
  } catch {
    return { ok: false, error: "invalid" };
  }
  return { ok: true, value };
}
