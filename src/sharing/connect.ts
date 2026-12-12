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
  /** Why it was chosen. */
  reason: "hidden" | "restricted-inside";
  /** Already has the integration (shared earlier, not exported yet). */
  connected: boolean;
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
 * The integration to add, taken from the roots: the bot every root is shared with, and the role
 * it has there. `botId` picks one when the roots carry several.
 */
export function integrationOf(roots: NotionRecord[], botId?: string): { botId: string; role: unknown } {
  const perRoot = roots.map((r) => permissionsOf(r).filter((p) => p.type === "bot_permission" && p.bot_id));
  const ids = perRoot.map((ps) => new Set(ps.map((p) => normalizeNotionId(p.bot_id!))));
  const common = ids.length ? [...ids[0]!].filter((id) => ids.every((s) => s.has(id))) : [];
  const want = botId ? normalizeNotionId(botId) : undefined;
  const chosen = want ? common.find((id) => id === want) : common.length === 1 ? common[0] : undefined;
  if (!chosen) {
    if (want) throw new Error(`the integration ${want} is not shared with every root (shared with all: ${common.join(", ") || "none"})`);
    throw new Error(
      common.length
        ? `the roots are shared with several integrations (${common.join(", ")}): choose one with --bot`
        : "no integration is shared with every root; is notion.rootIds right?",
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

  const targets: ConnectTarget[] = [];
  const hidden = (await source.fetch([...hiddenIds.keys()].map((id) => ({ table: "block", id })))).filter(alive);
  // Inside each hidden object: descendants whose sharing does not inherit from it.
  const queue: Array<{ rec: NotionRecord; parent: string; reason: ConnectTarget["reason"] }> = [];
  for (const rec of hidden) if (OBJECT_TYPES.has(String(rec.value.type))) queue.push({ rec, parent: hiddenIds.get(rec.id)!, reason: "hidden" });
  const visited = new Set<string>();
  while (queue.length) {
    const { rec, parent, reason } = queue.shift()!;
    if (visited.has(rec.id)) continue;
    visited.add(rec.id);
    if (OBJECT_TYPES.has(String(rec.value.type)) && (reason === "hidden" || isRestricted(rec))) {
      targets.push({
        id: rec.id,
        type: String(rec.value.type),
        title: await titleOf(source, rec),
        spaceId: typeof rec.value.space_id === "string" ? rec.value.space_id : undefined,
        exportedParent: parent,
        reason,
        connected: hasBot(rec, botId),
      });
    }
    const children = (await source.fetch(contentOf(rec).filter((c) => !visited.has(c)).map((id) => ({ table: "block", id })))).filter(alive);
    for (const c of children) queue.push({ rec: c, parent, reason: "restricted-inside" });
  }
  return { botId, role, targets };
}

async function titleOf(source: RecordSource, rec: NotionRecord): Promise<string> {
  const own = titleText((rec.value.properties as { title?: unknown } | undefined)?.title);
  if (own) return own;
  const collectionId = rec.value.collection_id;
  if (typeof collectionId !== "string") return "Untitled";
  const [c] = await source.fetch([{ table: "collection", id: collectionId }]);
  return titleText(c?.value.name) || "Untitled";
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
