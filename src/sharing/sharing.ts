import { normalizeNotionId } from "../notion/ids.js";
import type { NotionRecord, RecordPointer, RecordSource, RecordTable } from "./records.js";

/**
 * Who a Notion page or database is shared with, read from block records.
 *
 * TODO(verify) — record fields assumed from the Notion web app, to check against `--dump`:
 *  - block.permissions: [{ type, role, user_id?, group_id?, bot_id?, team_id? }], with type one of
 *    user_permission, group_permission, space_permission, public_permission, bot_permission,
 *    team_permission; role a string (editor, read_and_write, comment_only, reader, none) or an object.
 *    Seen in a dump (2026-12-08): integrations as bot_permission with an object role; teamspace
 *    records carry their own permissions (explicit_team_permission, explicit_team_owner_permission,
 *    space_permission when open to the workspace);
 *  - a block without `permissions` inherits from its parent (block.parent_id / parent_table:
 *    block, collection, team or space); a database row's parent is its collection, whose parent_id
 *    is the database block;
 *  - space.permission_groups: [{ id, name }] for group names, team.name for teamspace names,
 *    notion_user.name / email for people.
 */

export type PrincipalKind = "user" | "group" | "teamspace" | "workspace" | "public" | "bot" | "unknown";

export interface Principal {
  kind: PrincipalKind;
  /** Notion id of the user, group, teamspace or bot; the permission type for "unknown". */
  id?: string;
  /** Display name, when the records give one. */
  name?: string;
  email?: string;
  role: string;
}

export interface Sharing {
  /** The block whose permissions apply (the object itself, or the ancestor it inherits from). */
  from?: string;
  principals: Principal[];
  /** Why nothing was found, when principals is empty. */
  note?: string;
}

const roleText = (role: unknown) => (typeof role === "string" ? role : role === undefined ? "unknown" : JSON.stringify(role));

export function parsePermission(p: Record<string, unknown>): Principal {
  const role = roleText(p.role);
  const id = (k: string) => (typeof p[k] === "string" ? normalizeNotionId(p[k] as string) : undefined);
  switch (p.type) {
    case "user_permission":
      return { kind: "user", id: id("user_id"), role };
    case "group_permission":
      return { kind: "group", id: id("group_id"), role };
    case "team_permission":
      return { kind: "teamspace", id: id("team_id"), role };
    // On a teamspace record (seen in a dump, 2026-12-08): its members and its owners.
    case "explicit_team_permission":
      return { kind: "teamspace", id: id("team_id"), role };
    case "explicit_team_owner_permission":
      return { kind: "teamspace", id: id("team_id"), role: `${role} (owners)` };
    case "space_permission":
      return { kind: "workspace", role };
    case "public_permission":
      return { kind: "public", role };
    case "bot_permission":
      return { kind: "bot", id: id("bot_id"), role };
    default:
      return { kind: "unknown", id: String(p.type ?? "?"), role };
  }
}

/** All records read so far, by table and id. */
export class RecordCache {
  private readonly map = new Map<string, Record<string, unknown>>();

  add(records: NotionRecord[]) {
    for (const r of records) this.map.set(`${r.table}:${r.id}`, r.value);
  }

  get(table: RecordTable, id: string): Record<string, unknown> | undefined {
    return this.map.get(`${table}:${normalizeNotionId(id)}`);
  }

  has(p: RecordPointer) {
    return this.map.has(`${p.table}:${normalizeNotionId(p.id)}`);
  }
}

const parentPointer = (v: Record<string, unknown>): RecordPointer | undefined => {
  const id = v.parent_id;
  const t = v.parent_table;
  if (typeof id !== "string") return undefined;
  if (t === "block" || t === "collection" || t === "team" || t === "space") return { table: t, id };
  return undefined;
};

/**
 * Reads the blocks of `ids` and every ancestor needed to resolve inherited permissions, plus
 * the users, groups (space) and teamspaces they name. Level by level, so the number of requests
 * grows with the tree depth, not the number of pages.
 */
