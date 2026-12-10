import { type Client, iteratePaginatedAPI } from "@notionhq/client";
import { plainText } from "./model.js";
import type { RichText } from "./model.js";
import { normalizeNotionId } from "./ids.js";

export interface RootObject {
  id: string;
  kind: "page" | "database";
  title: string;
  url?: string;
  /**
   * top-level: its parent is the workspace (a teamspace's sidebar counts).
   * parent-not-shared: shared on its own below a page or database the integration cannot see,
   * so nothing above it would reach it either.
   */
  reason: "top-level" | "parent-not-shared";
}

type Parent = { type?: string; page_id?: string; database_id?: string; data_source_id?: string };
type SearchResult = {
  object: string;
  id: string;
  url?: string;
  parent?: Parent;
  in_trash?: boolean;
  archived?: boolean;
  properties?: Record<string, { type?: string; title?: RichText[] }>;
  title?: RichText[];
};
type Found = { id: string; kind: "page" | "database"; title: string; url?: string; parent?: Parent };

/**
 * The roots of what is shared with the integration: pages and databases whose parent is the
 * workspace, and those whose parent the integration cannot see. Pages and databases at the top
 * of a teamspace have a workspace parent in the API (checked on a live teamspace 2026-12-10).
 * Objects below a block (a column, a toggle) cannot be placed without reading the block's page,
 * so they count as covered by that page.
 */
export async function listRoots(
  notion: Client,
  opts: { log?: (msg: string) => void } = {},
): Promise<{ roots: RootObject[]; warnings: string[] }> {
  const log = opts.log ?? (() => {});
  const warnings: string[] = [];
  const found: Found[] = [];
  const dbOfDataSource = new Map<string, string>();
  const dbIds = new Set<string>();
  let seen = 0;
  // Search has no filter for "top level", so every shared page is read once.
  for await (const r of iteratePaginatedAPI(notion.search, {}) as AsyncIterable<SearchResult>) {
    if (++seen % 100 === 0) log(`  read ${seen} shared pages and data sources`);
    if (r.in_trash || r.archived) continue;
    if (r.object === "page") {
      const titleProp = Object.values(r.properties ?? {}).find((p) => p.type === "title");
      found.push({ id: r.id, kind: "page", title: plainText(titleProp?.title ?? []) || "Untitled", ...(r.url ? { url: r.url } : {}), ...(r.parent ? { parent: r.parent } : {}) });
    } else if (r.object === "data_source" && r.parent?.type === "database_id" && r.parent.database_id) {
      dbOfDataSource.set(normalizeNotionId(r.id), normalizeNotionId(r.parent.database_id));
      dbIds.add(normalizeNotionId(r.parent.database_id));
    }
  }
  // A data source's parent is its database; the database's parent says where it lives.
  for (const dbId of dbIds) {
    try {
      const db = (await notion.databases.retrieve({ database_id: dbId })) as unknown as SearchResult;
      if (db.in_trash || db.archived) continue;
      found.push({ id: db.id, kind: "database", title: plainText(db.title ?? []) || "Untitled", ...(db.url ? { url: db.url } : {}), ...(db.parent ? { parent: db.parent } : {}) });
    } catch (e) {
      warnings.push(`could not read database ${dbId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const shared = new Set(found.map((f) => normalizeNotionId(f.id)));
  const visible = (id: string | undefined) => !!id && shared.has(normalizeNotionId(id));
  const roots: RootObject[] = [];
  for (const f of found) {
    const p = f.parent ?? {};
    let reason: RootObject["reason"] | undefined;
    if (p.type === "workspace") reason = "top-level";
    else if (p.type === "page_id") reason = visible(p.page_id) ? undefined : "parent-not-shared";
    else if (p.type === "database_id") reason = visible(p.database_id) ? undefined : "parent-not-shared";
    else if (p.type === "data_source_id") {
      const db = p.data_source_id ? dbOfDataSource.get(normalizeNotionId(p.data_source_id)) : undefined;
      reason = visible(db) ? undefined : "parent-not-shared";
    }
    if (reason) roots.push({ id: f.id, kind: f.kind, title: f.title, ...(f.url ? { url: f.url } : {}), reason });
  }
  roots.sort((a, b) => (a.reason === b.reason ? a.title.localeCompare(b.title) : a.reason === "top-level" ? -1 : 1));
  return { roots, warnings };
}
