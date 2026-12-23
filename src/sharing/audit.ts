import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import type { ExportStore } from "../export-store.js";
import type { ExportedBlock } from "../notion/model.js";
import { normalizeNotionId } from "../notion/ids.js";
import { type ConnectPlan, hasBot, integrationOf } from "./connect.js";
import type { NotionRecord, RecordSource } from "./records.js";

/**
 * `n2c connect --content-search <csv>`: the pages the export lacks, found by comparing it with
 * the admin content search's CSV export (Settings → Content search → download), which lists
 * every page of the workspace, those nobody shared with the logged-in user included.
 *
 * `connect` alone only looks below the pages it already has, so a page shared with a few people
 * at the top of a teamspace, or one inside a page the login cannot read, stays out of sight.
 * The CSV is the inventory to check completeness against.
 *
 * CSV columns relied on (seen in an export of 2026-12-23): `ID` (dashed UUID), `Teamspace` (the
 * teamspace name, `N/A` for private pages), `Page status` (`Active`, `In Trash`).
 */

export interface ContentSearchRow {
  id: string;
  teamspace: string;
}

/** The active pages of the given teamspaces (names compared without regard to case). */
export function parseContentSearchCsv(text: string, teamspaces: readonly string[]): ContentSearchRow[] {
  const rows = parse(text, { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true }) as Array<Record<string, string>>;
  if (rows.length && !("ID" in rows[0]! && "Teamspace" in rows[0]!)) {
    throw new Error(`the CSV has no "ID" and "Teamspace" columns: is it the admin content search export? (columns: ${Object.keys(rows[0]!).join(", ")})`);
  }
  const want = new Set(teamspaces.map((t) => t.trim().toLowerCase()));
  const out: ContentSearchRow[] = [];
  for (const r of rows) {
    const status = (r["Page status"] ?? "Active").trim();
    if (status && status.toLowerCase() !== "active") continue;
    const teamspace = (r.Teamspace ?? "").trim();
    if (!want.has(teamspace.toLowerCase())) continue;
    const id = normalizeNotionId((r.ID ?? "").trim());
    if (id) out.push({ id, teamspace });
  }
  return out;
}

export async function readContentSearchCsv(path: string, teamspaces: readonly string[]): Promise<ContentSearchRow[]> {
  if (path.toLowerCase().endsWith(".zip")) throw new Error(`${path}: unzip the content search download first and pass the .csv inside`);
  return parseContentSearchCsv(await readFile(path, "utf8"), teamspaces);
}

/**
 * Why a page of the content search is not in the export.
 * - `removed`: outside the roots now, and the export had it or a page above it (`export --update`
 *   moved that to notion/removed/: taken out of the roots, or no longer shared): left as it is.
 *   Under an exported page or a configured root it is checked like any other page instead.
 * - `template`: a database template, or inside one (the API does not return templates).
 * - `deleted`: it or a page above it is deleted (the content search still lists it).
 * - `detached`: a block above it is no longer in its parent's content, so no page shows it.
 * - `in-body`: AI meeting notes inside an exported page; migrated as part of that page's body.
 * - `linked-view`: a view of a database the export has; pages show that database.
 * - `inherits`: under an exported page and shared like it: new or moved in since the export;
 *   `export --update` reads its exported ancestor again.
 * - `hidden`: the login reads it; its own sharing leaves the integration out. A target.
 * - `top-level`: at the top of a teamspace, above any exported page: a target and a new root.
 * - `unreadable`: the login cannot read it (shared with a few people only). A target for `--admin`.
 * - `under-target`: below another target or an unreadable page: it follows that one's sharing.
 */
export type MissingKind =
  | "removed"
  | "template"
  | "deleted"
  | "detached"
  | "in-body"
  | "linked-view"
  | "inherits"
  | "hidden"
  | "top-level"
  | "unreadable"
  | "under-target";

export interface MissingPage {
  id: string;
  teamspace: string;
  kind: MissingKind;
  type?: string;
  /** Nearest exported page or database above it (refreshed by `export --update`). */
  exportedAncestor?: string;
  /** The topmost target above or at it, for `under-target`. */
  target?: string;
  /** Title of a page or database the login reads (for the log). */
  title?: string;
  /** The integration is on it already (shared by hand since the export). */
  connected?: boolean;
}

export interface Known {
  /** Exported pages and databases, linked views included. */
  has(id: string): boolean;
  /** The exported page a block id sits in (blocks of exported bodies), if any. */
  pageOfBlock(id: string): string | undefined;
  /** Data source (collection) ids of the exported databases. */
  hasDataSource(id: string): boolean;
  /** Objects `export --update` moved to notion/removed/. */
  removed(id: string): boolean;
  /** A root of the config (`notion.rootIds`): what lies below it is to be migrated. */
  isRoot?(id: string): boolean;
}