export async function loadSharingRecords(source: RecordSource, ids: string[], cache = new RecordCache(), maxDepth = 64): Promise<RecordCache> {
  let todo: RecordPointer[] = ids.map((id) => ({ table: "block", id }));
  for (let depth = 0; todo.length && depth < maxDepth; depth++) {
    const fresh = uniq(todo.filter((p) => !cache.has(p)));
    if (!fresh.length) break;
    const got = await source.fetch(fresh);
    cache.add(got);
    // Pointers that did not come back are not asked for again.
    cache.add(fresh.filter((p) => !got.some((g) => g.table === p.table && g.id === normalizeNotionId(p.id))).map((p) => ({ ...p, id: normalizeNotionId(p.id), value: {} })));
    todo = [];
    for (const r of got) {
      const parent = parentPointer(r.value);
      if (parent) todo.push(parent);
      if (typeof r.value.space_id === "string") todo.push({ table: "space", id: r.value.space_id });
      for (const perm of (r.value.permissions as Array<Record<string, unknown>> | undefined) ?? []) {
        const pr = parsePermission(perm);
        if (pr.kind === "user" && pr.id) todo.push({ table: "notion_user", id: pr.id });
        if (pr.kind === "teamspace" && pr.id) todo.push({ table: "team", id: pr.id });
      }
    }
  }
  return cache;
}

/**
 * Effective sharing of a block. TODO(verify): Notion permissions are taken to add up down the
 * tree: a page's own entries come on top of what it inherits, and the nearest entry for the same
 * person, group or teamspace wins (so a nearer role "none" takes inherited access away).
 * A block marked with a `restricted_permission` item does not inherit (seen on a live
 * workspace: an integration on its parent did not reach it), so the walk stops there.
 * `from` is the nearest block with entries of its own, or the teamspace.
 */
export function sharingOf(cache: RecordCache, id: string): Sharing {
  let cur: RecordPointer | undefined = { table: "block", id };
  const seen = new Set<string>();
  const found = new Map<string, Principal>();
  let from: string | undefined;
  const add = (ps: Principal[], at: string) => {
    if (ps.length) from ??= at;
    for (const p of ps) {
      const key = `${p.kind}:${p.id ?? ""}`;
      if (!found.has(key)) found.set(key, p);
    }
  };
  const result = (note: string): Sharing => (found.size ? { from, principals: [...found.values()] } : { principals: [], note });
  while (cur) {
    const key = `${cur.table}:${normalizeNotionId(cur.id)}`;
    if (seen.has(key)) break;
    seen.add(key);
    const v = cache.get(cur.table, cur.id);
    if (!v || !Object.keys(v).length) return result(`no access to ${cur.table} ${cur.id} (not shared with the logged-in account, or deleted)`);
    // Integrations ("connections") appear as bot permissions; they do not decide who can open
    // a page, so a block that has only those inherits like one without permissions.
    const all = (v.permissions as Array<Record<string, unknown>> | undefined) ?? [];
    const perms = all.filter((p) => p.type !== "bot_permission" && p.type !== "restricted_permission");
    if (cur.table === "team") {
      // A page at the top of a teamspace follows the teamspace's permissions: a space_permission
      // there means every workspace member (an open teamspace), else only its members.
      const team = normalizeNotionId(cur.id);
      add(perms.length ? perms.map((p) => named(cache, v, parsePermission(p), team)) : [{ kind: "teamspace", id: team, name: str(v.name), role: "teamspace members" }], team);
      return result("");
    }
    if (cur.table === "space") return result("no permissions found up to the workspace");
    if (cur.table === "block" && perms.length) add(perms.map((p) => named(cache, v, parsePermission(p))), normalizeNotionId(cur.id));
    // TODO(verify): a block with its own sharing ("restricted_permission") does not inherit (one
    // live observation: an integration on its parent did not reach it). Only its own
    // entries, and those of its descendants already collected, decide who can open it.
    if (cur.table === "block" && all.some((p) => p.type === "restricted_permission")) {
      from ??= normalizeNotionId(cur.id);
      return result("restricted to its own sharing, which lists nobody");
    }
    cur = parentPointer(v);
  }
  return result("no permissions found");
}

function named(cache: RecordCache, block: Record<string, unknown>, p: Principal, selfTeam?: string): Principal {
  if (p.kind === "teamspace" && !p.id && selfTeam) p = { ...p, id: selfTeam };
  if (p.kind === "user" && p.id) {
    const u = cache.get("notion_user", p.id);
    return { ...p, name: str(u?.name), email: str(u?.email) };
  }
  if (p.kind === "teamspace" && p.id) return { ...p, name: str(cache.get("team", p.id)?.name) };
  if (p.kind === "group" && p.id && typeof block.space_id === "string") {
    const groups = (cache.get("space", block.space_id)?.permission_groups as Array<{ id?: string; name?: string }> | undefined) ?? [];
    return { ...p, name: groups.find((g) => g.id && normalizeNotionId(g.id) === p.id)?.name };
  }
  return p;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

function uniq(ps: RecordPointer[]): RecordPointer[] {
  const m = new Map(ps.map((p) => [`${p.table}:${normalizeNotionId(p.id)}`, p] as const));
  return [...m.values()];
}
