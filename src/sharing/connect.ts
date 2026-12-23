import { APIResponseError, type Client } from "@notionhq/client";
import { normalizeNotionId } from "../notion/ids.js";
import type { ExportStore } from "../export-store.js";
import type { ExportedBlock } from "../notion/model.js";
import type { NotionRecord, RecordSource } from "./records.js";

/**
 * `n2c connect`: finds the pages and databases under the migration roots that the integration
 * cannot see, and adds the integration to them through the Notion web app's own transaction API.
 *
 * The public API leaves such objects out without an error: a page whose sharing does not
 * inherit from its parent (Notion marks it with a `restricted_permission` item) does not get the
 * connection added to a root. The logged-in user can still read their records, so they are found
 * by comparing each exported page's `content` with the export.
 *
 * A page shared so narrowly that the logged-in user cannot read it either comes back as an empty
 * record: it is listed as `unreadable`, and only `--admin` (a Workspace Owner acting from the
 * admin content search) can add the integration to it.
 *
 * Rows of a database with their own permissions are not covered: they are not in any `content`.
 */

/** Block types that are pages or databases in their own right. */
const OBJECT_TYPES = new Set(["page", "collection_view_page", "collection_view"]);

export interface PermissionItem {
  type?: string;
  bot_id?: string;
  role?: unknown;
  [k: string]: unknown;
}

export interface ConnectTarget {
  id: string;
  type: string;
  title: string;
  spaceId?: string;
  /**
   * The exported page whose body will list the object once it is shared (re-read by export);
   * empty when it is not known (a page the login cannot read, or one at the top of a teamspace).
   */
  exportedParent: string;
  /**
   * hidden: its own sharing, in an exported page; restricted-inside: its own sharing, inside a
   * hidden one; not-exported: inherits the connection, only created after the export;
   * unreadable: the logged-in user cannot read it (type and title unknown; needs `--admin`);
   * top-level: at the top of a teamspace and not a root (found with `--content-search`).
   */
  reason: "hidden" | "restricted-inside" | "not-exported" | "unreadable" | "top-level";
  /** Has the integration in its own sharing already (shared earlier, not exported yet). */
  connected: boolean;
  collectionId?: string;
}

export interface ConnectPlan {
  botId: string;
  role: unknown;
  targets: ConnectTarget[];
}

const permissionsOf = (r: NotionRecord | undefined) => ((r?.value.permissions as PermissionItem[] | undefined) ?? []).filter((p) => p && typeof p === "object");
const hasBot = (r: NotionRecord | undefined, botId: string) => permissionsOf(r).some((p) => p.type === "bot_permission" && p.bot_id && normalizeNotionId(p.bot_id) === botId);
const isRestricted = (r: NotionRecord | undefined) => permissionsOf(r).some((p) => p.type === "restricted_permission");
const contentOf = (r: NotionRecord | undefined) => ((r?.value.content as string[] | undefined) ?? []).map(normalizeNotionId);
const alive = (r: NotionRecord) => r.value.alive !== false;
/** A record the user may read has a type; one they may not comes back empty or not at all. */
const readable = (r: NotionRecord | undefined): r is NotionRecord => !!r && typeof r.value.type === "string";

/** Plain text of a record title (`[["text", …], …]`). */
function titleText(t: unknown): string {
  return Array.isArray(t) ? t.map((x) => (Array.isArray(x) ? String(x[0] ?? "") : "")).join("") : "";
}

/**
 * The integration to add, taken from the roots: the bot every root shared directly is shared
 * with, and the role it has there. A root that inherits the connection (a row of a shared
 * database, a page under a shared one) has no bot of its own and is left out. `botId` picks one
 * when the roots carry several.
 */
export function integrationOf(roots: NotionRecord[], botId?: string): { botId: string; role: unknown } {
  const perRoot = roots.map((r) => permissionsOf(r).filter((p) => p.type === "bot_permission" && p.bot_id)).filter((ps) => ps.length);
  const ids = perRoot.map((ps) => new Set(ps.map((p) => normalizeNotionId(p.bot_id!))));
  const common = ids.length ? [...ids[0]!].filter((id) => ids.every((s) => s.has(id))) : [];
  const want = botId ? normalizeNotionId(botId) : undefined;
  const chosen = want ? common.find((id) => id === want) : common.length === 1 ? common[0] : undefined;
  if (!chosen) {
    if (want) throw new Error(`the integration ${want} is not shared with every root shared directly (shared with all: ${common.join(", ") || "none"})`);
    throw new Error(
      common.length
        ? `the roots are shared with several integrations (${common.join(", ")}): choose one with --bot`
        : perRoot.length
          ? "no integration is shared with every root shared directly; choose one with --bot"
          : "no root is shared with an integration directly; is notion.rootIds right?",
    );
  }
  const role = perRoot[0]!.find((p) => normalizeNotionId(p.bot_id!) === chosen)!.role;
  return { botId: chosen, role };
}