const MAX_DEPTH = 64;
const readable = (r: NotionRecord | undefined): r is NotionRecord => !!r && typeof r.value.type === "string" || (!!r && r.table === "collection" && !!r.value.parent_id);
const restricted = (r: NotionRecord) => ((r.value.permissions as Array<{ type?: string }> | undefined) ?? []).some((p) => p?.type === "restricted_permission");
const contentOf = (r: NotionRecord) => ((r.value.content as string[] | undefined) ?? []).map(normalizeNotionId);
const parentOf = (r: NotionRecord): { table: string; id: string } | undefined => {
  const t = r.value.parent_table;
  const p = r.value.parent_id;
  return typeof t === "string" && typeof p === "string" ? { table: t, id: normalizeNotionId(p) } : undefined;
};

type Step = { table: "block" | "collection"; id: string; rec: NotionRecord | undefined };

/**
 * Sorts the content search rows the export lacks by why they are missing. Reads each one and the
 * blocks above it through the logged-in Notion web app (records only, no page content), up to the
 * nearest exported page or the top of the teamspace.
 */
export async function findMissing(rows: readonly ContentSearchRow[], known: Known, source: RecordSource): Promise<MissingPage[]> {
  const cache = new Map<string, NotionRecord | undefined>();
  const key = (table: string, id: string) => `${table}:${id}`;
  const load = async (pointers: Array<{ table: "block" | "collection"; id: string }>) => {
    const todo = pointers.filter((p) => !cache.has(key(p.table, p.id)));
    if (!todo.length) return;
    const got = await source.fetch(todo);
    const byKey = new Map(got.map((r) => [key(r.table, r.id), r]));
    for (const p of todo) cache.set(key(p.table, p.id), byKey.get(key(p.table, p.id)));
  };

  const missing = rows.filter((r) => !known.has(r.id) && !known.pageOfBlock(r.id));

  // The chain of records above each page, read level by level for all of them at once, up to an
  // exported page or block (readable to the login or not), a record the login cannot read, or
  // the top of the teamspace.
  const chains = new Map<string, Step[]>(missing.map((r) => [r.id, [{ table: "block", id: r.id, rec: undefined }]]));
  const isAnchor = (chain: Step[], s: Step) => chain.length > 1 && s.table === "block" && (known.has(s.id) || !!known.pageOfBlock(s.id));
  const open = new Set(missing.map((r) => r.id));
  for (let depth = 0; open.size && depth < MAX_DEPTH; depth++) {
    // Exported ones are read too (their content tells whether the block below is still shown).
    await load([...open].map((id) => chains.get(id)!.at(-1)!));
    for (const id of [...open]) {
      const chain = chains.get(id)!;
      const last = chain.at(-1)!;
      last.rec = cache.get(key(last.table, last.id));
      if (isAnchor(chain, last)) {
        open.delete(id);
        continue;
      }
      const up = readable(last.rec) ? parentOf(last.rec) : undefined;
      if (!up || (up.table !== "block" && up.table !== "collection") || chain.some((s) => s.table === up.table && s.id === up.id)) open.delete(id);
      else chain.push({ table: up.table as "block" | "collection", id: up.id, rec: undefined });
    }
  }

  const out = new Map(missing.map((r) => [r.id, classify(r, chains.get(r.id)!, known)]));

  // A page follows the nearest page above it with sharing of its own. When that one gets the
  // connection, so does the page; when it does not (a column, or a page the CSV does not list),
  // the page itself is the target.
  const targets = new Set([...out.values()].filter((m) => TARGET_KINDS.has(m.kind)).map((m) => m.id));
  const extra = new Map<string, MissingPage>();
  for (const m of [...out.values()]) {
    if (m.kind !== "under-target" || targets.has(m.target!) || extra.has(m.target!)) continue;
    // A page or database with sharing of its own that the CSV does not list: it is the target.
    const step = chains.get(m.id)!.find((s) => s.id === m.target);
    if (step?.table === "block" && readable(step.rec) && OBJECT_TYPES.has(String(step.rec.value.type)) && restricted(step.rec)) {
      extra.set(step.id, { id: step.id, teamspace: m.teamspace, kind: "hidden", type: String(step.rec.value.type), exportedAncestor: m.exportedAncestor });
      continue;
    }
    // A column, or a page the login cannot read and the CSV does not list: connect the page itself.
    out.set(m.id, { ...m, kind: "hidden", target: undefined });
  }
  return [...rows.filter((r) => out.has(r.id)).map((r) => out.get(r.id)!), ...extra.values()];
}

