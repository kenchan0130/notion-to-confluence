import type { ExportedDatabase, ExportedPage } from "../notion/model.js";
import { toLink } from "./values.js";

/**
 * Confluence database field kinds we create. Names follow the public v2 API
 * `type` values returned by GET /databases/{id}/fields.
 */
export type FieldKind = "text" | "number" | "checkbox" | "hyperlink" | "select" | "date" | "user" | "pageLink" | "entryLink";

/**
 * How a column gets its values:
 *  - csv:   CSV import "append to existing fields" (creates the rows)
 *  - paste: paste of an HTML table (CSV import cannot target user / pageLink /
 *           entryLink fields, and drops select values that have no option yet)
 *  - relation: paste, but only after every database has its entries (pass 3)
 */
export type FillVia = "csv" | "paste" | "relation";

export type ValueSource =
  | { from: "property"; property: string; notionType: string }
  | { from: "notionId" }
  | { from: "createdTime" }
  | { from: "lastEditedTime" }
  | { from: "createdBy" }
  | { from: "bodyPage" }
  | { from: "dataSource" };

export interface FieldPlan {
  /** Column name in Confluence (unique within the database). */
  name: string;
  kind: FieldKind;
  /** select only: Notion multi_select → allow multiple values. */
  multiple?: boolean;
  via: FillVia;
  source: ValueSource;
  /** entryLink: Notion database id of the relation target. */
  relationTargetDatabaseId?: string;
}

export interface SchemaWarning {
  property: string;
  message: string;
}

/** Extra columns we always add, after the Notion properties. */
export const EXTRA_COLUMNS = {
  notionId: "Notion ID",
  created: "Created",
  lastEdited: "Last edited",
  page: "Page",
  createdBy: "Created by",
  dataSource: "Data source",
} as const;

type NotionPropSchema = { type: string; name?: string; relation?: { database_id?: string; data_source_id?: string }; formula?: unknown; rollup?: unknown };

/**
 * Map Notion property types to a Confluence field kind. Computed values
 * (formula / rollup) become static values: Confluence databases have no
 * equivalent of Notion formulas.
 */
export function kindForNotionType(t: string): { kind: FieldKind; multiple?: boolean; via: FillVia } | undefined {
  switch (t) {
    case "title":
    case "rich_text":
    case "email":
    case "phone_number":
    case "unique_id":
    case "formula":
    case "rollup":
    case "files":
      return { kind: "text", via: "csv" };
    case "number":
      return { kind: "number", via: "csv" };
    case "checkbox":
      return { kind: "checkbox", via: "csv" };
    case "url":
      return { kind: "hyperlink", via: "csv" };
    // Selects are pasted: the CSV import drops values that match no existing option, and the
    // fields we create have none; a pasted tag creates its option (verified 2026-12-08).
    case "select":
    case "status":
      return { kind: "select", via: "paste" };
    case "multi_select":
      return { kind: "select", multiple: true, via: "paste" };
    case "date":
    case "created_time":
    case "last_edited_time":
      return { kind: "date", via: "csv" };
    case "people":
    case "created_by":
    case "last_edited_by":
      return { kind: "user", via: "paste" };
    case "relation":
      return { kind: "entryLink", via: "relation" };
    default:
      // button, verification, place, ... : no meaningful value to migrate
      return undefined;
  }
}

const FILL_ORDER: Record<FillVia, number> = { csv: 0, paste: 1, relation: 2 };

/**
 * Build the ordered column plan for a database.
 *
 * Layout: [csv columns][paste columns][relation columns], with the title
 * property first. Paste fills contiguous blocks of cells, so grouping keeps
 * the number of blocks low. The import CSV follows the grid order itself
 * (see csvLayout), so it does not depend on this layout.
 */
