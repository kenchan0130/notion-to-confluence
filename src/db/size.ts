import type { ExportStore } from "../export-store.js";
import type { ExportedDatabase, ExportedPage } from "../notion/model.js";
import { normalizeNotionId } from "../notion/ids.js";
import { type FieldPlan, planFields } from "./schema.js";
import { type CellValue, cellValue, type ValueResolvers } from "./values.js";

/**
 * A Confluence database holding more than about this much answers 413 DATABASE_TOO_LARGE to the
 * field and entry reads n2c needs (seen 2026-12-10: "approximately 1.3 MB …, exceeding the 1 MB
 * limit").
 */
export const DATABASE_SIZE_LIMIT = 1_000_000;

/**
 * Estimates from this size on are reported. The estimate is rough (one calibration, paste-written
 * cells and per-row overhead not measured), so the margin is wide.
 */
export const DATABASE_SIZE_WARNING = 700_000;

/**
 * Stored bytes of a cell that holds a value, besides the value's own UTF-8 bytes. Calibrated on
 * one database (2026-12-10): 800 rows whose CSV columns were written (5,232 filled cells, 121 KB
 * of text; user, tag and page columns still empty) held about 1.3 MB, so about 225 bytes per
 * filled cell. Empty cells are not counted. Cells written by paste are assumed to cost the same,
 * which has not been measured.
 */
const BYTES_PER_FILLED_CELL = 225;

/** What a cell stores, as text: values, names of options, ids of users, pages and entries. */
function storedText(v: CellValue): string {
  switch (v.kind) {
    case "text":
      return v.value;
    case "number":
      return v.value == null ? "" : String(v.value);
    case "checkbox":
      return v.value ? "true" : "false";
    case "hyperlink":
    case "date":
      return v.value ?? "";
    case "select":
      return v.value.join(",");
    case "user":
      return v.accountIds.join(",");
    case "pageLink":
      return v.pages.map((p) => p.id).join(",");
    case "entryLink":
      return v.entries.map((e) => e.entryId).join(",");
  }
}

/**
 * Stand-ins for what is only known during the import; the estimate needs sizes, not values.
 * Ids are as long as Confluence's (an account id has 24 characters, entry ids are UUIDs).
 */
const sizeResolvers: ValueResolvers = {
  user: (id) => ({ accountId: "0".repeat(24), name: id }),
  bodyPage: (id) => ({ id: "0".repeat(10), title: id }),
  entry: (id) => ({ entryId: "0".repeat(36), title: id }),
  dataSourceName: () => "",
};

export interface DatabaseSizeEstimate {
  notionId: string;
  title: string;
  rows: number;
  fields: number;
  /** Rough estimate of the stored size in Confluence once every column is written, in bytes. */
  bytes: number;
}

/** Rough stored size of a database in Confluence once every row and field is written. */
export function estimateDatabaseSize(db: ExportedDatabase, rows: ExportedPage[], fields: FieldPlan[]): DatabaseSizeEstimate {
  let bytes = 0;
  for (const row of rows)
    for (const f of fields) {
      const text = storedText(cellValue(row, f, sizeResolvers));
      if (text !== "") bytes += BYTES_PER_FILLED_CELL + Buffer.byteLength(text, "utf8");
    }
  return { notionId: db.id, title: db.title, rows: rows.length, fields: fields.length, bytes };
}

/**
 * Databases estimated at DATABASE_SIZE_WARNING or more, largest first. `skip`: databases not to
 * report (e.g. already created). A database whose estimate fails is left out: the estimate is
 * only advice and must not stop a command.
 */
export function largeDatabases(store: ExportStore, skip: (notionDbId: string) => boolean = () => false): DatabaseSizeEstimate[] {
  const out: DatabaseSizeEstimate[] = [];
  for (const db of store.databases.values()) {
    if (skip(db.id)) continue;
    try {
      const ids = [...new Set(db.dataSources.flatMap((ds) => ds.rowIds.map(normalizeNotionId)))];
      const rows = ids.map((id) => store.pages.get(id)).filter((p): p is ExportedPage => !!p);
      // The same columns as the import writes: a relation to a split database is a text column.
      const { fields } = planFields(
        db,
        store.allRowsOf(db),
        (dsId) => store.dataSourceToDb.get(normalizeNotionId(dsId)),
        (dbId) => {
          const id = normalizeNotionId(dbId);
          return !store.splits.has(id) && !store.databases.get(id)?.splitOf && store.databases.has(id);
        },
      );
      const e = estimateDatabaseSize(db, rows, fields);
      if (e.bytes >= DATABASE_SIZE_WARNING) out.push(e);
    } catch {
      // Advice only; the import reports real problems with the database itself.
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** One line for logs and reports. */
export function describeLargeDatabase(e: DatabaseSizeEstimate): string {
  const mb = (e.bytes / 1_000_000).toFixed(1);
  return (
    `database "${e.title}" (${e.notionId}) is estimated at about ${mb} MB in Confluence (${e.rows} rows × ${e.fields} fields); ` +
    `over about 1 MB its fields and entries can no longer be read through the API, so the import cannot finish it. ` +
    `Split it with databaseSplits before importing (see README); the estimate is rough`
  );
}
