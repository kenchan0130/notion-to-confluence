import { readFile } from "node:fs/promises";
import { join } from "node:path";
import writeFileAtomic from "write-file-atomic";
import type { RecordPointer, RecordSource } from "../sharing/records.js";
import { exportPaths } from "./exporter.js";
import { normalizeNotionId } from "./ids.js";

/**
 * What `check-links` found about Notion pages and databases that links point to but that are not
 * migrated. Only a deletion that was seen is recorded: a target that cannot be read (not shared
 * with the logged-in account, or gone for good) is left out, and its links stay Notion links.
 */
export interface LinkTargets {
  /** Notion id → when it was found in the trash. */
  trashed: Record<string, { checkedAt: string; title?: string }>;
}

export const linkTargetsPath = (outDir: string) => join(exportPaths(outDir).root, "link-targets.json");

export async function loadLinkTargets(outDir: string): Promise<LinkTargets> {
  const path = linkTargetsPath(outDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { trashed: {} };
    throw e;
  }
  let parsed: Partial<LinkTargets>;
  try {
    parsed = JSON.parse(raw) as Partial<LinkTargets>;
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${e instanceof Error ? e.message : String(e)}); delete it and run \`check-links\` again`);
  }
  return { trashed: parsed.trashed ?? {} };
}

export async function saveLinkTargets(outDir: string, targets: LinkTargets): Promise<void> {
  await writeFileAtomic(linkTargetsPath(outDir), JSON.stringify(targets, null, 2) + "\n");
}

export interface LinkCheck {
  trashed: Array<{ id: string; title?: string }>;
  live: string[];
  unreadable: string[];
}

const titleOf = (v: Record<string, unknown>): string | undefined => {
  const t = (v.properties as { title?: unknown } | undefined)?.title ?? v.name;
  if (!Array.isArray(t)) return undefined;
  const s = t.map((x) => (Array.isArray(x) ? String(x[0] ?? "") : "")).join("");
  return s || undefined;
};

/**
 * Reads the records of `ids` through the Notion web app (blocks, then collections for ids that
 * are not blocks). `alive: false` on it or on an ancestor means in the trash. TODO(verify): seen on a live workspace for
 * trashed pages; a record that comes back empty is not taken as deleted, since an account that
 * may not open the page gets the same answer.
 */
export async function checkLinkTargets(source: RecordSource, ids: string[], integration?: IntegrationCheck): Promise<LinkCheck> {
  const wanted = [...new Set(ids.map(normalizeNotionId))];
  const out: LinkCheck = { trashed: [], live: [], unreadable: [] };
  if (!wanted.length) return out;
  // A record the login may not open comes back empty or as `{ role: "none" }` alone (seen on a
  // live workspace, 2026-12-14): only one with its own id was read.
  const usable = (v: Record<string, unknown> | undefined) => typeof v?.id === "string";
  const blocks = new Map((await source.fetch(wanted.map((id) => ({ table: "block" as const, id })))).map((r) => [r.id, r.value]));
  const rest = wanted.filter((id) => !usable(blocks.get(id)));
  const collections = rest.length
    ? new Map((await source.fetch(rest.map((id) => ({ table: "collection" as const, id })))).map((r) => [r.id, r.value]))
    : new Map<string, Record<string, unknown>>();
  const records = new Map<string, Record<string, unknown>>();
  for (const id of wanted) {
    const v = usable(blocks.get(id)) ? blocks.get(id)! : collections.get(id);
    if (usable(v)) records.set(id, v!);
  }
  // A page under a trashed page keeps `alive: true` itself (TODO(verify)): walk up, level by
  // level, until the teamspace or workspace. An ancestor that cannot be read leaves it undecided.
  const trashedAt = new Map<string, Record<string, unknown>>(); // target -> its record
  const undecided = new Set<string>();
  let frontier = new Map<string, { table: string; id: string }>();
  const parentOf = (v: Record<string, unknown>) =>
    (v.parent_table === "block" || v.parent_table === "collection") && typeof v.parent_id === "string" ? { table: v.parent_table, id: normalizeNotionId(v.parent_id) } : undefined;
  for (const [id, v] of records) {
    if (v.alive === false) trashedAt.set(id, v);
    else if (parentOf(v)) frontier.set(id, parentOf(v)!);
  }
  for (let depth = 0; frontier.size && depth < 64; depth++) {
    const pointers = [...new Map([...frontier.values()].map((x) => [`${x.table}:${x.id}`, x])).values()];
    const got = new Map((await source.fetch(pointers as RecordPointer[])).map((r) => [`${r.table}:${r.id}`, r.value]));
    const next = new Map<string, { table: string; id: string }>();
    for (const [target, at] of frontier) {
      const v = got.get(`${at.table}:${at.id}`);
      if (!usable(v)) undecided.add(target);
      else if (v!.alive === false) trashedAt.set(target, records.get(target)!);
      else if (parentOf(v!)) next.set(target, parentOf(v!)!);
    }
    frontier = next;
  }
  for (const id of wanted) {
    const v = records.get(id);
    if (!v || undecided.has(id)) out.unreadable.push(id);
    else if (trashedAt.has(id)) out.trashed.push({ id, ...(titleOf(v) ? { title: titleOf(v) } : {}) });
    else out.live.push(id);
  }
  if (!integration || !out.unreadable.length) return out;
  // The integration may see what the login may not (pages connected to it as an admin). Only the
  // target's own trash flag is read: TODO(verify) whether the API also flags a page under a
  // trashed page (the walk above is for records that do not).
  const unreadable = out.unreadable;
  out.unreadable = [];
  for (const id of unreadable) {
    const seen = await integration(id);
    if (seen === "trashed") out.trashed.push({ id });
    else if (seen === "readable") out.live.push(id);
    else out.unreadable.push(id);
  }
  return out;
}

/** What the integration (NOTION_TOKEN) sees of a page or database: `integrationAccess`. */
export type IntegrationCheck = (id: string) => Promise<"readable" | "trashed" | "none">;

/** The records after a check: trashed targets added, targets found alive again removed. */
export function applyLinkCheck(before: LinkTargets, check: LinkCheck, now: string): LinkTargets {
  const trashed = { ...before.trashed };
  for (const id of check.live) delete trashed[id];
  for (const t of check.trashed) trashed[t.id] = { checkedAt: now, ...(t.title ? { title: t.title } : {}) };
  return { trashed };
}
