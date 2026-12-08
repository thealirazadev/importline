import { createHash } from "node:crypto";

/**
 * Mapping shapes. The API speaks the documented `{ header: field }` form (docs/api-contracts.md);
 * the validator works with `{ field: header }`. Conversion happens only here.
 */
export type HeaderMap = Record<string, string>;
export type FieldMap = Partial<Record<ProductField, string>>;

export const PRODUCT_FIELDS = [
  "sku",
  "name",
  "price",
  "stock",
  "category",
  "description",
  "image_url",
] as const;
export type ProductField = (typeof PRODUCT_FIELDS)[number];
export const REQUIRED_FIELDS: readonly ProductField[] = ["sku", "name", "price"];

const FIELD_SET = new Set<string>(PRODUCT_FIELDS);

/** sha256 of the ordered, NFC-normalized, trimmed headers (docs/architecture.md). */
export function headerSignature(headers: readonly string[]): string {
  const normalized = headers.map((h) => h.normalize("NFC").trim());
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/** Headers that appear more than once in the file. */
function repeatedHeaders(headers: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const header of headers) {
    if (seen.has(header)) repeated.add(header);
    seen.add(header);
  }
  return repeated;
}

/**
 * Validate a `{ header: field }` mapping against this file's headers. Returns the internal
 * `{ field: header }` map, or per-key error details for a 400 `validation_failed`.
 */
export function validateMapping(
  headers: readonly string[],
  mapping: unknown,
): { fieldMap: FieldMap; errors: null } | { fieldMap: null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (mapping === null || typeof mapping !== "object" || Array.isArray(mapping)) {
    return { fieldMap: null, errors: { mapping: "mapping must be an object of header: field" } };
  }
  const headerSet = new Set(headers);
  const repeated = repeatedHeaders(headers);
  const fieldMap: FieldMap = {};
  for (const [header, field] of Object.entries(mapping as Record<string, unknown>)) {
    if (field === null || field === "") continue; // an ignored column
    if (!headerSet.has(header)) {
      errors[header] = `"${header}" is not a header of this file`;
    } else if (repeated.has(header)) {
      // Rows are read by header name, so only the last of these columns would ever be used.
      errors[header] = `"${header}" names more than one column; rename the columns to map one`;
    } else if (typeof field !== "string" || !FIELD_SET.has(field)) {
      errors[header] = `unknown field "${String(field)}"`;
    } else if (fieldMap[field as ProductField] !== undefined) {
      errors[header] = `${field} is already mapped from "${fieldMap[field as ProductField]}"`;
    } else {
      fieldMap[field as ProductField] = header;
    }
  }
  for (const required of REQUIRED_FIELDS) {
    if (fieldMap[required] === undefined) errors[required] ??= `${required} must be mapped`;
  }
  return Object.keys(errors).length ? { fieldMap: null, errors } : { fieldMap, errors: null };
}

/** The internal `{ field: header }` map back in the API's `{ header: field }` form. */
export function toHeaderMap(fieldMap: FieldMap | null): HeaderMap | null {
  if (fieldMap === null) return null;
  const headerMap: HeaderMap = {};
  for (const [field, header] of Object.entries(fieldMap)) {
    if (header) headerMap[header] = field;
  }
  return headerMap;
}

const normalizeHeader = (header: string): string => header.normalize("NFC").trim();

/**
 * A saved template's mapping, ready to pre-fill this file's mapping in the `{ header: field }`
 * form. Returns null when the stored JSON is unreadable or not an object, or when none of its
 * entries apply here, so the caller can move on to the next candidate. Entries for unknown
 * fields or headers this file lacks are dropped. Template headers are matched with the same
 * NFC/trim normalization as the header signature and come back in this file's own spelling, so
 * the pre-fill passes `validateMapping` even when the two files differ only in whitespace.
 */
export function templateMappingFor(
  headers: readonly string[],
  mappingJson: string,
): HeaderMap | null {
  let stored: unknown;
  try {
    stored = JSON.parse(mappingJson);
  } catch {
    return null;
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return null;

  const repeated = repeatedHeaders(headers);
  const fileHeaders = new Map<string, string>();
  for (const header of headers) {
    const key = normalizeHeader(header);
    if (!fileHeaders.has(key) && !repeated.has(header)) fileHeaders.set(key, header);
  }

  const headerMap: HeaderMap = {};
  for (const [field, header] of Object.entries(stored as Record<string, unknown>)) {
    if (!FIELD_SET.has(field) || typeof header !== "string") continue;
    const fileHeader = fileHeaders.get(normalizeHeader(header));
    if (fileHeader === undefined || headerMap[fileHeader] !== undefined) continue;
    headerMap[fileHeader] = field;
  }
  return Object.keys(headerMap).length > 0 ? headerMap : null;
}
