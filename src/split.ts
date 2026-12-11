import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import type { ExportedDatabase, ExportedPage } from "./notion/model.js";
import { normalizeNotionId } from "./notion/ids.js";

export type DatabaseSplit = Config["databaseSplits"][number];
export type SplitPart = DatabaseSplit["parts"][number];

/**
 * A Confluence database can hold about 1 MB before its fields and entries can no longer be read
 * through the API (413 DATABASE_TOO_LARGE), and n2c needs that API. A large Notion database is
 * therefore split into several Confluence databases: each part becomes a database of its own in
 * the export store, with the same fields and the rows that match it.
 */
export interface SplitDatabase {
  /** The parts, in config order. Links to the Notion database go to the first. */
  parts: ExportedDatabase[];
  /** Row id -> part id. */
  rowPart: Map<string, string>;
}

/** Stable id of a part: a UUID derived from the Notion database id and the part key. */
export function partId(notionDbId: string, key: string): string {
  const h = createHash("sha256").update(`n2c-split:${normalizeNotionId(notionDbId)}:${key}`).digest("hex");
  // Version 8 (custom) UUID, so it is never taken for a real Notion id.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface StatusSchema {
  type: "status";
  status: { options: Array<{ id: string; name: string }>; groups: Array<{ name: string; option_ids: string[] }> };
}

/** Name of the database's status property: the one named, or the only one. */
function statusProperty(db: ExportedDatabase, named: string | undefined): { name: string; groupOf: Map<string, string> } {
  const found = new Map<string, StatusSchema>();
  for (const ds of db.dataSources)
    for (const [name, p] of Object.entries(ds.properties)) if ((p as { type?: string }).type === "status") found.set(name, p as StatusSchema);
  const names = [...found.keys()];
  const name = named ?? (names.length === 1 ? names[0] : undefined);
  const schema = name ? found.get(name) : undefined;
  if (!name || !schema)
    throw new Error(
      named ? `it has no status property "${named}"` : `give statusProperty: it has ${names.length ? `several status properties (${names.join(", ")})` : "no status property"}`,
    );
  const groupOf = new Map<string, string>();
  for (const g of schema.status.groups ?? []) for (const id of g.option_ids) groupOf.set(id, g.name);
  return { name, groupOf };
}

function matches(part: SplitPart, row: ExportedPage, status: { name: string; groupOf: Map<string, string> } | undefined): boolean {
  const w = part.where;
  if (w.statusGroups) {
    const value = (row.properties?.[status!.name] as { status?: { id?: string } | null } | undefined)?.status;
    // A row without a status is in no group, so it matches only parts that ask for no status.
    const group = value?.id ? status!.groupOf.get(value.id) : undefined;
    if (!group || !w.statusGroups.includes(group)) return false;
  }
  // Compared as instants, so bounds may carry an offset ("2026-01-01T00:00:00+09:00").
  const created = Date.parse(row.createdTime);
  if (w.createdFrom && !(created >= Date.parse(w.createdFrom))) return false;
  if (w.createdBefore && !(created < Date.parse(w.createdBefore))) return false;
  return true;
}

/**
 * Splits `db` by `split`. Every row must match exactly one part; otherwise this throws and
 * names the rows (by id), so the config can be fixed before anything is created.
 */
export function splitDatabase(db: ExportedDatabase, split: DatabaseSplit, rowOf: (id: string) => ExportedPage | undefined): SplitDatabase {
  const where = `databaseSplits for "${db.title}" (${db.id})`;
  const keys = split.parts.map((p) => p.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) throw new Error(`${where}: part key "${dup}" is used twice`);
  let status: { name: string; groupOf: Map<string, string> } | undefined;
  if (split.parts.some((p) => p.where.statusGroups)) {
    try {
      status = statusProperty(db, split.statusProperty);
    } catch (e) {
      throw new Error(`${where}: ${(e as Error).message}`);
    }
  }
  const ids = split.parts.map((p) => partId(db.id, p.key));
  const rowPart = new Map<string, string>();
  const unmatched: string[] = [];
  const ambiguous: string[] = [];
  for (const ds of db.dataSources)
    for (const raw of ds.rowIds) {
      const id = normalizeNotionId(raw);
      const row = rowOf(id);
      if (!row) continue; // not exported (e.g. maxRowsPerDatabase): nothing to place
      const hits = split.parts.flatMap((p, i) => (matches(p, row, status) ? [ids[i]!] : []));
      if (hits.length === 1) rowPart.set(id, hits[0]!);
      else (hits.length ? ambiguous : unmatched).push(id);
    }
  if (unmatched.length || ambiguous.length) {
    const list = (a: string[]) => `${a.slice(0, 5).join(", ")}${a.length > 5 ? ", …" : ""}`;
    throw new Error(
      `${where}: every row must match exactly one part;` +
        (unmatched.length ? ` ${unmatched.length} rows match none (${list(unmatched)})` : "") +
        (ambiguous.length ? ` ${ambiguous.length} rows match several (${list(ambiguous)})` : ""),
    );
  }
  const parts = split.parts.map((p, i): ExportedDatabase => {
    const id = ids[i]!;
    return {
      ...db,
      id,
      title: `${db.title}${p.titleSuffix}`,
      dataSources: db.dataSources.map((ds) => ({ ...ds, rowIds: ds.rowIds.filter((r) => rowPart.get(normalizeNotionId(r)) === id) })),
      splitOf: db.id,
    };
  });
  return { parts, rowPart };
}
