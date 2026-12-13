import { readFile } from "node:fs/promises";
import { join } from "node:path";
import writeFileAtomic from "write-file-atomic";
import type { RecordSource } from "../sharing/records.js";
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
  let raw: string;
  try {
    raw = await readFile(linkTargetsPath(outDir), "utf8");
  } catch {
    return { trashed: {} };
  }
  const parsed = JSON.parse(raw) as Partial<LinkTargets>;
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
 * are not blocks). `alive: false` means in the trash. TODO(verify): seen on a live workspace for
 * trashed pages; a record that comes back empty is not taken as deleted, since an account that
 * may not open the page gets the same answer.
 */
export async function checkLinkTargets(source: RecordSource, ids: string[]): Promise<LinkCheck> {
  const wanted = [...new Set(ids.map(normalizeNotionId))];
  const out: LinkCheck = { trashed: [], live: [], unreadable: [] };
  if (!wanted.length) return out;
  const usable = (v: Record<string, unknown> | undefined) => !!v && Object.keys(v).length > 0;
  const blocks = new Map((await source.fetch(wanted.map((id) => ({ table: "block" as const, id })))).map((r) => [r.id, r.value]));
  const rest = wanted.filter((id) => !usable(blocks.get(id)));
  const collections = rest.length
    ? new Map((await source.fetch(rest.map((id) => ({ table: "collection" as const, id })))).map((r) => [r.id, r.value]))
    : new Map<string, Record<string, unknown>>();
  for (const id of wanted) {
    const v = usable(blocks.get(id)) ? blocks.get(id)! : collections.get(id);
    if (!usable(v)) out.unreadable.push(id);
    else if (v!.alive === false) out.trashed.push({ id, ...(titleOf(v!) ? { title: titleOf(v!) } : {}) });
    else out.live.push(id);
  }
  return out;
}

/** The records after a check: trashed targets added, targets found alive again removed. */
export function applyLinkCheck(before: LinkTargets, check: LinkCheck, now: string): LinkTargets {
  const trashed = { ...before.trashed };
  for (const id of check.live) delete trashed[id];
  for (const t of check.trashed) trashed[t.id] = { checkedAt: now, ...(t.title ? { title: t.title } : {}) };
  return { trashed };
}