/** Block types that are pages or databases in their own right. */
const OBJECT_TYPES = new Set(["page", "collection_view_page", "collection_view"]);

/** Kinds that get the connection. */
export const TARGET_KINDS: ReadonlySet<MissingKind> = new Set(["hidden", "top-level", "unreadable"]);

function classify(row: ContentSearchRow, chain: Step[], known: Known): MissingPage {
  const base = { id: row.id, teamspace: row.teamspace };
  const self = chain[0]!.rec;
  // Its place is unknown: a target of its own, whether export --update took it out or not
  // (it may have lost its sharing since).
  if (!readable(self)) return { ...base, kind: "unreadable" };
  const type = String(self.value.type);
  const last = chain.at(-1)!;
  const anchored = chain.length > 1 && last.table === "block" && (known.has(last.id) || !!known.pageOfBlock(last.id));
  const exportedAncestor = anchored ? (known.has(last.id) ? last.id : known.pageOfBlock(last.id)) : undefined;
  const above = anchored ? chain.slice(0, -1) : chain;
  const recs = above.map((s) => s.rec).filter(readable);
  // Outside the roots now, and the export had it or a page above it: export --update took it out
  // (taken out of the roots on purpose, or no longer shared there). Under an exported page it
  // belongs to the migration, so it is checked like any other page below.
  if (!anchored && chain.some((s) => s.table === "block" && known.removed(s.id)) && !chain.some((s) => s.table === "block" && known.isRoot?.(s.id))) {
    return { ...base, type, kind: "removed" };
  }
  if (recs.some((r) => r.value.is_template === true)) return { ...base, type, kind: "template" };
  if (recs.some((r) => r.value.alive === false)) return { ...base, type, kind: "deleted" };
  // Each block must still be in its parent block's content (a page shows only what is there).
  for (let i = 0; i + 1 < chain.length; i++) {
    const child = chain[i]!;
    const parent = chain[i + 1]!;
    if (child.table !== "block" || parent.table !== "block" || !readable(parent.rec)) continue;
    if (!contentOf(parent.rec).includes(child.id)) return { ...base, type, kind: "detached" };
  }
  if ((type === "collection_view" || type === "collection_view_page") && typeof self.value.collection_id === "string" && known.hasDataSource(normalizeNotionId(self.value.collection_id))) {
    return { ...base, type, kind: "linked-view" };
  }
  if (anchored && (type === "meeting_note_page" || type === "transcription") && chain.length === 2) return { ...base, type, kind: "in-body", exportedAncestor };
  // Its own sharing leaves out the connection of anything above: a target, wherever it is.
  const topOfTeamspace = !anchored && readable(last.rec) && chain.length > 0 && last.id === row.id;
  if (topOfTeamspace) return { ...base, type, kind: "top-level" };
  if (restricted(self)) return { ...base, type, kind: "hidden", exportedAncestor };
  // It inherits: from the nearest page above with sharing of its own, a page the login cannot
  // read, or (no exported page above) the topmost page of its teamspace.
  for (const s of above.slice(1)) {
    if (s.table !== "block") continue;
    if (!readable(s.rec) || restricted(s.rec)) return { ...base, type, kind: "under-target", target: s.id, exportedAncestor };
  }
  if (!anchored) {
    const topmost = above.filter((s) => s.table === "block" && readable(s.rec)).at(-1)!;
    return { ...base, type, kind: "under-target", target: topmost.id };
  }
  return { ...base, type, kind: "inherits", exportedAncestor };
}

/** Ids of the objects `export --update` moved to notion/removed/. */
export async function removedExportIds(notionRoot: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const dir of ["pages", "databases"]) {
    const files = await readdir(join(notionRoot, "removed", dir)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [] as string[];
      throw e;
    });
    for (const f of files) if (f.endsWith(".json")) out.add(normalizeNotionId(f.slice(0, -5)));
  }
  return out;
}

/** What the export holds, as `findMissing` asks it. */
export function knownFromStore(store: ExportStore, removed: ReadonlySet<string>, rootIds: readonly string[] = []): Known {
  const roots = new Set(rootIds.map(normalizeNotionId));
  const has = (id: string) => store.has(id) || store.linkedViews.has(id) || store.splits.has(id);
  // Blocks of exported bodies, without the stubs of child pages and databases: those are
  // exported only if they have a file of their own.
  const blocks = new Map<string, string>();
  const walk = (pageId: string, bs: ExportedBlock[] = []) => {
    for (const b of bs) {
      if (!OBJECT_BLOCKS.has(b.type)) blocks.set(normalizeNotionId(b.id), pageId);
      walk(pageId, b._children);
    }
  };
  for (const p of store.pages.values()) walk(p.id, p.blocks);
  return {
    has,
    pageOfBlock: (id) => blocks.get(id),
    hasDataSource: (id) => store.dataSourceToDb.has(id),
    // A file left in removed/ for an object exported again since does not count.
    removed: (id) => removed.has(id) && !has(id),
    isRoot: (id) => roots.has(id),
  };
}

