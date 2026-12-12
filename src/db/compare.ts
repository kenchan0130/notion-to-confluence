import type { FieldPlan } from "./schema.js";
import type { CellValue } from "./values.js";

/**
 * Shapes returned by GET /wiki/api/v2/databases/{id}/entries (observed on a
 * live site): `values` is keyed by field id.
 */
export type ApiFieldValue =
  | { type: "text"; plain: string | null; rich?: unknown }
  | { type: "number"; value: string | number | null }
  | { type: "checkbox"; value: boolean | null }
  | { type: "hyperlink"; value: Array<{ url: string }> | null }
  | { type: "select"; value: Array<{ id: string; label: string }> | null }
  | { type: "date"; value: string | null }
  | { type: "user"; value: Array<{ accountId: string }> | null }
  | { type: "pageLink"; value: Array<{ contentId: string }> | null }
  | { type: "entryLink"; value: Array<{ entryId: string }> | null }
  | { type: string; [k: string]: unknown };

export interface ApiEntry {
  id: string;
  databaseId?: string;
  values: Record<string, ApiFieldValue | undefined>;
}

export interface ApiField {
  id: string;
  name: string;
  type: string;
}

export interface Mismatch {
  notionRowId: string;
  entryId?: string;
  field: string;
  expected: string;
  actual: string;
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\r\n?/g, "\n").trim();
const sorted = (xs: string[]) => [...xs].sort().join("|");

/** Canonical string for an expected value. */
export function expectedKey(v: CellValue): string {
  switch (v.kind) {
    case "text":
      return norm(v.value);
    case "number":
      return v.value == null ? "" : String(Number(v.value));
    case "checkbox":
      return String(v.value);
    case "hyperlink":
      return norm(v.value);
    case "select":
      return sorted(v.value.map((x) => norm(x)));
    case "date":
      return v.value ?? "";
    case "user":
      return sorted(v.accountIds);
    case "pageLink":
      return sorted(v.pages.map((p) => p.id));
    case "entryLink":
      return sorted(v.entries.map((e) => e.entryId));
  }
}

/** Canonical string for a value read back from the API. */
export function actualKey(v: ApiFieldValue | undefined, kind: CellValue["kind"]): string {
  if (!v) return kind === "checkbox" ? "false" : "";
  const val = (v as { value?: unknown }).value;
  switch (kind) {
    case "text":
      return norm((v as { plain?: string | null }).plain);
    case "number":
      return val == null || val === "" ? "" : String(Number(val));
    case "checkbox":
      return String(Boolean(val));
    case "hyperlink":
      return norm(((val as Array<{ url: string }> | null) ?? [])[0]?.url);
    case "select":
      return sorted(((val as Array<{ label: string }> | null) ?? []).map((o) => norm(o.label)));
    case "date":
      return (val as string | null) ?? "";
    case "user":
      return sorted(((val as Array<{ accountId: string }> | null) ?? []).map((u) => u.accountId));
    case "pageLink":
      return sorted(((val as Array<{ contentId: string }> | null) ?? []).map((p) => String(p.contentId)));
    case "entryLink":
      return sorted(((val as Array<{ entryId: string }> | null) ?? []).map((e) => e.entryId));
  }
}

/**
 * Compare every expected cell with what the public API returns.
 * `expected` is keyed by Notion row id; `entryIdOf` maps it to the entry.
 */
export function compareEntries(input: {
  fields: FieldPlan[];
  apiFields: ApiField[];
  entries: ApiEntry[];
  expected: Map<string, Map<string, CellValue>>;
  entryIdOf: (notionRowId: string) => string | undefined;
}): {
  mismatches: Mismatch[];
  missingRows: string[];
  missingFields: string[];
  /** Entries that match no exported row (e.g. the row was deleted in Notion). */
  extraEntries: string[];
  /** Notion rows that have more than one entry (e.g. imported twice). */
  duplicates: Array<{ notionRowId: string; entryIds: string[] }>;
} {
  const fieldId = new Map(input.apiFields.map((f) => [f.name, f.id]));
  const missingFields = input.fields.filter((f) => !fieldId.has(f.name)).map((f) => f.name);
  const byId = new Map(input.entries.map((e) => [e.id, e]));
  const mismatches: Mismatch[] = [];
  const missingRows: string[] = [];
  const seen = new Set<string>();
  for (const [rowId, cells] of input.expected) {
    const entryId = input.entryIdOf(rowId);
    const entry = entryId ? byId.get(entryId) : undefined;
    if (!entry) {
      missingRows.push(rowId);
      continue;
    }
    seen.add(entry.id);
    for (const f of input.fields) {
      const fid = fieldId.get(f.name);
      const exp = cells.get(f.name);
      if (!fid || !exp) continue;
      const e = expectedKey(exp);
      const a = actualKey(entry.values[fid], exp.kind);
      if (e !== a) mismatches.push({ notionRowId: rowId, entryId: entry.id, field: f.name, expected: e, actual: a });
    }
  }
  const extraEntries = input.entries.filter((e) => !seen.has(e.id)).map((e) => e.id);
  const idFieldName = input.fields.find((f) => f.source.from === "notionId")?.name;
  const idFieldId = idFieldName ? fieldId.get(idFieldName) : undefined;
  const byNotionId = new Map<string, string[]>();
  if (idFieldId) {
    for (const e of input.entries) {
      const id = norm((e.values[idFieldId] as { plain?: string | null } | undefined)?.plain);
      if (id) byNotionId.set(id, [...(byNotionId.get(id) ?? []), e.id]);
    }
  }
  const duplicates = [...byNotionId].filter(([, ids]) => ids.length > 1).map(([notionRowId, entryIds]) => ({ notionRowId, entryIds }));
  return { mismatches, missingRows, missingFields, extraEntries, duplicates };
}

/** Index entries by the value of the "Notion ID" text column. */
export function indexByNotionId(entries: ApiEntry[], notionIdFieldId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of entries) {
    const v = e.values[notionIdFieldId] as { plain?: string | null } | undefined;
    const id = norm(v?.plain);
    if (id) out.set(id, e.id);
  }
  return out;
}

/** True when no value of the entry holds anything (e.g. the empty default rows of a new database). */
export function isBlankEntry(e: ApiEntry): boolean {
  const empty = (x: unknown): boolean =>
    x == null || x === "" || x === false || (Array.isArray(x) && x.length === 0) || (typeof x === "object" && !Array.isArray(x) && Object.values(x as object).every(empty));
  // Text values also carry `rich` (an ADF doc with an empty paragraph when blank): judge them by `plain`.
  return Object.values(e.values ?? {}).every((v) => !v || Object.entries(v).every(([k, x]) => k === "type" || k === "rich" || empty(x)));
}

/** True when an entry's only content is the placeholder text in one text field. */
export function isPlaceholderEntry(e: ApiEntry, text: string): boolean {
  const vals = Object.values(e.values ?? {}).filter((v) => v && !isBlankEntry({ id: e.id, values: { x: v } }));
  return vals.length === 1 && vals[0]!.type === "text" && ((vals[0] as { plain?: string | null }).plain ?? "").trim() === text;
}
