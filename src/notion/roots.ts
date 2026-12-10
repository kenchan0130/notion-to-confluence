import { type Client, iteratePaginatedAPI } from "@notionhq/client";
import { plainText } from "./model.js";
import type { RichText } from "./model.js";

export interface TopLevelObject {
  id: string;
  kind: "page" | "database";
  title: string;
  url?: string;
}

type Parent = { type?: string; database_id?: string };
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

/**
 * The top-level pages and databases among what is shared with the integration: those whose
 * parent is the workspace. Pages at the top of a teamspace (its sidebar) have a workspace
 * parent in the API too. TODO(verify): checked against the API reference, not yet on a live
 * teamspace.
 */
export async function listTopLevel(notion: Client): Promise<TopLevelObject[]> {
  const out: TopLevelObject[] = [];
  const seenDb = new Set<string>();
  for await (const r of iteratePaginatedAPI(notion.search, {}) as AsyncIterable<SearchResult>) {
    if (r.in_trash || r.archived) continue;
    if (r.object === "page") {
      if (r.parent?.type !== "workspace") continue;
      const titleProp = Object.values(r.properties ?? {}).find((p) => p.type === "title");
      out.push({ id: r.id, kind: "page", title: plainText(titleProp?.title ?? []) || "Untitled", ...(r.url ? { url: r.url } : {}) });
    } else if (r.object === "data_source") {
      // A data source's parent is its database; the database's parent says where it lives.
      const dbId = r.parent?.type === "database_id" ? r.parent.database_id : undefined;
      if (!dbId || seenDb.has(dbId)) continue;
      seenDb.add(dbId);
      const db = (await notion.databases.retrieve({ database_id: dbId })) as unknown as SearchResult;
      if (db.parent?.type !== "workspace" || db.in_trash || db.archived) continue;
      out.push({ id: db.id, kind: "database", title: plainText(db.title ?? []) || "Untitled", ...(db.url ? { url: db.url } : {}) });
    }
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}
