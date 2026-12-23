import writeFileAtomic from "write-file-atomic";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExportPaths } from "./exporter.js";
import type { ExportedBlock, ExportedDatabase, ExportedPage } from "./model.js";

/**
 * Helpers for `export --update`: re-export only what changed since the last export.
 *
 * Notion's last_edited_time is rounded down to the minute, so an edit made in the same
 * minute as (or shortly before) the export may carry the time the file already holds.
 * A file counts as current only if it was written at least a minute after that time.
 */
export const LAST_EDITED_RESOLUTION_MS = 60_000;

export interface LocalEntry {
  kind: "page" | "database";
  lastEditedTime: string;
  /** When the file was written; absent in exports made before `_exportedAt` existed. */
  exportedAt?: string;
  /** Pages: stored blocks, to find child pages and databases without fetching them again. */
  blocks?: ExportedBlock[];
}

export function isUnchanged(remoteLastEdited: string, local: LocalEntry | undefined, fallbackExportedAt?: string): boolean {
  if (!local || !remoteLastEdited || local.lastEditedTime !== remoteLastEdited) return false;
  const exportedAt = Date.parse(local.exportedAt ?? fallbackExportedAt ?? "");
  const edited = Date.parse(remoteLastEdited);
  if (Number.isNaN(exportedAt) || Number.isNaN(edited)) return false;
  return exportedAt >= edited + LAST_EDITED_RESOLUTION_MS;
}

/** Child pages and databases referenced by a stored page body (child_page / child_database blocks). */
export function childRefs(blocks: ExportedBlock[] = []): Array<{ kind: "page" | "database"; id: string }> {
  const out: Array<{ kind: "page" | "database"; id: string }> = [];
  const walk = (bs: ExportedBlock[]) => {
    for (const b of bs) {
      if (b.type === "child_page") out.push({ kind: "page", id: b.id });
      else if (b.type === "child_database") out.push({ kind: "database", id: b.id });
      if (b._children) walk(b._children);
    }
  };
  walk(blocks);
  return out;
}

/** Index of what the previous export wrote, by Notion id. */
export async function loadLocalIndex(paths: ExportPaths): Promise<Map<string, LocalEntry>> {
  const index = new Map<string, LocalEntry>();
  for (const f of await safeReaddir(paths.pages)) {
    if (!f.endsWith(".json")) continue;
    const p = JSON.parse(await readFile(join(paths.pages, f), "utf8")) as ExportedPage;
    index.set(p.id, { kind: "page", lastEditedTime: p.lastEditedTime, exportedAt: p._exportedAt, blocks: p.blocks });
  }
  for (const f of await safeReaddir(paths.databases)) {
    if (!f.endsWith(".json")) continue;
    const d = JSON.parse(await readFile(join(paths.databases, f), "utf8")) as ExportedDatabase;
    index.set(d.id, { kind: "database", lastEditedTime: d.lastEditedTime, exportedAt: d._exportedAt });
  }
  return index;
}

export async function readPreviousExportTime(paths: ExportPaths): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(paths.root, "manifest.json"), "utf8")) as { exportedAt?: string }).exportedAt;
  } catch {
    return undefined;
  }
}

export interface UpdateReport {
  updatedAt: string;
  /** Exported for the first time. */
  added: string[];
  /** Exported again because Notion changed them. */
  changed: string[];
  unchanged: number;
  /**
   * In the previous export but gone now (deleted, archived, moved out of the roots, or no longer
   * shared with the integration). Their files are moved to `notion/removed/`, so `import` no
   * longer sees them; nothing is deleted in Confluence.
   */
  removed: Array<{ id: string; kind: "page" | "database"; reason: string }>;
}

/** Move the files of removed objects out of the export, keeping them for reference. */
export async function moveRemoved(paths: ExportPaths, removed: UpdateReport["removed"]): Promise<void> {
  if (!removed.length) return;
  const base = join(paths.root, "removed");
  for (const r of removed) {
    const dir = r.kind === "page" ? "pages" : "databases";
    await mkdir(join(base, dir), { recursive: true });
    await rename(join(r.kind === "page" ? paths.pages : paths.databases, `${r.id}.json`), join(base, dir, `${r.id}.json`)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}

export async function writeUpdateReport(paths: ExportPaths, report: UpdateReport): Promise<void> {
  await writeFileAtomic(join(paths.root, "update-report.json"), JSON.stringify(report, null, 2));
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Pages that the next `export --update` reads again although unchanged (`notion/refresh.json`):
 * `n2c connect` adds the parents of what it shared, whose stored bodies do not list it yet.
 */
export async function readRefreshIds(paths: ExportPaths): Promise<string[]> {
  const file = join(paths.root, "refresh.json");
  const raw = await readFile(file, "utf8").catch(() => undefined);
  if (!raw) return [];
  let ids: unknown;
  try {
    ids = (JSON.parse(raw) as { ids?: unknown }).ids;
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}); fix or delete it`);
  }
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
}

export async function writeRefreshIds(paths: ExportPaths, ids: Iterable<string>): Promise<void> {
  await mkdir(paths.root, { recursive: true });
  const all = [...new Set([...(await readRefreshIds(paths)), ...ids])].sort();
  await writeFileAtomic(join(paths.root, "refresh.json"), JSON.stringify({ ids: all }, null, 2));
}

/** Drops the pages that were read again; returns those left. The file goes when none are. */
export async function removeRefreshIds(paths: ExportPaths, done: ReadonlySet<string>): Promise<string[]> {
  const left = (await readRefreshIds(paths)).filter((id) => !done.has(id));
  if (left.length) await writeFileAtomic(join(paths.root, "refresh.json"), JSON.stringify({ ids: left }, null, 2));
  else await rm(join(paths.root, "refresh.json"), { force: true });
  return left;
}

/**
 * Database rows the data source query does not list although the integration reads them (seen
 * for rows with sharing of their own that were connected later, 2026-12-23). `connect` records
 * them in notion/extra-rows.json; every export reads them directly and adds them to their
 * database. The file is kept: the query keeps leaving them out.
 */
export async function readExtraRowIds(paths: ExportPaths): Promise<string[]> {
  const file = join(paths.root, "extra-rows.json");
  const raw = await readFile(file, "utf8").catch(() => undefined);
  if (!raw) return [];
  let ids: unknown;
  try {
    ids = (JSON.parse(raw) as { ids?: unknown }).ids;
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}); fix or delete it`);
  }
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
}

export async function writeExtraRowIds(paths: ExportPaths, ids: Iterable<string>): Promise<void> {
  await mkdir(paths.root, { recursive: true });
  const all = [...new Set([...(await readExtraRowIds(paths)), ...ids])].sort();
  await writeFileAtomic(join(paths.root, "extra-rows.json"), JSON.stringify({ ids: all }, null, 2));
}
