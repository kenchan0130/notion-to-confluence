import { extractNotionId } from "@notionhq/client";

/**
 * Normalize a Notion id (dashed or undashed, any case, or a Notion URL) to the
 * SDK's canonical dashed lowercase UUID. Values that are not Notion ids are
 * returned unchanged so they still work as opaque map keys.
 */
/** Undashed lowercase form, as used in labels and in searchable text. */
export function compactNotionId(id: string): string {
  return normalizeNotionId(id).replaceAll("-", "").toLowerCase();
}

/** Labels put on every migrated page and database, so they can be found with CQL. */
export const MIGRATED_LABEL = "from-notion";
export function notionIdLabel(id: string): string {
  return `notion-${compactNotionId(id)}`;
}

export function normalizeNotionId(id: string): string {
  return extractNotionId(id) ?? id;
}
