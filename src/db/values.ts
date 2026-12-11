import type { ExportedPage, RichText } from "../notion/model.js";
import { plainText } from "../notion/model.js";
import type { FieldPlan } from "./schema.js";

/** Expected value of one cell, in a form both CSV/paste builders and the verifier use. */
export type CellValue =
  | { kind: "text"; value: string }
  | { kind: "number"; value: number | null }
  | { kind: "checkbox"; value: boolean }
  | { kind: "hyperlink"; value: string | null }
  | { kind: "select"; value: string[] }
  | { kind: "date"; value: string | null }
  | { kind: "user"; accountIds: string[]; unresolved: string[] }
  | { kind: "pageLink"; pages: Array<{ id: string; title: string }> }
  | {
      kind: "entryLink";
      entries: Array<{ entryId: string; title: string }>;
      unresolved: string[];
      /** Related rows that belong to this migration but have no entry yet (target database not filled). */
      pending?: string[];
    };

export interface ValueResolvers {
  /** Notion user id → Atlassian accountId (undefined if unmapped). */
  user(notionUserId: string): { accountId?: string; name: string };
  /** Notion row id → Confluence page that holds the row body. */
  bodyPage(notionRowId: string): { id: string; title: string } | undefined;
  /** Notion row id (of the relation target) → Confluence entry. */
  entry(notionRowId: string): { entryId: string; title: string } | undefined;
  /** Whether the row is part of this migration (if so, a missing entry is only not imported yet). */
  inMigration?(notionRowId: string): boolean;
  dataSourceName(page: ExportedPage): string;
}

export interface ValueNote {
  rowId: string;
  field: string;
  message: string;
}

/** `2026-12-01T10:00:00.000+09:00` → `2026-12-01`. Dates keep the local calendar day Notion shows. */
export function toDateOnly(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return m ? m[1]! : null;
}

type Prop = { type: string; [k: string]: unknown };

const rich = (v: unknown) => plainText(v as RichText[] | undefined);

/** Flatten formula / rollup results and other scalars to text. */
function scalarText(p: Prop): string {
  switch (p.type) {
    case "string":
      return String(p.string ?? "");
    case "number":
      return p.number == null ? "" : String(p.number);
    case "boolean":
      return p.boolean == null ? "" : String(p.boolean);
    case "date": {
      const d = p.date as { start?: string; end?: string | null } | null;
      return d?.start ? (d.end ? `${d.start} → ${d.end}` : d.start) : "";
    }
    case "array":
      return ((p.array as Prop[]) ?? []).map(propertyText).filter(Boolean).join(", ");
    default:
      return propertyText(p);
  }
}