const OBJECT_BLOCKS = new Set(["child_page", "child_database", "link_to_page"]);

/**
 * The `connect` plan from the content search: the integration (from the roots, as `connect`
 * finds it) and the topmost missing pages that need it. Everything missing is returned too.
 */
export async function planFromContentSearch(opts: {
  store: ExportStore;
  source: RecordSource;
  rootIds: string[];
  rows: readonly ContentSearchRow[];
  removed: ReadonlySet<string>;
  botId?: string;
}): Promise<{ plan: ConnectPlan; missing: MissingPage[] }> {
  // Roots the login cannot read (added with --admin) carry no sharing to learn the integration from.
  const roots = (await opts.source.fetch(opts.rootIds.map((id) => ({ table: "block" as const, id: normalizeNotionId(id) })))).filter((r) => typeof r.value.type === "string");
  if (!roots.length) throw new Error("none of the roots can be read with your login in Notion");
  const { botId, role } = integrationOf(roots, opts.botId);
  const workspaceId = roots.map((r) => r.value.space_id).find((x): x is string => typeof x === "string");
  const missing = await findMissing(opts.rows, knownFromStore(opts.store, opts.removed, opts.rootIds), opts.source);
  const targets = missing.filter((m) => TARGET_KINDS.has(m.kind));
  const records = new Map((await opts.source.fetch(targets.filter((t) => t.kind !== "unreadable").map((t) => ({ table: "block" as const, id: t.id })))).map((r) => [r.id, r]));
  for (const t of targets) {
    const rec = records.get(t.id);
    if (!rec) continue;
    t.connected = hasBot(rec, botId);
    t.title = titleOf(rec);
  }
  return {
    missing,
    plan: {
      botId,
      role,
      targets: targets.map((t) => ({
        id: t.id,
        type: t.type ?? "unknown",
        title: t.kind === "unreadable" ? "(cannot be read with your login)" : t.title || "Untitled",
        spaceId: (records.get(t.id)?.value.space_id as string | undefined) ?? workspaceId,
        exportedParent: t.exportedAncestor ?? "",
        reason: t.kind === "unreadable" ? "unreadable" : t.kind === "top-level" ? "top-level" : "hidden",
        connected: !!t.connected,
      })),
    },
  };
}

function titleOf(r: NotionRecord): string {
  const t = (r.value.properties as { title?: unknown } | undefined)?.title;
  return Array.isArray(t) ? t.map((x) => (Array.isArray(x) ? String(x[0] ?? "") : "")).join("") : "";
}

/** What each kind means for the run (the log line after the count). */
export const MISSING_KIND_NOTES: Record<string, string> = {
  removed: "taken out by export --update (no longer under the roots or shared); left out",
  template: "database templates (the API does not return them); left out",
  deleted: "deleted in Notion (or below a deleted page); left out",
  detached: "no longer in their parent's content, so no page shows them; left out",
  "in-body": "AI meeting notes, migrated in their page's body",
  "linked-view": "views of a database the export has; left out",
  inherits: "new or moved in since the export; export --update reads their exported ancestor again",
  hidden: "their own sharing leaves the integration out: added with --apply",
  "top-level": "at the top of a teamspace and not a root: added with --apply, then to notion.rootIds",
  unreadable: "your login cannot read them: added with --apply --admin",
  "under-target": "below one of the pages above; follow it",
};

/** A page's or database's parent, asked with the integration's token (after it was added). */
export async function parentViaApi(
  notion: { pages: { retrieve(a: { page_id: string }): Promise<unknown> }; databases: { retrieve(a: { database_id: string }): Promise<unknown> } },
  id: string,
): Promise<{ type: "workspace" | "page" | "block" | "database"; id: string } | undefined> {
  let obj: unknown;
  try {
    obj = await notion.pages.retrieve({ page_id: id });
  } catch {
    obj = await notion.databases.retrieve({ database_id: id });
  }
  const p = (obj as { parent?: Record<string, unknown> }).parent;
  if (!p) return undefined;
  switch (p.type) {
    case "workspace":
      return { type: "workspace", id: "" };
    case "page_id":
      return { type: "page", id: normalizeNotionId(String(p.page_id)) };
    case "block_id":
      return { type: "block", id: normalizeNotionId(String(p.block_id)) };
    case "database_id":
    case "data_source_id":
      return { type: "database", id: normalizeNotionId(String(p.database_id ?? p.data_source_id)) };
    default:
      return undefined;
  }
}