/** Ids of every block in an exported body, nested ones included, and those that have children. */
function blockIds(blocks: ExportedBlock[] = [], out: Map<string, string>, containers: Set<string>, pageId: string) {
  for (const b of blocks) {
    const id = normalizeNotionId(b.id);
    out.set(id, pageId);
    if (b.has_children || b._children?.length) containers.add(id);
    if (b._children) blockIds(b._children, out, containers, pageId);
  }
}

export async function planConnections(opts: {
  store: ExportStore;
  source: RecordSource;
  rootIds: string[];
  botId?: string;
  log?: (m: string) => void;
}): Promise<ConnectPlan> {
  const { store, source } = opts;
  const log = opts.log ?? (() => undefined);
  // A root the login cannot read (connected with --admin) is still walked from the export below;
  // it only cannot tell the integration.
  const roots = (await source.fetch(opts.rootIds.map((id) => ({ table: "block" as const, id: normalizeNotionId(id) })))).filter(readable);
  if (!roots.length) throw new Error("none of the roots can be read with your login in Notion");
  if (roots.length !== opts.rootIds.length) log(`connect: ${opts.rootIds.length - roots.length} of ${opts.rootIds.length} roots cannot be read with your login (shared with a few people); the integration is taken from the others`);
  const { botId, role } = integrationOf(roots, opts.botId);
  const workspaceId = roots.map((r) => r.value.space_id).find((x): x is string => typeof x === "string");

  // Everything the export holds, and for each block the exported page it sits in.
  const known = new Set<string>([...store.pages.keys(), ...store.databases.keys()].map(normalizeNotionId));
  const pageOfBlock = new Map<string, string>();
  // Containers to read: every exported page, and every exported block that has children.
  const containerSet = new Set<string>();
  for (const [rawId, p] of store.pages) {
    const id = normalizeNotionId(rawId);
    pageOfBlock.set(id, id);
    containerSet.add(id);
    blockIds(p.blocks, pageOfBlock, containerSet, id);
  }
  // A child page is also a block of its parent, under the same id, so the walk above may have put
  // it in the parent. What it holds is in the page itself: the next export has to read that one.
  for (const rawId of store.pages.keys()) pageOfBlock.set(normalizeNotionId(rawId), normalizeNotionId(rawId));
  for (const id of pageOfBlock.keys()) known.add(id);
  const containers = [...containerSet];
  log(`connect: reading ${containers.length} exported pages and blocks in Notion…`);
  const records = await source.fetch(containers.map((id) => ({ table: "block", id })));
  const hiddenIds = new Map<string, string>(); // hidden id → exported page holding it
  for (const r of records) for (const c of contentOf(r)) if (!known.has(c)) hiddenIds.set(c, pageOfBlock.get(r.id) ?? r.id);

  // Walk what the export lacks, one level per request, from the blocks found above. A page or
  // database with its own sharing (restricted_permission) does not inherit the connection: it
  // is a target. One without it inherits from its parent and was only created since the export.
  const targets: ConnectTarget[] = [];
  const visited = new Set<string>();
  // Reads one level; an id the user cannot read becomes an `unreadable` target, as its sharing
  // is the reason (a page shared with a few people only, or one the admin cannot see either).
  const read = async (parentOf: Map<string, string>, top: boolean) => {
    const got = new Map((await source.fetch([...parentOf.keys()].map((id) => ({ table: "block" as const, id })))).map((r) => [r.id, r]));
    const out: Array<{ rec: NotionRecord; parent: string; top: boolean }> = [];
    for (const [id, parent] of parentOf) {
      const rec = got.get(id);
      if (readable(rec)) {
        if (alive(rec)) out.push({ rec, parent, top });
      } else if (!visited.has(id)) {
        visited.add(id);
        targets.push({ id, type: "unknown", title: "(cannot be read with your login)", spaceId: workspaceId, exportedParent: parent, reason: "unreadable", connected: false });
      }
    }
    return out;
  };
  let level = await read(hiddenIds, true);
  while (level.length) {
    const next = new Map<string, string>();
    for (const { rec, parent, top } of level) {
      if (visited.has(rec.id)) continue;
      visited.add(rec.id);
      if (OBJECT_TYPES.has(String(rec.value.type))) {
        const own = isRestricted(rec);
        if (own || top) {
          targets.push({
            id: rec.id,
            type: String(rec.value.type),
            title: titleText((rec.value.properties as { title?: unknown } | undefined)?.title),
            spaceId: typeof rec.value.space_id === "string" ? rec.value.space_id : workspaceId,
            exportedParent: parent,
            reason: !own ? "not-exported" : top ? "hidden" : "restricted-inside",
            connected: hasBot(rec, botId),
            collectionId: typeof rec.value.collection_id === "string" ? rec.value.collection_id : undefined,
          });
        }
      }
      for (const c of contentOf(rec)) if (!visited.has(c) && !next.has(c)) next.set(c, parent);
    }
    level = await read(next, false);
  }
  // Databases are named by their collection: read those in one go.
  const untitled = targets.filter((t) => !t.title && t.collectionId);
  const names = new Map((await source.fetch(untitled.map((t) => ({ table: "collection" as const, id: t.collectionId! })))).map((c) => [c.id, titleText(c.value.name)]));
  for (const t of targets) {
    t.title ||= (t.collectionId && names.get(normalizeNotionId(t.collectionId))) || "Untitled";
    delete t.collectionId;
  }
  return { botId, role, targets };
}