/** Plain text rendering of any Notion property value (used for text columns). */
export function propertyText(p: Prop | undefined): string {
  if (!p) return "";
  switch (p.type) {
    case "title":
      return rich(p.title);
    case "rich_text":
      return rich(p.rich_text);
    case "email":
      return String(p.email ?? "");
    case "phone_number":
      return String(p.phone_number ?? "");
    case "url":
      return String(p.url ?? "");
    case "number":
      return p.number == null ? "" : String(p.number);
    case "checkbox":
      return String(Boolean(p.checkbox));
    case "select":
      return (p.select as { name?: string } | null)?.name ?? "";
    case "status":
      return (p.status as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return ((p.multi_select as Array<{ name: string }>) ?? []).map((o) => o.name).join(", ");
    case "date": {
      const d = p.date as { start?: string; end?: string | null } | null;
      return d?.start ? (d.end ? `${d.start} → ${d.end}` : d.start) : "";
    }
    case "unique_id": {
      const u = p.unique_id as { prefix?: string | null; number?: number | null } | null;
      if (u?.number == null) return "";
      return u.prefix ? `${u.prefix}-${u.number}` : String(u.number);
    }
    case "formula":
      return scalarText(p.formula as Prop);
    case "rollup":
      return scalarText(p.rollup as Prop);
    case "files":
      return ((p.files as Array<{ name?: string; external?: { url: string }; file?: { url: string } }>) ?? [])
        .map((f) => f.name ?? f.external?.url ?? "")
        .filter(Boolean)
        .join(", ");
    case "people":
      return ((p.people as Array<{ name?: string; id: string }>) ?? []).map((u) => u.name ?? u.id).join(", ");
    case "created_by":
    case "last_edited_by":
      return (p[p.type] as { name?: string; id: string } | undefined)?.name ?? "";
    case "created_time":
    case "last_edited_time":
      return String(p[p.type] ?? "");
    case "relation":
      return ((p.relation as Array<{ id: string }>) ?? []).map((r) => r.id).join(", ");
    default:
      return "";
  }
}

function userIds(p: Prop): string[] {
  if (p.type === "people") return ((p.people as Array<{ id: string }>) ?? []).map((u) => u.id);
  if (p.type === "created_by" || p.type === "last_edited_by") {
    const u = p[p.type] as { id?: string } | undefined;
    return u?.id ? [u.id] : [];
  }
  return [];
}

function resolveUsers(ids: string[], r: ValueResolvers): CellValue {
  const accountIds: string[] = [];
  const unresolved: string[] = [];
  for (const id of ids) {
    const u = r.user(id);
    if (u.accountId) accountIds.push(u.accountId);
    else unresolved.push(u.name);
  }
  return { kind: "user", accountIds, unresolved };
}

/** Compute the expected cell value of `field` for a Notion row. */
export function cellValue(row: ExportedPage, field: FieldPlan, r: ValueResolvers, notes: ValueNote[] = []): CellValue {
  const src = field.source;
  const note = (message: string) => notes.push({ rowId: row.id, field: field.name, message });
  switch (src.from) {
    case "notionId":
      return { kind: "text", value: row.id };
    case "createdTime":
      return { kind: "date", value: toDateOnly(row.createdTime) };
    case "lastEditedTime":
      return { kind: "date", value: toDateOnly(row.lastEditedTime) };
    case "createdBy":
      return resolveUsers([row.createdBy], r);
    case "dataSource":
      return { kind: "select", value: [r.dataSourceName(row)] };
    case "bodyPage": {
      const p = r.bodyPage(row.id);
      return { kind: "pageLink", pages: p ? [p] : [] };
    }
    case "property":
      break;
  }

  const p = row.properties[src.property] as Prop | undefined;
  switch (field.kind) {
    case "text":
      return { kind: "text", value: propertyText(p) };
    case "number": {
      const n = p?.type === "number" ? (p.number as number | null) : null;
      return { kind: "number", value: n ?? null };
    }
    case "checkbox":
      return { kind: "checkbox", value: Boolean(p?.checkbox) };
    case "hyperlink": {
      const raw = ((p?.url as string | null) ?? "").trim();
      const url = toLink(raw);
      if (raw && url === "") note(`"${raw}" is taken as no link (left empty)`);
      // planFields makes a URL property with text that is no link a text column; this is for a
      // row outside the rows it saw. A link field takes only links.
      if (url === undefined) {
        note("the value is not a link and is not migrated (a Confluence link field holds only links)");
        return { kind: "hyperlink", value: null };
      }
      return { kind: "hyperlink", value: url || null };
    }
    case "select": {
      if (!p) return { kind: "select", value: [] };
      if (p.type === "multi_select") {
        const names = ((p.multi_select as Array<{ name: string }>) ?? []).map((o) => o.name);
        return { kind: "select", value: names };
      }
      const one = propertyText(p);
      return { kind: "select", value: one ? [one] : [] };
    }
    case "date": {
      if (!p) return { kind: "date", value: null };
      if (p.type === "date") {
        const d = p.date as { start?: string; end?: string | null } | null;
        if (d?.end) note(`end date ${d.end} is not migrated (start date only)`);
        if (d?.start && d.start.length > 10) note("time of day is not migrated (date only)");
        return { kind: "date", value: toDateOnly(d?.start) };
      }
      return { kind: "date", value: toDateOnly(String(p[p.type] ?? "")) };
    }
    case "user":
      return p ? resolveUsers(userIds(p), r) : { kind: "user", accountIds: [], unresolved: [] };
    case "entryLink": {
      const ids = p?.type === "relation" ? ((p.relation as Array<{ id: string }>) ?? []).map((x) => x.id) : [];
      const entries: Array<{ entryId: string; title: string }> = [];
      const unresolved: string[] = [];
      const pending: string[] = [];
      for (const id of ids) {
        const e = r.entry(id);
        if (e) entries.push(e);
        else if (r.inMigration?.(id)) pending.push(id);
        else unresolved.push(id);
      }
      if (unresolved.length) note(`${unresolved.length} related row(s) are not part of this migration and were left out: ${unresolved.join(", ")}`);
      if (pending.length) return { kind: "entryLink", entries, unresolved, pending };
      if ((p as { has_more?: boolean } | undefined)?.has_more) note("relation has more than 25 items; the rest may be missing from the export");
      return { kind: "entryLink", entries, unresolved };
    }
    case "pageLink":
      return { kind: "pageLink", pages: [] };
  }
}

/**
 * A URL property value as a link a Confluence link field takes (http, https or mailto): "" for
 * an empty value or a placeholder ("-"), undefined for text that is no link. A host and path
 * without a scheme ("example.com/a") gets https://. A value with spaces is text.
 * TODO(verify): which other schemes Confluence link fields accept.
 */
export function toLink(text: string): string | undefined {
  let t = text.trim();
  // Only dashes and the like ("-", "—"): a placeholder for no link.
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  // A host (last label letters only) followed by a path, without a scheme: "example.com/a".
  // Not "notes.txt" or "v1.2", which are text. "example.com:8080/a" has no scheme either.
  const hasScheme = /^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(t);
  if (!hasScheme && /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?\/\S*$/i.test(t)) t = `https://${t}`;
  // Words around or inside ("https://example.com see notes", "mailto:ask the team"): text.
  if (/\s/.test(t) || !URL.canParse(t)) return undefined;
  const u = new URL(t);
  if (!["http:", "https:", "mailto:"].includes(u.protocol)) return undefined;
  if (u.protocol !== "mailto:" && !u.hostname) return undefined;
  return t;
}

/** Value as it appears in a CSV cell. */
export function csvText(v: CellValue): string {
  switch (v.kind) {
    case "text":
      return v.value;
    case "number":
      return v.value == null ? "" : String(v.value);
    case "checkbox":
      return v.value ? "true" : "false";
    case "hyperlink":
      return v.value ?? "";
    case "select":
      // The importer splits multi-values on ", " (verified with `"a, b"`).
      return v.value.join(", ");
    case "date":
      return v.value ?? "";
    default:
      throw new Error(`${v.kind} cannot be written through CSV`);
  }
}
