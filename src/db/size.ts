import type { ExportStore } from "../export-store.js";
import type { ExportedDatabase, ExportedPage } from "../notion/model.js";
import { normalizeNotionId } from "../notion/ids.js";
import { planFields } from "./schema.js";

/**
 * A Confluence database holding more than about this much answers 413 DATABASE_TOO_LARGE to the
 * field and entry reads n2c needs (seen 2026-12-10: "approximately 1.3 MB …, exceeding the 1 MB
 * limit").
 */
export const DATABASE_SIZE_LIMIT = 1_000_000;

/** Estimates from this size on are reported: the estimate is rough, so keep a margin. */
export const DATABASE_SIZE_WARNING = 800_000;

/**
 * Stored bytes per cell besides its text. Calibrated on one database (2026-12-10): 800 rows with
 * 13 fields, 8 of them filled, held about 1.3 MB, about 200 bytes per filled cell for short
 * values. Every field is counted as filled, since paste fills the rest later.
 */
const BYTES_PER_CELL = 200;

/** Keys of a Notion property value that hold what ends up in the cell. */
const CONTENT_KEYS = new Set(["plain_text", "name", "url", "email", "phone_number", "start", "end", "string"]);

/** UTF-8 bytes of the cell contents of a row (text, option and user names, dates, URLs). */
function contentBytes(row: ExportedPage): number {
  let n = 0;
  const walk = (v: unknown, key?: string) => {
    if (typeof v === "string") {
      if (key && CONTENT_KEYS.has(key)) n += Buffer.byteLength(v, "utf8");
    } else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(row.properties);
  return n;
}

export interface DatabaseSizeEstimate {
  notionId: string;
  title: string;
  rows: number;
  fields: number;
  /** Rough estimate of the stored size in Confluence, in bytes. */
  bytes: number;
}

/** Rough stored size of a database in Confluence once every row and field is written. */
export function estimateDatabaseSize(db: ExportedDatabase, rows: ExportedPage[], fields: number): DatabaseSizeEstimate {
  const bytes = rows.reduce((n, r) => n + fields * BYTES_PER_CELL + contentBytes(r), 0);
  return { notionId: db.id, title: db.title, rows: rows.length, fields, bytes };
}

/** Databases of the export estimated at DATABASE_SIZE_WARNING or more, largest first. */
export function largeDatabases(store: ExportStore): DatabaseSizeEstimate[] {
  const out: DatabaseSizeEstimate[] = [];
  for (const db of store.databases.values()) {
    const rows = db.dataSources.flatMap((ds) => ds.rowIds.map((id) => store.pages.get(normalizeNotionId(id))).filter((p): p is ExportedPage => !!p));
    const { fields } = planFields(db, (dsId) => store.dataSourceToDb.get(normalizeNotionId(dsId)));
    const e = estimateDatabaseSize(db, rows, fields.length);
    if (e.bytes >= DATABASE_SIZE_WARNING) out.push(e);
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