export function planFields(
  db: ExportedDatabase,
  /** All rows of the database (all parts, if split): a URL property holding text that is no link becomes a text column. */
  rows: ExportedPage[],
  resolveDataSourceDb: (dataSourceId: string) => string | undefined = () => undefined,
  /** Relation targets outside the migration become text columns. */
  isMigrated: (notionDatabaseId: string) => boolean = () => true,
): {
  fields: FieldPlan[];
  warnings: SchemaWarning[];
} {
  const warnings: SchemaWarning[] = [];
  const used = new Set<string>();
  const unique = (name: string) => {
    let n = name.trim() || "Untitled";
    for (let i = 2; used.has(n.toLowerCase()); i++) n = `${name} (${i})`;
    used.add(n.toLowerCase());
    return n;
  };

  // Union of all data source schemas, keyed by property name (data sources of
  // one database usually share most properties).
  const props = new Map<string, NotionPropSchema>();
  for (const ds of db.dataSources) {
    for (const [name, raw] of Object.entries(ds.properties)) {
      const p = raw as NotionPropSchema;
      const prev = props.get(name);
      if (prev && prev.type !== p.type) {
        warnings.push({ property: name, message: `type differs between data sources (${prev.type} / ${p.type}); using the first` });
        continue;
      }
      if (!prev) props.set(name, p);
    }
  }

  const fromProps: FieldPlan[] = [];
  let title: FieldPlan | undefined;
  for (const [name, p] of props) {
    const k = kindForNotionType(p.type);
    if (!k) {
      warnings.push({ property: name, message: `property type not migrated: ${p.type}` });
      continue;
    }
    const plan: FieldPlan = {
      name: unique(name),
      kind: k.kind,
      ...(k.multiple ? { multiple: true } : {}),
      via: k.via,
      source: { from: "property", property: name, notionType: p.type },
    };
    if (p.type === "relation") {
      const target = p.relation?.database_id ?? (p.relation?.data_source_id ? resolveDataSourceDb(p.relation.data_source_id) : undefined);
      if (target && isMigrated(target)) plan.relationTargetDatabaseId = target;
      else warnings.push({ property: name, message: "relation target database is not part of the migration, or is split into several (kept as Notion ids in a text column)" });
      if (!plan.relationTargetDatabaseId) {
        plan.kind = "text";
        plan.via = "csv";
      }
    }
    if (p.type === "url") {
      // Notion keeps any text in a URL property; a Confluence link field takes only links, and
      // text in one link field of a row made the CSV import drop the row's other links too
      // (seen 2026-12-11). Such a column keeps all its values as text.
      const notLinks = rows.filter((r) => {
        const v = (r.properties[name] as { url?: string | null } | undefined)?.url;
        return typeof v === "string" && toLink(v) === undefined;
      }).length;
      if (notLinks) {
        plan.kind = "text";
        warnings.push({ property: name, message: `${notLinks} value(s) are not links: migrated as a text column` });
      }
    }
    if (p.type === "formula" || p.type === "rollup") {
      warnings.push({ property: name, message: `${p.type}: computed values are migrated as static values (the expression is not)` });
    }
    if (p.type === "title") title = plan;
    else fromProps.push(plan);
  }

  const extras: FieldPlan[] = [
    { name: unique(EXTRA_COLUMNS.notionId), kind: "text", via: "csv", source: { from: "notionId" } },
    { name: unique(EXTRA_COLUMNS.created), kind: "date", via: "csv", source: { from: "createdTime" } },
    { name: unique(EXTRA_COLUMNS.lastEdited), kind: "date", via: "csv", source: { from: "lastEditedTime" } },
    ...(db.dataSources.length > 1
      ? [{ name: unique(EXTRA_COLUMNS.dataSource), kind: "select" as const, via: "paste" as const, source: { from: "dataSource" as const } }]
      : []),
    { name: unique(EXTRA_COLUMNS.page), kind: "pageLink", via: "paste", source: { from: "bodyPage" } },
    { name: unique(EXTRA_COLUMNS.createdBy), kind: "user", via: "paste", source: { from: "createdBy" } },
  ];

  const all = [...(title ? [title] : []), ...fromProps, ...extras];
  // Stable sort by fill phase; keep the title first.
  const fields = all
    .map((f, i) => ({ f, i }))
    .sort((a, b) => FILL_ORDER[a.f.via] - FILL_ORDER[b.f.via] || a.i - b.i)
    .map((x) => x.f);
  return { fields, warnings };
}

export const csvFields = (fields: FieldPlan[]) => fields.filter((f) => f.via === "csv");
export const pasteFields = (fields: FieldPlan[]) => fields.filter((f) => f.via === "paste");
export const relationFields = (fields: FieldPlan[]) => fields.filter((f) => f.via === "relation");
