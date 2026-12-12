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
  /** The exported page whose body will list the object once it is shared (re-read by export). */
  exportedParent: string;
  /**
   * hidden: its own sharing, in an exported page; restricted-inside: its own sharing, inside a
   * hidden one; not-exported: inherits the connection, only created after the export.
   */
  reason: "hidden" | "restricted-inside" | "not-exported";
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
  const roots = await source.fetch(opts.rootIds.map((id) => ({ table: "block", id: normalizeNotionId(id) })));
  if (roots.length !== opts.rootIds.length) throw new Error(`only ${roots.length} of ${opts.rootIds.length} roots could be read in Notion`);
  const { botId, role } = integrationOf(roots, opts.botId);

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
  let level = (await source.fetch([...hiddenIds.keys()].map((id) => ({ table: "block", id })))).filter(alive).map((rec) => ({ rec, parent: hiddenIds.get(rec.id)!, top: true }));
  while (level.length) {
    const next: Array<{ id: string; parent: string }> = [];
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
            spaceId: typeof rec.value.space_id === "string" ? rec.value.space_id : undefined,
            exportedParent: parent,
            reason: !own ? "not-exported" : top ? "hidden" : "restricted-inside",
            connected: hasBot(rec, botId),
            collectionId: typeof rec.value.collection_id === "string" ? rec.value.collection_id : undefined,
          });
        }
      }
      for (const c of contentOf(rec)) if (!visited.has(c)) next.push({ id: c, parent });
    }
    const parentOf = new Map(next.map((n) => [n.id, n.parent]));
    level = (await source.fetch([...parentOf.keys()].map((id) => ({ table: "block", id })))).filter(alive).map((rec) => ({ rec, parent: parentOf.get(rec.id)!, top: false }));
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
 */
export function connectTransaction(t: { id: string; spaceId: string }, botId: string, role: unknown, newId: () => string) {
  return {
    requestId: newId(),
    transactions: [
      {
        id: newId(),
        spaceId: t.spaceId,
        debug: { userAction: "n2c.connect" },
        operations: [
          {
            pointer: { table: "block", id: t.id, spaceId: t.spaceId },
            path: ["permissions"],
            command: "setPermissionItem",
            args: { type: "bot_permission", bot_id: botId, parent_id: t.spaceId, parent_table: "space", role },
          },
        ],
      },
    ],
  };
}

export { hasBot };
