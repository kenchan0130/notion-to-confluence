import writeFileAtomic from "write-file-atomic";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExportStore } from "../export-store.js";
import type { RecordSource } from "../sharing/records.js";
import { exportPaths } from "./exporter.js";
import { normalizeNotionId } from "./ids.js";
import type { ExportedDatabase } from "./model.js";

/**
 * Finds the source database of linked views for which the public API listed no data source,
 * through the records the Notion web app reads (see `src/sharing/records.ts`).
 *
 * TODO(verify) — record shapes not yet seen on a live workspace:
 *  - a linked view's block record names its source collection in `collection_id` or
 *    `format.collection_pointer.id`, or only lists `view_ids`, whose `collection_view` records
 *    hold `format.collection_pointer.id`;
 *  - a collection's id is the public API's data source id, and its `parent_id` is the database;
 *  - a collection's `name` is rich text in the internal form `[["text", ...]]`.
 * Views are matched by data source id, then by the collection's parent (exported or not), and
 * only for a collection without a parent by a unique database title equal to its name (what
 * Notion shows as "View of <name>").
 */
export interface ResolveViewsResult {
  /** `outside export`: the source is known but not exported; pages then link it in Notion. */
  resolved: Array<{ viewId: string; sourceDatabaseId: string; by: "data source" | "parent" | "name" | "outside export" }>;
  unresolved: Array<{ viewId: string; reason: string }>;
}

type Rec = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const pointerId = (v: Rec | undefined) => str((v?.format as Rec | undefined)?.collection_pointer && ((v!.format as Rec).collection_pointer as Rec).id);

/** Plain text of an internal rich text value (`[["Tasks"], [" 2026", [["b"]]]]`). */
export function internalText(v: unknown): string {
  return Array.isArray(v) ? v.map((part) => (Array.isArray(part) && typeof part[0] === "string" ? part[0] : "")).join("") : "";
}

export async function resolveLinkedViews(store: ExportStore, source: RecordSource, opts: { log?: (m: string) => void } = {}): Promise<ResolveViewsResult> {
  const log = opts.log ?? (() => {});
  const views = [...store.linkedViews.values()].filter((v) => !v.view.linkedView?.sourceDatabaseId).map((v) => v.view.id);
  const result: ResolveViewsResult = { resolved: [], unresolved: [] };
  if (!views.length) return result;
  log(`reading ${views.length} linked views from Notion`);

  const blocks = new Map((await source.fetch(views.map((id) => ({ table: "block" as const, id })))).map((r) => [r.id, r.value]));
  // Views whose block does not name the collection: read their view records.
  const viewIdsOf = new Map<string, string[]>();
  for (const id of views) {
    const b = blocks.get(id);
    const ids = Array.isArray(b?.view_ids) ? b.view_ids.map(str).filter((x): x is string => !!x).map(normalizeNotionId) : [];
    if (b && !str(b.collection_id) && !pointerId(b) && ids.length) viewIdsOf.set(id, ids);
  }
  const allViewIds = [...new Set([...viewIdsOf.values()].flat())];
  const viewRecords = allViewIds.length
    ? new Map((await source.fetch(allViewIds.map((id) => ({ table: "collection_view" as const, id })))).map((r) => [r.id, r.value]))
    : new Map<string, Rec>();
  const collectionOf = new Map<string, string>();
  for (const id of views) {
    const b = blocks.get(id);
    const viaView = (viewIdsOf.get(id) ?? []).map((v) => pointerId(viewRecords.get(v))).find((x) => !!x);
    const c = str(b?.collection_id) ?? pointerId(b) ?? viaView;
    if (c) collectionOf.set(id, normalizeNotionId(c));
  }
  const collections = new Map(
    (await source.fetch([...new Set(collectionOf.values())].map((id) => ({ table: "collection" as const, id })))).map((r) => [r.id, r.value]),
  );

  const byTitle = new Map<string, string[]>();
  for (const db of store.databases.values()) byTitle.set(db.title.trim(), [...(byTitle.get(db.title.trim()) ?? []), db.id]);

  for (const viewId of views) {
    const b = blocks.get(viewId);
    if (!b) {
      result.unresolved.push({ viewId, reason: "no block record (not readable with this login)" });
      continue;
    }
    const c = collectionOf.get(viewId);
    if (!c) {
      result.unresolved.push({ viewId, reason: `block record names no collection (keys: ${Object.keys(b).sort().join(", ")})` });
      continue;
    }
    const owner = store.dataSourceToDb.get(c);
    if (owner) {
      result.resolved.push({ viewId, sourceDatabaseId: owner, by: "data source" });
      continue;
    }
    const col = collections.get(c);
    const parent = str(col?.parent_id);
    if (parent && store.databases.has(normalizeNotionId(parent))) {
      result.resolved.push({ viewId, sourceDatabaseId: normalizeNotionId(parent), by: "parent" });
      continue;
    }
    // A known parent outside the export is the answer: keep it, so the page can link it in Notion.
    if (parent) {
      result.resolved.push({ viewId, sourceDatabaseId: normalizeNotionId(parent), by: "outside export" });
      continue;
    }
    // Last resort, for a collection read without a parent: a unique database of the same title.
    const name = internalText(col?.name).trim();
    const named = col && name ? (byTitle.get(name) ?? []) : [];
    if (named.length === 1) {
      result.resolved.push({ viewId, sourceDatabaseId: named[0]!, by: "name" });
      continue;
    }
    result.unresolved.push({
      viewId,
      reason: !col ? `collection ${c} not readable` : named.length > 1 ? `"${name}" matches ${named.length} databases` : `source "${name || c}" is not in the export`,
    });
  }
  return result;
}

/** Writes the found sources into the views' export files (read again, so newer content is kept). */
export async function saveResolvedViews(store: ExportStore, outDir: string, resolved: ResolveViewsResult["resolved"]): Promise<void> {
  const dir = exportPaths(outDir).databases;
  for (const r of resolved) {
    const view = store.linkedViews.get(r.viewId)?.view;
    if (!view) continue;
    const file = join(dir, `${view.id}.json`);
    const current = JSON.parse(await readFile(file, "utf8")) as ExportedDatabase;
    const out: ExportedDatabase = { ...current, linkedView: { sourceDatabaseId: r.sourceDatabaseId } };
    await writeFileAtomic(file, JSON.stringify(out, null, 2));
  }
}
