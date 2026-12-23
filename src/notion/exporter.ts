import writeFileAtomic from "write-file-atomic";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import { join, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pRetry, { AbortError } from "p-retry";
import { APIResponseError, type Client, iteratePaginatedAPI, isFullBlock, isFullPage } from "@notionhq/client";
import type {
  ExportedBlock,
  ExportedComment,
  ExportedDatabase,
  ExportedPage,
  RichText,
} from "./model.js";
import { plainText } from "./model.js";
import { normalizeNotionId } from "./ids.js";
import { isTransientNotionError, retryAfterMs } from "./client.js";
import { type NetworkGate, isConnectError } from "../util/network-gate.js";
import {
  childRefs,
  isUnchanged,
  loadLocalIndex,
  moveRemoved,
  readPreviousExportTime,
  writeUpdateReport,
  type LocalEntry,
  type UpdateReport,
} from "./update.js";

export interface ExportPaths {
  root: string;
  pages: string;
  databases: string;
  files: string;
}

export function exportPaths(outDir: string): ExportPaths {
  const root = join(outDir, "notion");
  return { root, pages: join(root, "pages"), databases: join(root, "databases"), files: join(root, "files") };
}

/** Block types whose payload may be a Notion-hosted (signed, expiring) file. */
const FILE_BLOCK_TYPES = new Set(["image", "file", "pdf", "video", "audio"]);

export interface ExportOptions {
  outDir: string;
  /** Skip objects that already exist locally (resume). */
  resume?: boolean;
  /**
   * Differential export: fetch again only what changed in Notion since the last export,
   * add new objects, and move the files of objects that are gone to `notion/removed/`
   * (see update.ts). Unchanged pages cost one API call (none for database rows).
   */
  update?: boolean;
  /** Export at most this many rows per data source (trial runs). */
  maxRowsPerDatabase?: number;
  /** Objects exported at once (default 6); requests stay within the client's rate limit. */
  concurrency?: number;
  /** Also read comments on each block (one request per block). Default true. */
  blockComments?: boolean;
  /**
   * --update: pages read again even if unchanged. A page shared with the integration later does
   * not change its parent's edit time, so the parent's stored body does not list it.
   */
  refreshIds?: Iterable<string>;
  /**
   * Database rows the data source query does not list although the integration reads them
   * (notion/extra-rows.json, filled by `connect`): read directly and added to their database.
   */
  extraRowIds?: Iterable<string>;
  log?: (msg: string) => void;
  /** The Notion client's network gate: file downloads then wait for the network with it. */
  networkGate?: NetworkGate;
  /** Injected for tests. */
  download?: (url: string, dest: string) => Promise<void>;
}

/**
 * Walks Notion from the given roots and writes everything needed for import to
 * disk. Notion-hosted file URLs expire after ~1 hour, so files are downloaded
 * here, never lazily at import time.
 */
export class NotionExporter {
  private readonly paths: ExportPaths;
  private readonly seen = new Set<string>();
  private readonly refresh: Set<string>;
  /** --update: the refreshIds that were read again in this run. */
  readonly refreshed = new Set<string>();
  private readonly queue: Array<{ kind: "page" | "database" | "unknown"; id: string }> = [];
  private readonly log: (msg: string) => void;
  private readonly download: (url: string, dest: string) => Promise<void>;
  // --update only
  private local = new Map<string, LocalEntry>();
  private previousExportAt?: string;
  /** Database rows: last_edited_time from the data source query, so unchanged rows need no call. */
  private readonly rowLastEdited = new Map<string, string>();
  private readonly failures: Array<{ id: string; kind: string; error: string }> = [];
  private readonly removedReasons = new Map<string, string>();
  private readonly report: UpdateReport = { updatedAt: "", added: [], changed: [], unchanged: 0, removed: [] };
  /** Extra rows by the id of their data source or database (see `extraRowIds`). */
  private readonly extraRows = new Map<string, string[]>();
  private readonly extraPlaced = new Set<string>();
  /** --update: extra rows that could not be read this time; they stay in their database's rows. */
  private readonly keptExtra = new Set<string>();

  constructor(
    private readonly notion: Client,
    private readonly opts: ExportOptions,
  ) {
    this.paths = exportPaths(opts.outDir);
    this.refresh = new Set([...(opts.refreshIds ?? [])].map(normalizeNotionId));
    this.log = opts.log ?? (() => {});
    this.download =
      opts.download ?? ((url, dest) => downloadFile(url, dest, { onRetry: this.log, ...(opts.networkGate ? { networkGate: opts.networkGate } : {}) }));
  }

  async run(rootIds: string[]): Promise<void> {
    if (this.opts.update && this.opts.resume) throw new Error("--update and --resume cannot be combined");
    // The start time: anything edited after it may not be in this export.
    const startedAt = new Date().toISOString();
    for (const p of Object.values(this.paths)) await mkdir(p, { recursive: true });
    if (this.opts.update) {
      this.local = await loadLocalIndex(this.paths);
      this.previousExportAt = await readPreviousExportTime(this.paths);
      this.report.updatedAt = new Date().toISOString();
    }
    // Kept for a later --resume, which finishes this export and must record when it started.
    const startedFile = join(this.paths.root, "export-started.json");
    if (!this.opts.resume && !this.opts.update) {
      // An export that started after the last finished one was interrupted: say how to go on.
      const lastStart = await readFile(startedFile, "utf8").then((t) => (JSON.parse(t) as { startedAt?: string }).startedAt).catch(() => undefined);
      const lastDone = await readPreviousExportTime(this.paths);
      if (lastStart && (!lastDone || lastDone < lastStart))
        this.log("the previous export did not finish; run `export --resume` to go on from where it stopped (this run starts over)");
    }
    if (!this.opts.resume && !this.opts.update) await writeFileAtomic(startedFile, JSON.stringify({ startedAt }));
    await this.exportUsers();
    await this.locateExtraRows();
    for (const id of rootIds) this.enqueue("unknown", id);
    await this.drain(this.opts.concurrency ?? 6);
    this.reportUnplacedExtraRows();
    const failuresFile = join(this.paths.root, "export-failures.json");
    await writeFileAtomic(failuresFile, JSON.stringify(this.failures, null, 2));
    if (this.opts.update) await this.finishUpdate();
    // A resumed export keeps the time the export started: rows created while it was interrupted
    // must still count as new for the next --update.
    const exportedAt = this.opts.resume
      ? ((await readFile(startedFile, "utf8").then((t) => (JSON.parse(t) as { startedAt?: string }).startedAt).catch(() => undefined)) ?? startedAt)
      : startedAt;
    await writeFileAtomic(join(this.paths.root, "manifest.json"), JSON.stringify({ rootIds: rootIds.map(normalizeNotionId), exportedAt }, null, 2));
    if (this.failures.length) {
      this.log(
        `${this.failures.length} objects failed (see ${failuresFile}); ` +
          (this.opts.update ? "run `export --update` again to retry them" : "run `export --resume` to retry them"),
      );
      process.exitCode = 1;
    }
  }

  /**
   * Works through the queue with up to `n` objects at a time. Requests still go through the
   * client's rate limit; the overlap hides latency and file downloads. One object failing is
   * recorded and does not stop the others.
   */
  private drain(n: number): Promise<void> {
    return new Promise((resolve) => {
      let active = 0;
      const pump = () => {
        while (active < n && this.queue.length) {
          const item = this.queue.shift()!;
          active++;
          void this.exportOne(item).finally(() => {
            active--;
            pump();
          });
        }
        if (!active && !this.queue.length) resolve();
      };
      pump();
    });
  }

  private async exportOne(item: { kind: "page" | "database" | "unknown"; id: string }) {
    try {
      if (item.kind === "unknown") await this.exportUnknown(item.id);
      else if (item.kind === "page") await this.exportPage(item.id);
      else await this.exportDatabase(item.id);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.failures.push({ id: item.id, kind: item.kind, error });
      this.log(`failed: ${item.kind} ${item.id}: ${error}`);
      // --update: what lies under it was exported before and is not gone; keep walking it from
      // the previous files, or it would be reported as removed.
      if (this.opts.update) await this.walkFromPreviousFile(item.id).catch(() => undefined);
    }
  }

  private async walkFromPreviousFile(id: string) {
    const entry = this.local.get(id);
    if (entry?.kind === "page") for (const c of childRefs(entry.blocks)) this.enqueue(c.kind, c.id);
    if (entry?.kind === "database") {
      const saved = JSON.parse(await readFile(join(this.paths.databases, `${id}.json`), "utf8")) as ExportedDatabase;
      for (const ds of saved.dataSources ?? []) for (const r of ds.rowIds) this.enqueue("page", r);
    }
  }

  /** Finds the data source or database of each extra row; one that cannot be read is skipped. */
  private async locateExtraRows() {
    const ids = [...new Set([...(this.opts.extraRowIds ?? [])].map(normalizeNotionId))];
    for (const id of ids) {
      try {
        const page = (await this.notion.pages.retrieve({ page_id: id })) as { parent?: Record<string, unknown>; archived?: boolean; in_trash?: boolean };
        if (page.archived || page.in_trash) continue;
        const p = page.parent ?? {};
        const parent = typeof p.data_source_id === "string" ? p.data_source_id : typeof p.database_id === "string" ? p.database_id : undefined;
        if (!parent) continue;
        const key = normalizeNotionId(parent);
        this.extraRows.set(key, [...(this.extraRows.get(key) ?? []), id]);
      } catch (e) {
        // Gone, or no longer shared: like any row that is not found, it is not exported.
        if (e instanceof APIResponseError && e.code === "object_not_found") continue;
        // Anything else may pass on the next run: a failure, and on --update the row is walked
        // from its previous file instead of being reported as removed.
        const error = e instanceof Error ? e.message.split("\n")[0]! : String(e);
        this.failures.push({ id, kind: "page", error: `extra row: ${error}` });
        this.log(`failed: extra row ${id}: ${error}`);
        if (this.opts.update && this.local.has(id)) {
          this.seen.add(id);
          await this.walkFromPreviousFile(id).catch(() => undefined);
          this.keptExtra.add(id);
        }
      }
    }
    if (ids.length) this.log(`extra rows: ${ids.length} listed (notion/extra-rows.json), ${[...this.extraRows.values()].flat().length} found in a database`);
  }

  /** Extra rows whose database this export did not reach: said once, at the end. */
  private reportUnplacedExtraRows() {
    // Reached by any path (the query, a saved database on --resume, a previous file) counts.
    const left = [...this.extraRows.values()].flat().filter((id) => !this.seen.has(id));
    if (left.length)
      this.log(`extra rows: ${left.length} not exported: their database was not read in this run (not under the roots, saved by an earlier run before --resume, or failed), or a row cap left them out (${left.join(", ")})`);
  }

  private enqueue(kind: "page" | "database" | "unknown", id: string) {
    const nid = normalizeNotionId(id);
    if (this.seen.has(nid)) return;
    this.seen.add(nid);
    this.queue.push({ kind, id: nid });
  }

  private async exportUnknown(id: string) {
    let page: Awaited<ReturnType<Client["pages"]["retrieve"]>>;
    try {
      page = await this.notion.pages.retrieve({ page_id: id });
    } catch (e) {
      if (e instanceof APIResponseError && (e.code === "object_not_found" || e.code === "validation_error")) {
        await this.exportDatabase(id);
        return;
      }
      throw e;
    }
    await this.exportPage(id, page);
  }

  /** Objects the previous export had and this walk did not find again, or found deleted. */
  private async finishUpdate() {
    for (const [id, entry] of this.local) {
      const reason = this.removedReasons.get(id) ?? (this.seen.has(id) ? undefined : "not reached from the roots (deleted, moved, or no longer shared with the integration)");
      if (reason) this.report.removed.push({ id, kind: entry.kind, reason });
    }
    await moveRemoved(this.paths, this.report.removed);
    await writeUpdateReport(this.paths, this.report);
    const r = this.report;
    this.log(`update: ${r.added.length} added, ${r.changed.length} changed, ${r.unchanged} unchanged, ${r.removed.length} removed (see notion/update-report.json)`);
  }

  /** --update: record a deleted or archived object (its file is moved away at the end). */
  private markRemoved(id: string, reason: string) {
    this.removedReasons.set(id, reason);
    this.log(`gone: ${id} (${reason})`);
  }

  private countExported(id: string, lastEditedTime: string) {
    const local = this.local.get(id);
    if (!local) this.report.added.push(id);
    else if (local.lastEditedTime !== lastEditedTime || !isUnchanged(lastEditedTime, local, this.previousExportAt)) this.report.changed.push(id);
    else this.report.unchanged++;
  }

  /** --update: an unchanged page is not fetched again, but its children still have to be visited. */
  private keepPage(id: string) {
    this.report.unchanged++;
    for (const c of childRefs(this.local.get(id)?.blocks)) this.enqueue(c.kind, c.id);
  }

  private async retrieveOrGone<T>(id: string, get: () => Promise<T>): Promise<T | undefined> {
    try {
      return await get();
    } catch (e) {
      if (this.opts.update && e instanceof APIResponseError && e.code === "object_not_found") {
        this.markRemoved(id, "not found (deleted, or no longer shared with the integration)");
        return undefined;
      }
      throw e;
    }
  }

  private async exportUsers() {
    const users: unknown[] = [];
    try {
      for await (const u of iteratePaginatedAPI(this.notion.users.list, {})) users.push(u);
    } catch (e) {
      this.log(`could not list users (affects mention mapping): ${String(e)}`);
    }
    await writeFileAtomic(join(this.paths.root, "users.json"), JSON.stringify(users, null, 2));
  }

  private async exportPage(id: string, prefetched?: Awaited<ReturnType<Client["pages"]["retrieve"]>>) {
    const dest = join(this.paths.pages, `${id}.json`);
    if (this.opts.resume && (await exists(dest))) {
      this.log(`skip (exists) page ${id}`);
      // Its children may not have been reached before the interruption: walk on from the file.
      const saved = JSON.parse(await readFile(dest, "utf8")) as ExportedPage;
      for (const c of childRefs(saved.blocks)) this.enqueue(c.kind, c.id);
      return;
    }
    const startedAt = new Date().toISOString();
    if (this.opts.update) {
      // Rows come with their last_edited_time from the data source query: no call when unchanged.
      const hint = this.rowLastEdited.get(id);
      if (hint && !this.refresh.has(id) && isUnchanged(hint, this.local.get(id), this.previousExportAt)) return this.keepPage(id);
    }
    const page = prefetched ?? (await this.retrieveOrGone(id, () => this.notion.pages.retrieve({ page_id: id })));
    if (!page) return;
    if (!isFullPage(page)) throw new Error(`page ${id} is not accessible`);
    if (this.opts.update) {
      const p = page as { archived?: boolean; in_trash?: boolean };
      if (p.archived || p.in_trash) return this.markRemoved(id, "archived or in the trash");
      const refresh = this.refresh.has(id);
      if (!refresh && isUnchanged(page.last_edited_time, this.local.get(id), this.previousExportAt)) return this.keepPage(id);
      if (refresh && this.local.has(id)) this.report.changed.push(id);
      else this.countExported(id, page.last_edited_time);
    }
    this.log(`page ${id}`);

    const blocks = await this.exportBlocks(id);
    const comments = await this.exportComments(id, blocks);
    const propertyFiles = await this.downloadPropertyFiles(id, page.properties as Record<string, unknown>);

    const titleProp = Object.values(page.properties).find((p) => p.type === "title") as
      | { title: RichText[] }
      | undefined;
    const parent = page.parent as { type: string; [k: string]: unknown };
    const out: ExportedPage = {
      kind: "page",
      id,
      url: page.url,
      title: plainText(titleProp?.title) || "Untitled",
      parent: { type: parent.type, id: parentId(parent) },
      createdTime: page.created_time,
      createdBy: page.created_by.id,
      lastEditedTime: page.last_edited_time,
      lastEditedBy: page.last_edited_by.id,
      icon: page.icon ?? undefined,
      properties: page.properties as Record<string, unknown>,
      blocks,
      comments,
      ...(Object.keys(propertyFiles).length ? { _propertyFiles: propertyFiles } : {}),
      _exportedAt: startedAt,
    };
    await writeFileAtomic(dest, JSON.stringify(out, null, 2));
    if (this.refresh.has(id)) this.refreshed.add(id);
  }

  private async exportBlocks(parentBlockId: string): Promise<ExportedBlock[]> {
    const result: ExportedBlock[] = [];
    for await (const b of iteratePaginatedAPI(this.notion.blocks.children.list, { block_id: parentBlockId })) {
      if (!isFullBlock(b)) continue;
      const block = { ...(b as unknown as ExportedBlock) };
      if (b.type === "child_page") {
        this.enqueue("page", b.id);
      } else if (b.type === "child_database") {
        this.enqueue("database", b.id);
      } else if (b.type === "link_to_page") {
        // Only a reference; the target is exported if it is reachable from the roots.
      } else if (b.has_children) {
        // synced_block copies expose the original's children through their own id.
        block._children = await this.exportBlocks(b.id);
      }
      if (FILE_BLOCK_TYPES.has(b.type)) {
        const local = await this.downloadBlockFile(block);
        if (local) block._localFile = local;
      }
      result.push(block);
    }
    return result;
  }

  /**
   * Page comments, and (unless notion.blockComments is off) comments on its blocks: listing a
   * page's comments does not include those on its blocks (measured 2026-12-08), so each block
   * costs one more request.
   */
  private async exportComments(pageId: string, blocks: ExportedBlock[]): Promise<ExportedComment[]> {
    const comments = await this.listComments(pageId);
    if (this.opts.blockComments === false) return comments;
    const walk = async (bs: ExportedBlock[]) => {
      for (const b of bs) {
        // Child pages and databases are exported (with their comments) on their own.
        if (b.type === "child_page" || b.type === "child_database") continue;
        const on = blockExcerpt(b);
        for (const c of await this.listComments(b.id)) comments.push({ ...c, blockId: b.id, ...(on ? { blockExcerpt: on } : {}) });
        if (b._children) await walk(b._children);
      }
    };
    await walk(blocks);
    return comments;
  }

  private async listComments(blockId: string): Promise<ExportedComment[]> {
    const comments: ExportedComment[] = [];
    try {
      // Note: the API returns only unresolved comments.
      for await (const c of iteratePaginatedAPI(this.notion.comments.list, { block_id: blockId })) {
        const cc = c as unknown as {
          id: string;
          created_time: string;
          created_by: { id: string };
          rich_text: RichText[];
          discussion_id: string;
        };
        comments.push({
          id: cc.id,
          createdTime: cc.created_time,
          createdBy: cc.created_by.id,
          richText: cc.rich_text,
          discussionId: cc.discussion_id,
        });
      }
    } catch (e) {
      // Without the read-comments capability Notion answers 403: export the page without them.
      if (e instanceof APIResponseError && e.code === "restricted_resource") {
        this.log(`could not read comments (check the integration's read-comments capability): ${blockId}: ${String(e)}`);
        return comments;
      }
      // A transient error (a gateway error after the retries, say) fails the page, so that it
      // is listed in export-failures.json and fetched again by the next run instead of being
      // saved without its comments.
      if (isTransientNotionError(e)) {
        throw new Error(`could not read comments of ${blockId}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
      // Anything else (a block deleted meanwhile, a block type without comments) would fail the
      // same way on every run: keep the page and skip this block's comments.
      this.log(`skipped comments of ${blockId}: ${String(e)}`);
      return comments;
    }
    return comments;
  }

  private async downloadBlockFile(block: ExportedBlock): Promise<string | undefined> {
    const payload = block[block.type] as { type?: string; file?: { url: string }; name?: string } | undefined;
    if (!payload || payload.type !== "file" || !payload.file?.url) return undefined;
    const name = payload.name ?? fileNameFromUrl(payload.file.url);
    const rel = join("files", `${block.id}${extOf(name, payload.file.url)}`);
    await this.download(payload.file.url, join(this.paths.root, rel));
    return rel;
  }

  private async downloadPropertyFiles(pageId: string, props: Record<string, unknown>) {
    const out: Record<string, string[]> = {};
    for (const [name, prop] of Object.entries(props)) {
      const p = prop as { type: string; files?: Array<{ type: string; name: string; file?: { url: string } }> };
      if (p.type !== "files" || !p.files) continue;
      let i = 0;
      for (const f of p.files) {
        if (f.type !== "file" || !f.file) continue;
        const rel = join("files", `${pageId}-${safe(name)}-${i++}${extOf(f.name, f.file.url)}`);
        await this.download(f.file.url, join(this.paths.root, rel));
        (out[name] ??= []).push(rel);
      }
    }
    return out;
  }

  private async exportDatabase(id: string) {
    const dest = join(this.paths.databases, `${id}.json`);
    if (this.opts.resume && (await exists(dest))) {
      this.log(`skip (exists) database ${id}`);
      // Its rows may not have been reached before the interruption.
      const saved = JSON.parse(await readFile(dest, "utf8")) as ExportedDatabase;
      for (const ds of saved.dataSources ?? []) for (const r of ds.rowIds) this.enqueue("page", r);
      return;
    }
    const startedAt = new Date().toISOString();
    // Databases are always read again in update mode: it is cheap, and the row list is needed to
    // find new, changed and removed rows.
    const retrieved = await this.retrieveOrGone(id, () => this.notion.databases.retrieve({ database_id: id }));
    if (!retrieved) return;
    const db = retrieved as unknown as {
      id: string;
      url?: string;
      title?: RichText[];
      parent: { type: string; [k: string]: unknown };
      is_inline?: boolean;
      created_time?: string;
      created_by?: { id: string };
      last_edited_time?: string;
      data_sources?: Array<{ id: string; name: string }>;
      archived?: boolean;
      in_trash?: boolean;
    };
    if (this.opts.update) {
      if (db.archived || db.in_trash) return this.markRemoved(id, "archived or in the trash");
      this.countExported(id, db.last_edited_time ?? "");
    }
    this.log(`database ${id}`);
    const dataSources: ExportedDatabase["dataSources"] = [];
    let sourceDatabaseId: string | undefined;
    // Since Notion-Version 2025-09-03 a database can hold several data sources.
    for (const ref of db.data_sources ?? []) {
      const ds = (await this.notion.dataSources.retrieve({ data_source_id: ref.id })) as unknown as {
        properties: Record<string, unknown>;
        parent?: { type?: string; database_id?: string };
      };
      // A linked database view lists the data source of the database it shows, whose parent is
      // that database. Its rows belong there: they are not read (or enqueued) here, and the
      // source database is not enqueued either, since it may lie outside the roots.
      // TODO(verify): observed indirectly (many databases listing one data source id).
      const owner = ds.parent?.database_id ? normalizeNotionId(ds.parent.database_id) : undefined;
      if (owner && owner !== normalizeNotionId(id)) {
        sourceDatabaseId ??= owner;
        continue;
      }
      const rowIds: string[] = [];
      const limit = this.opts.maxRowsPerDatabase;
      // On --update the row cap must not swap rows: the query order is not stable, so a new row
      // could push an exported one out and have it reported as removed. So the cap then means
      // "the rows exported before, plus the rows created since".
      // A database the previous export did not have takes the cap as usual.
      const since = this.opts.update && limit !== undefined && this.local.has(normalizeNotionId(id)) ? minuteFloor(this.previousExportAt) : undefined;
      let skipped = 0;
      for await (const row of iteratePaginatedAPI(this.notion.dataSources.query, { data_source_id: ref.id })) {
        if (since !== undefined) {
          const created = (row as { created_time?: string }).created_time ?? "";
          if (!this.local.has(normalizeNotionId(row.id)) && !(created >= since)) {
            skipped++;
            continue;
          }
        } else if (limit !== undefined && rowIds.length >= limit) {
          this.log(`data source ${ref.id}: stopped at ${limit} rows (notion.maxRowsPerDatabase)`);
          break;
        }
        rowIds.push(row.id);
        const edited = (row as { last_edited_time?: string }).last_edited_time;
        if (edited) this.rowLastEdited.set(normalizeNotionId(row.id), edited);
        this.enqueue("page", row.id);
      }
      if (skipped) this.log(`data source ${ref.id}: ${skipped} rows not exported (notion.maxRowsPerDatabase)`);
      // Rows the query leaves out: a row's parent names the data source, or (older API) the database.
      // Under a row cap they are not added (the cap may be what left them out).
      const listed = new Set(rowIds.map(normalizeNotionId));
      if (limit === undefined && this.keptExtra.size && (await exists(dest))) {
        // --update: rows that could not be read this time stay where the previous export had them.
        const before = JSON.parse(await readFile(dest, "utf8")) as ExportedDatabase;
        const prev = before.dataSources?.find((d) => normalizeNotionId(d.id) === normalizeNotionId(ref.id));
        for (const r of prev?.rowIds ?? []) {
          const nr = normalizeNotionId(r);
          if (this.keptExtra.has(nr) && !listed.has(nr)) {
            listed.add(nr);
            rowIds.push(nr);
          }
        }
      }
      for (const key of limit === undefined ? [normalizeNotionId(ref.id), normalizeNotionId(id)] : []) {
        for (const extra of this.extraRows.get(key) ?? []) {
          if (listed.has(extra) || this.extraPlaced.has(extra)) continue;
          this.extraPlaced.add(extra);
          listed.add(extra);
          rowIds.push(extra);
          this.enqueue("page", extra);
          this.log(`data source ${ref.id}: row ${extra} added from notion/extra-rows.json (the query does not list it)`);
        }
      }
      dataSources.push({ id: ref.id, name: ref.name, properties: ds.properties, rowIds, ...(owner ? { databaseId: owner } : {}) });
    }
    // A view's source found by `resolve-views` (the API does not name it) survives a re-export.
    if (dataSources.length === 0 && !sourceDatabaseId && (await exists(dest))) {
      try {
        const before = JSON.parse(await readFile(dest, "utf8")) as ExportedDatabase;
        sourceDatabaseId = before.linkedView?.sourceDatabaseId;
      } catch {
        // An unreadable file is simply replaced.
      }
    }
    const out: ExportedDatabase = {
      kind: "database",
      id,
      url: db.url ?? "",
      title: plainText(db.title) || "Untitled database",
      parent: { type: db.parent.type, id: parentId(db.parent) },
      isInline: db.is_inline ?? false,
      createdTime: db.created_time ?? "",
      ...(db.created_by?.id ? { createdBy: db.created_by.id } : {}),
      lastEditedTime: db.last_edited_time ?? "",
      dataSources,
      // No data source at all: a view of a database not shared with the integration.
      ...(dataSources.length === 0 ? { linkedView: sourceDatabaseId ? { sourceDatabaseId } : {} } : {}),
      _exportedAt: startedAt,
    };
    await writeFileAtomic(dest, JSON.stringify(out, null, 2));
  }
}

function parentId(parent: { type: string; [k: string]: unknown }): string | undefined {
  const v = parent[parent.type];
  return typeof v === "string" ? normalizeNotionId(v) : undefined;
}

async function exists(p: string) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Time allowed for one download attempt, body included; generous for large files. */
const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 5 * 60_000;
/**
 * No retry starts after this long. Signed file URLs expire about an hour after the page was
 * read, so retrying past that only ends in a 403; `export --resume` reads the page again.
 */
const DOWNLOAD_RETRY_BUDGET_MS = 10 * 60_000;

/** Statuses of a file download worth another try; anything else (an expired URL's 403) is final. */
const RETRIABLE_DOWNLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

class DownloadStatusError extends Error {
  constructor(
    readonly response: Response,
    dest: string,
  ) {
    super(`download failed ${response.status}: ${dest}`);
  }
}

/**
 * Downloads a Notion-hosted file (a signed URL on Notion's file storage, outside the API client
 * and its retries). Each attempt, body included, is cut off after `attemptTimeoutMs`; transient
 * statuses, timeouts and dropped connections are retried with back-off (or the server's
 * Retry-After) while `budgetMs` lasts. With a network gate, a download that cannot connect waits
 * for the network with every other request instead of being retried here.
 */
export async function downloadFile(
  url: string,
  dest: string,
  opts: {
    fetchFn?: typeof fetch;
    networkGate?: NetworkGate;
    retries?: number;
    minTimeout?: number;
    attemptTimeoutMs?: number;
    budgetMs?: number;
    onRetry?: (message: string) => void;
  } = {},
): Promise<void> {
  const base = opts.fetchFn ?? fetch;
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? DOWNLOAD_ATTEMPT_TIMEOUT_MS;
  // The gate's attempt timeout starts once it lets the request go, not during a network wait.
  const send = opts.networkGate
    ? (() => {
        const gated = opts.networkGate.wrap(base, { attemptTimeoutMs });
        return () => gated(url);
      })()
    : () => base(url, { signal: AbortSignal.timeout(attemptTimeoutMs) });
  const onRetry = opts.onRetry ?? ((m: string) => console.error(m));
  const maxTimeout = 30_000;
  const body = await pRetry(
    async () => {
      const res = await send();
      if (!res.ok) {
        // Release the connection before trying again.
        await res.body?.cancel().catch(() => {});
        const error = new DownloadStatusError(res, dest);
        // Not worth another try: fail at once.
        if (!RETRIABLE_DOWNLOAD_STATUSES.has(res.status)) throw new AbortError(error);
        throw error;
      }
      return Buffer.from(await res.arrayBuffer());
    },
    {
      retries: opts.retries ?? 5,
      minTimeout: opts.minTimeout ?? 1000,
      maxTimeout,
      maxRetryTime: opts.budgetMs ?? DOWNLOAD_RETRY_BUDGET_MS,
      shouldRetry: async ({ error, attemptNumber, retryDelay }) => {
        // The gate has already waited for the network and given up.
        if (opts.networkGate && isConnectError(error)) return false;
        const advised = error instanceof DownloadStatusError ? retryAfterMs(error.response) : undefined;
        const extra = advised === undefined ? 0 : Math.max(0, Math.min(advised, maxTimeout) - retryDelay);
        onRetry(
          `notion: download of ${dest} failed (${describeError(error)}); retrying in ${Math.round((retryDelay + extra) / 1000)}s (attempt ${attemptNumber + 1})`,
        );
        if (extra) await sleep(extra);
        return true;
      },
    },
  );
  await writeFileAtomic(dest, body);
}

/** Error message with the first cause's code, e.g. "fetch failed (ECONNRESET)". */
function describeError(e: Error): string {
  const code = (e.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${e.message} (${code})` : e.message;
}

function fileNameFromUrl(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "file");
  } catch {
    return "file";
  }
}

function extOf(name: string, url: string): string {
  return extname(name) || extname(fileNameFromUrl(url)) || "";
}

/**
 * A file-name-safe form of a property name. Names that lose characters (any non-ASCII name,
 * e.g. Japanese) get a short hash of the name, so two of them cannot share a file name.
 */
export function safe(s: string) {
  const out = s.replace(/[^\w.-]+/g, "_");
  return out === s ? out : `${out}_${createHash("sha256").update(s).digest("hex").slice(0, 8)}`;
}

/** Notion rounds edit and creation times to the minute; compare against the same precision. */
export function minuteFloor(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return undefined;
  t.setUTCSeconds(0, 0);
  return t.toISOString();
}

/** The start of a block's text, to show which block a comment was on. */
function blockExcerpt(b: ExportedBlock): string | undefined {
  const payload = (b as unknown as Record<string, { rich_text?: RichText[] } | undefined>)[b.type];
  const text = payload?.rich_text ? plainText(payload.rich_text).trim() : "";
  if (!text) return undefined;
  const chars = [...text];
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : text;
}
