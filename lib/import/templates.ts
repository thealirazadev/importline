import type { MappingTemplate } from "@prisma/client";

import { prisma } from "../db";
import { type FieldMap, type HeaderMap, PRODUCT_FIELDS, toHeaderMap } from "./mapping";

/** Mapping templates as the API and the templates page present them (docs/api-contracts.md). */
export type TemplateSummary = {
  id: number;
  name: string;
  header_signature: string;
  mapping: HeaderMap;
  last_used_at: string | null;
};

const FIELDS = new Set<string>(PRODUCT_FIELDS);

/**
 * The stored `{ field: header }` map, keeping only known fields with string headers. A row that
 * is not valid JSON reads as an empty mapping, so one bad row cannot take the whole list down.
 */
function readFieldMap(raw: string): FieldMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const fieldMap: Record<string, string> = {};
  for (const [field, header] of Object.entries(parsed)) {
    if (FIELDS.has(field) && typeof header === "string" && header !== "") {
      fieldMap[field] = header;
    }
  }
  return fieldMap as FieldMap;
}

export function toTemplateSummary(row: MappingTemplate): TemplateSummary {
  return {
    id: row.id,
    name: row.name,
    header_signature: row.headerSignature,
    mapping: toHeaderMap(readFieldMap(row.mappingJson)) ?? {},
    last_used_at: row.lastUsedAt?.toISOString() ?? null,
  };
}

/** Every template, most recently used first; never-used ones last, newest first among them. */
export async function listTemplates(): Promise<TemplateSummary[]> {
  const rows = await prisma.mappingTemplate.findMany({
    orderBy: [{ lastUsedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
  });
  return rows.map(toTemplateSummary);
}