/**
 * The transaction the Notion web app sends when a connection is added from a page's menu
 * (recorded from the app, 2026-12-12), without its second operation, which only sets the page's
 * last edited time and person.
 *
 * `admin`: sent as the admin content search sends its permission changes (`inSudoMode`, recorded
 * 2026-12-13), which a Workspace Owner may do on pages they cannot read. Seen to add a connection
 * to such a page on 2026-12-13.
 *
 * `role: "none"` removes the integration again. TODO(verify): taken to work like the menu's
 * "Disconnect"; `connect --revert` checks the result through the API.
 */
export function connectTransaction(t: { id: string; spaceId: string }, botId: string, role: unknown, newId: () => string, admin = false) {
  return {
    requestId: newId(),
    transactions: [
      {
        id: newId(),
        spaceId: t.spaceId,
        debug: { userAction: role === "none" ? "n2c.connect.revert" : "n2c.connect" },
        operations: [
          {
            pointer: { table: "block", id: t.id, spaceId: t.spaceId },
            path: ["permissions"],
            command: "setPermissionItem",
            args: { type: "bot_permission", bot_id: botId, parent_id: t.spaceId, parent_table: "space", role },
          },
        ],
        ...(admin ? { inSudoMode: true } : {}),
      },
    ],
  };
}

export { hasBot };

/**
 * The exported pages and databases the logged-in user cannot read, topmost only (what lies
 * under one is left out: it follows that one's sharing). `sharing-report` cannot tell who they
 * are shared with; `connect --self` gives the user read access to them for that.
 */
export async function unreadableExported(store: ExportStore, source: RecordSource): Promise<Array<{ id: string; title: string; kind: string }>> {
  const objects = [...store.pages.values(), ...store.databases.values()];
  const got = new Map((await source.fetch(objects.map((o) => ({ table: "block" as const, id: normalizeNotionId(o.id) })))).map((r) => [r.id, r]));
  const unreadable = new Set(objects.map((o) => normalizeNotionId(o.id)).filter((id) => !readable(got.get(id))));
  return objects
    .filter((o) => unreadable.has(normalizeNotionId(o.id)) && !store.ancestors(o.id).some((a) => unreadable.has(normalizeNotionId(a))))
    .map((o) => ({ id: normalizeNotionId(o.id), title: o.title || "Untitled", kind: o.kind }));
}

/**
 * Gives a user access to a page, as the admin content search does when a Workspace Owner adds
 * someone (recorded 2026-12-13; the app also sends an `invite_id`, left out here). `role: "none"`
 * takes it away again. Both seen to work without `invite_id`, in admin mode on one workspace
 * (2026-12-14): giving it made the page readable to the login, taking it away unreadable again.
 */
export function userPermissionTransaction(t: { id: string; spaceId: string }, userId: string, role: "reader" | "none", newId: () => string) {
  return {
    requestId: newId(),
    transactions: [
      {
        id: newId(),
        spaceId: t.spaceId,
        debug: { userAction: role === "none" ? "n2c.connect.self.revert" : "n2c.connect.self" },
        operations: [{ pointer: { table: "block", id: t.id, spaceId: t.spaceId }, path: ["permissions"], command: "setPermissionItem", args: { type: "user_permission", role, user_id: userId } }],
        inSudoMode: true,
      },
    ],
  };
}

export { readable };

/**
 * What the integration can see of a page or database, asked through the public API with its
 * token: the only check for a page the logged-in user cannot read (admin mode). `trashed`: it
 * reads it, and the page or database is in the trash.
 */
export async function integrationAccess(notion: Pick<Client, "pages" | "databases">, id: string): Promise<"readable" | "trashed" | "none"> {
  const of = (o: unknown): "trashed" | "readable" => {
    const r = o as { in_trash?: boolean; archived?: boolean };
    return r.in_trash || r.archived ? "trashed" : "readable";
  };
  // Not shared with the integration: not found, or refused as restricted.
  const unseen = (e: unknown) => e instanceof APIResponseError && (e.code === "object_not_found" || e.code === "restricted_resource");
  try {
    return of(await notion.pages.retrieve({ page_id: id }));
  } catch (e) {
    // validation_error: the id is a database, not a page.
    if (!(unseen(e) || (e instanceof APIResponseError && e.code === "validation_error"))) throw e;
  }
  try {
    return of(await notion.databases.retrieve({ database_id: id }));
  } catch (e) {
    if (unseen(e)) return "none";
    throw e;
  }
}
