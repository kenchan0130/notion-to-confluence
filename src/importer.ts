import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { Config } from "./config.js";
import { errorBodyText, errorStatus, isNotFound, type ConfluenceClient, type RestrictionSet } from "./confluence/client.js";
import { doc, paragraph, text, type AdfNode } from "./convert/adf.js";
import { convertPage } from "./convert/blocks.js";
import type { ConvertContext, ConvertWarning } from "./convert/context.js";
import { convertRichText } from "./convert/richtext.js";
import { isRowWithoutDatabase, rowPropertiesPrefix } from "./convert/properties.js";
import type { AuthorStrategy } from "./authors.js";
import type { DatabaseWriter } from "./databases.js";
import { fitTitle, MAX_TITLE, maxTitle, objectBaseTitle, planTitles } from "./titles.js";
import { nearestRule } from "./rules.js";
import type { SpaceRouter } from "./spaces.js";
import type { ExportStore } from "./export-store.js";
import type { ExportedBlock, ExportedDatabase, ExportedPage } from "./notion/model.js";
import { exportPaths } from "./notion/exporter.js";
import type { MigrationState } from "./state.js";
import type { UserDirectory } from "./users.js";
import type { DbJob } from "./db/migrator.js";
import { isBlankEntry, type ApiEntry } from "./db/compare.js";
import { runPool } from "./browser/pool.js";
import { isConnectError, isTransportError } from "./util/network-gate.js";

import { normalizeNotionId, MIGRATED_LABEL, notionIdLabel } from "./notion/ids.js";
import { describeLargeDatabase, largeDatabases } from "./db/size.js";
import { compressVideo, isVideoFile } from "./media/compress.js";

/** A failure while posting a page's comments: never repeated in the same run (see pass2). */
class CommentsError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface ImportDeps {
  config: Config;
  client: ConfluenceClient;
  store: ExportStore;
  state: MigrationState;
  users: UserDirectory;
  authors: AuthorStrategy;
  databases: DatabaseWriter;
  /** Target space of each object (resolved before run). */
  spaces: SpaceRouter;
  /**
   * Fills fields and entries of the migrated databases (UI automation). Created
   * lazily because it needs a browser session; undefined => skip with a warning.
   */
  fillDatabases?: (jobs: DbJob[]) => Promise<void>;
  /** State of other spaces (`linkStates`): links to their pages resolve there. Read only. */
  linkedStates?: MigrationState[];
  log: (msg: string) => void;
}

/** One page or database that could not be migrated in this run (see Importer.failures). */
export interface ImportFailure {
  notionId: string;
  kind: "page" | "database";
  title: string;
  step: "create" | "body" | "comments" | "move";
  error: string;
}

export interface ImportOptions {
  /** Rewrite bodies even if Notion content did not change. */
  force?: boolean;
  dryRun?: boolean;
}

/**
 * Two-pass import:
 *   1. create every page / database with a stub body so all ids exist;
 *   2. upload attachments and write real bodies with links and mentions resolved.
 * Every step is recorded in the local state file, so re-running resumes.
 */
export class Importer {
  readonly warnings: ConvertWarning[] = [];
  /** Objects that failed in this run. One failure never stops the others; re-running retries them. */
  readonly failures: ImportFailure[] = [];
  /** Notion ids that failed (or were skipped) in pass 1; their descendants are skipped too. */
  private readonly notCreated = new Set<string>();

  /** Confluence titles, unique within the export (see planTitles). */
  private readonly titles: Map<string, string>;
  /** Released objects the migration account was added back to, to write them (see applyRestrictions). */
  private readonly regranted = new Set<string>();
  /** Objects already warned about an ownerOnly rule without an owner (restrictionsFor runs often). */
  private readonly ownerWarned = new Set<string>();

  constructor(private readonly d: ImportDeps) {
    this.titles = planTitles(d.store, (id) => d.spaces.spaceIdFor(id));
  }

  private titleOf(obj: ExportedPage | ExportedDatabase): string {
    return this.titles.get(obj.id) ?? (obj.title || "Untitled");
  }


  async run(opts: ImportOptions = {}): Promise<void> {
    // Databases still to be created: one this large is better split first (databaseSplits). A
    // created one that grew too large fails with a 413 that says so.
    for (const e of largeDatabases(this.d.store, (id) => !!this.d.state.get(id))) this.d.log(`warning: ${describeLargeDatabase(e)}`);
    try {
      await this.pass1(opts);
      await this.pass2(opts);
      if (!opts.dryRun) await this.pass3();
    } finally {
      // Written even when a pass throws, so what did happen is not lost. A dry run writes
      // nothing, so it keeps the report of the last real run.
      if (!opts.dryRun) await this.writeReport();
    }
    if (this.regranted.size)
      this.d.log(
        `${this.regranted.size} restricted pages/databases got the migration account back so they could be written; ` +
          "run release-restrictions again when the migration is done",
      );
    if (this.failures.length) {
      const created = this.failures.filter((f) => f.step === "create").length;
      this.d.log(
        `${this.failures.length} pages/databases failed (${created} not created, ${this.failures.length - created} bodies or comments not written); ` +
          `see ${join(this.d.config.outDir, "import-report.json")} and re-run import to retry them`,
      );
      process.exitCode = 1;
    }
  }

  private fail(obj: ExportedPage | ExportedDatabase, step: ImportFailure["step"], e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    this.failures.push({ notionId: obj.id, kind: obj.kind, title: this.titleOf(obj), step, error });
    this.d.log(`  ${obj.kind} "${this.titleOf(obj)}" failed (${step}): ${error}`);
  }

  private parentConfluenceId(obj: ExportedPage | ExportedDatabase): string | undefined {
    const pid = this.d.store.parentOf(obj);
    if (pid && this.d.spaces.sameSpaceAsParent(obj, pid)) {
      const mapped = this.d.state.get(pid);
      if (mapped) return mapped.confluenceId;
    }
    return this.d.spaces.rootParentFor(obj);
  }

  /** In a dry run nothing is created, so name the Notion parent that would be created first. */
  private describeDryRunParent(obj: ExportedPage | ExportedDatabase, parentId: string | undefined): string {
    const pid = this.d.store.parentOf(obj);
    const space = this.d.spaces.spaceIdFor(obj.id);
    const where = space === this.d.config.confluence.spaceId ? "" : ` in space ${this.d.spaces.keyOf(space) ?? space}`;
    const parent = pid && !this.d.state.get(pid) && this.d.spaces.sameSpaceAsParent(obj, pid) ? (this.d.store.pages.get(pid) ?? this.d.store.databases.get(pid)) : undefined;
    if (parent) return `${parent.kind} "${this.titleOf(parent)}" (created in this run)${where}`;
    return `${parentId ?? "(space root)"}${where}`;
  }

  async pass1(opts: ImportOptions): Promise<void> {
    const { state, log } = this.d;
    const all = this.d.store.topologicalOrder();
    const todo = all.filter((o) => !state.get(o.id)).length;
    log(`[1/3] pages and databases: ${all.length} in the export, ${all.length - todo} already in Confluence, ${todo} to create`);
    let done = 0;
    let checked = 0;
    const one = async (obj: ExportedPage | ExportedDatabase) => {
      // Without its parent an object would land at the space root: skip it until the parent exists.
      const blocked = this.d.store.ancestors(obj.id).find((a) => this.notCreated.has(a));
      if (blocked && !state.get(obj.id)) {
        this.notCreated.add(obj.id);
        this.fail(obj, "create", new Error(`skipped: its parent ${blocked} was not created`));
        return;
      }
      try {
        await createOne(obj);
      } catch (e) {
        if (!state.get(obj.id)) this.notCreated.add(obj.id);
        this.fail(obj, "create", e);
      }
    };
    const createOne = async (obj: ExportedPage | ExportedDatabase) => {
      const existing = state.get(obj.id);
      if (existing) {
        // Finish setup steps an earlier run may not have reached (crash right after create).
        if (!opts.dryRun) await this.secure(obj, existing.confluenceId);
        await this.placeSplitRow(obj, opts);
        if (++checked % 25 === 0) log(`  checked labels and restrictions of ${checked}/${all.length - todo} existing`);
        return;
      }
      const parentId = this.parentConfluenceId(obj);
      const spaceId = this.d.spaces.spaceIdFor(obj.id);
      if (opts.dryRun) {
        const renamed = this.titleOf(obj) !== objectBaseTitle(obj) ? ` (Notion title "${obj.title}" is used more than once)` : "";
        log(`[dry-run] create ${obj.kind} "${this.titleOf(obj)}"${renamed} under ${this.describeDryRunParent(obj, parentId)}`);
        return;
      }
      const created = await this.createObject(obj, spaceId, parentId);
      // Record first, so a failure in any later step never leads to a second copy.
      const isRow = obj.kind === "page" && obj.parent.type === "data_source_id";
      state.set(obj.id, {
        kind: obj.kind === "database" ? "database" : isRow ? "database-row" : "page",
        confluenceId: created.id,
        spaceId,
        ...(parentId && this.splitPartOf(obj) ? { parentId } : {}),
        ...(created.version ? { version: created.version } : {}),
        ...(created.webui ? { webui: created.webui } : {}),
      });
      await state.save();
      log(`  [${++done}/${todo}] ${created.adopted ? "adopted existing" : "created"} ${obj.kind} ${created.title} -> ${created.id}`);
      // Restrict while the content is still an empty stub.
      await this.secure(obj, created.id);
    };
    // A parent must exist before its children, so the tree is processed level by level;
    // objects on one level are independent and run in parallel (the client throttles requests).
    // A dry run stays sequential so its output reads in tree order.
    for (const level of this.levels(all)) await runPool(level, opts.dryRun ? 1 : this.d.config.confluence.concurrency, one);
    if (this.splitMoves) log(
        opts.dryRun
          ? `  [dry-run] up to ${this.splitMoves} row pages to move under their part of a split database (where each page is now is checked when importing)`
          : `  moved ${this.splitMoves} row pages under their part of a split database`,
      );
    await this.noteSplitOrigins(!!opts.dryRun);
  }

  /**
   * A database made before its Notion database was split is no longer used (nothing reads or
   * writes it). While it exists, say so, so it can be deleted once its row pages have moved.
   * Once it is deleted or in the trash, drop it from the state file, so this is said no more.
   */
  async noteSplitOrigins(dryRun: boolean) {
    const { store, state, log, client } = this.d;
    for (const [notionId, parts] of store.splits) {
      const old = state.get(notionId);
      if (!old) continue;
      if (!dryRun) {
        try {
          if (await this.dropIfGone(notionId, parts, old.confluenceId)) continue;
        } catch (e) {
          // Housekeeping only: it never stops the import.
          log(`  could not check database ${old.confluenceId} (made before the split of ${notionId}): ${(e as Error).message}`);
        }
      }
      const titles = parts.map((p) => `"${this.titleOf(store.databases.get(p)!)}"`).join(", ");
      log(
        `  database ${old.confluenceId} was made for Notion database ${notionId} before it was split into ${titles}; ` +
          `n2c no longer uses it. Once every row page has moved (no "move" failures), delete it in Confluence.`,
      );
    }
  }

  /** Drops the pre-split database from state once it is deleted; true when it was handled (dropped or warned). */
  private async dropIfGone(notionId: string, parts: string[], confluenceDbId: string): Promise<boolean> {
    const { store, state, log } = this.d;
    const gone = await this.whyGone(confluenceDbId);
    // Row pages not yet placed under their part may still sit under the old database. A
    // recorded parentId is set only after a move was read back (placeSplitRow); a row with no
    // state entry was never created, so it cannot be under the old database.
    const partIds = new Set(parts.map((p) => state.get(p)?.confluenceId).filter(Boolean));
    const unmoved = [...store.pages.values()].filter((p) => {
      const part = this.splitPartOf(p);
      const m = state.get(p.id);
      return part && parts.includes(part) && m && !(m.parentId && partIds.has(m.parentId));
    }).length;
    if (gone && unmoved) {
      log(
        `  warning: database ${confluenceDbId}, made for Notion database ${notionId} before it was split, ${gone}, ` +
          `but ${unmoved} row pages have not moved under their part yet and may have gone with it: restore it from the trash, then run import again`,
      );
      return true;
    }
    if (gone) {
      state.delete(notionId);
      await state.save();
      log(`  database ${confluenceDbId}, made for Notion database ${notionId} before it was split, ${gone}: removed it from the state file`);
      return true;
    }
    return false;
  }

  /**
   * TODO(verify): a trashed database reads with status "trashed" (as pages do), not as a 404.
   * Why a database counts as deleted ("is in the trash", "no longer exists"), or undefined when
   * it exists or that is not certain. A 404 can also come from a read that lags or a lost
   * permission, so it counts only when a second read a few seconds later says the same.
   */
  private async whyGone(confluenceDbId: string): Promise<string | undefined> {
    const status = async () => {
      try {
        return (await this.d.client.getDatabase(confluenceDbId)).status ?? "current";
      } catch (e) {
        return isNotFound(e) ? "not found" : "unknown"; // any other error: only a note, leave it
      }
    };
    const first = await status();
    if (first === "trashed") return "is in the trash";
    if (first !== "not found") return undefined;
    await new Promise((r) => setTimeout(r, this.goneRecheckMs));
    return (await status()) === "not found" ? "no longer exists" : undefined;
  }

  /** Pause before a database that answered 404 is read again (see whyGone). */
  goneRecheckMs = 5000;

  /** The part (of a split database) a row belongs to, or undefined. */
  private splitPartOf(obj: ExportedPage | ExportedDatabase): string | undefined {
    if (obj.kind !== "page") return undefined;
    const pid = this.d.store.parentOf(obj);
    return pid && this.d.store.databases.get(pid)?.splitOf ? pid : undefined;
  }

  /**
   * A row page of a database that was split after the row was created sits under the database
   * made before the split: move it under its part. Pages are moved, never recreated, so their
   * links, comments and history stay.
   */
  private async placeSplitRow(obj: ExportedPage | ExportedDatabase, opts: ImportOptions) {
    const part = this.splitPartOf(obj);
    const m = this.d.state.get(obj.id);
    if (!part || !m) return;
    const target = this.d.state.get(part)?.confluenceId;
    if (m.parentId && m.parentId === target) return;
    if (opts.dryRun) {
      this.splitMoves++;
      return;
    }
    if (!target) return; // the part was not created (its failure is reported)
    try {
      const current = (await this.d.client.getPage(m.confluenceId)).parentId;
      if (current !== target) {
        // The first move runs alone and is checked; if it fails, no other row is moved (moving
        // under a database worked on a live site, 2026-12-24, but stays guarded).
        const move = async () => {
          await this.d.client.movePage(m.confluenceId, target);
          const after = (await this.d.client.getPage(m.confluenceId)).parentId;
          if (after !== target) throw new Error(`moved, but its parent is ${after ?? "none"} instead of database ${target}`);
        };
        if (!this.firstMove) {
          this.firstMove = move();
          await this.firstMove;
        } else {
          await this.firstMove.catch(() => {
            throw new Error("not moved: the first move under a split database failed (see above)");
          });
          await move();
        }
        this.splitMoves++;
      }
      // A recorded entry is one of the database made before the split; the part gets new entries.
      this.d.state.update(obj.id, { parentId: target, entryId: undefined });
      await this.d.state.save();
    } catch (e) {
      this.fail(obj, "move", e);
    }
  }

  private firstMove?: Promise<void>;

  /** Row pages moved (dry run: to move) under their part of a split database in this run. */
  private splitMoves = 0;

  /** Groups objects by tree depth (parents first). */
  private levels(all: Array<ExportedPage | ExportedDatabase>): Array<Array<ExportedPage | ExportedDatabase>> {
    const { store } = this.d;
    const out: Array<Array<ExportedPage | ExportedDatabase>> = [];
    for (const o of all) {
      const depth = store.ancestors(o.id).filter((a) => store.has(a)).length;
      (out[depth] ??= []).push(o);
    }
    return out.filter(Boolean);
  }

  /** Labels and restrictions; both are skipped when already applied. */
  private async secure(obj: ExportedPage | ExportedDatabase, confluenceId: string) {
    await this.applyLabels(obj.id, confluenceId);
    await this.applyRestrictions(obj.id, confluenceId, obj.kind === "database" ? "database" : "page");
    if (obj.kind === "database" && !this.d.state.get(obj.id)?.sourceTagged) {
      await this.d.databases.tagSource(confluenceId, obj);
      this.d.state.update(obj.id, { sourceTagged: true });
      await this.d.state.save();
    }
  }

  /**
   * Creates the stub page or empty database under the planned title. On a title conflict it
   * adopts the existing object if it carries this object's notion-<id> label (left by an earlier
   * run that stopped before saving state); otherwise it falls back to an id suffix.
   */
  private async createObject(
    obj: ExportedPage | ExportedDatabase,
    spaceId: string,
    parentId: string | undefined,
  ): Promise<{ id: string; title: string; webui?: string; version?: number; adopted?: boolean }> {
    const adopt = async (title: string) => {
      const key = this.d.spaces.keyOf(spaceId);
      const found =
        obj.kind === "database"
          ? key
            ? await this.d.client.findDatabaseByTitle(key, title)
            : undefined
          : await this.d.client.findPageByTitle(spaceId, title);
      if (!found) return undefined;
      // Something this migration already maps to another Notion object is never taken over.
      if (this.d.state.entries().some(([nid, o]) => nid !== obj.id && o.confluenceId === found)) return undefined;
      // A page this account may not read (403/404/410) is not ours: it leaves the body check, and
      // then a suffixed title. v1 labels also answer 410 for a live database (seen 2026-12-23), so a
      // database whose labels cannot be read goes on to the check below as one without labels.
      // Other errors fail the object, to be retried on the next run.
      const unreadable = (e: unknown) => {
        const st = errorStatus(e);
        if (st === 403 || st === 404 || st === 410) return undefined;
        throw e;
      };
      const labels = (await this.d.client.getLabelNames(found, obj.kind).catch(unreadable)) ?? [];
      if (labels.includes(notionIdLabel(obj.id))) return found;
      if (obj.kind === "page" && ((await this.d.client.getPageStorage(found).catch(unreadable)) ?? "").includes(stubMarker(obj.id))) return found;
      // A database cannot carry a marker at creation. One left by a run killed right after
      // creating it has no labels yet, was made by this account under the same parent, and
      // holds nothing but blank entries: take it over instead of leaving it next to a copy.
      if (obj.kind === "database" && !labels.length) {
        const info = await this.d.client.getDatabase(found).catch(unreadable);
        const entries = info && (await this.d.client.getAllDatabaseEntries<ApiEntry>(found).catch(unreadable));
        if (!info || !entries) return undefined;
        if (info.authorId === (await this.d.client.currentAccountId()) && (info.parentId ?? undefined) === (parentId ?? undefined) && entries.every(isBlankEntry)) return found;
      }
      return undefined;
    };
    const planned = this.titleOf(obj);
    let adoptedId: string | undefined;
    const created = await withUniqueTitle(
      planned,
      obj.id,
      async (title) => {
        if (obj.kind === "database") {
          const d = await this.d.databases.create({ ...obj, title }, { spaceId, parentId });
          return { id: d.id, title, webui: d.webui };
        }
        // The Notion id in the stub marks it as ours from the moment it exists, so a stub left
        // by an interrupted run (or a retried request) is adopted rather than duplicated.
        const stub = doc([paragraph([text(`(migrating… ${stubMarker(obj.id)})`)])]);
        const pg = await this.d.client.createPage({ spaceId, parentId, adf: stub, title });
        return { id: pg.id, title: pg.title, webui: pg._links?.webui, version: pg.version.number };
      },
      async (title) => {
        adoptedId = await adopt(title);
        return adoptedId !== undefined;
      },
      maxTitle(obj.kind),
    ).catch((e) => {
      if (e instanceof AdoptSignal) return undefined;
      throw e;
    });
    if (created) {
      if (created.title !== planned)
        this.warnings.push({ pageId: obj.id, kind: "other", message: `"${planned}" is already used in the space by other content; created as "${created.title}"` });
      return created;
    }
    const id = adoptedId!;
    if (obj.kind === "database") return { id, title: planned, adopted: true };
    const pg = await this.d.client.getPage(id);
    return { id, title: pg.title, webui: pg._links?.webui, version: pg.version.number, adopted: true };
  }

  async pass2(opts: ImportOptions): Promise<void> {
    const { state, store, log } = this.d;
    // Labels and restrictions were handled in pass 1 (right after creation, and on every run).
    const pages = store.topologicalOrder().filter((o): o is ExportedPage => o.kind === "page" && !!state.get(o.id));
    // Notion's edit time has minute precision: a page edited again within the same minute keeps
    // it, so the exported content is compared too.
    const toWrite = pages.filter((o) => {
      const m = state.get(o.id)!;
      if (opts.force || !m.bodyWritten || m.notionLastEditedTime !== o.lastEditedTime) return true;
      // Links and embeds of a database split after the page was written still point at the
      // database made before the split.
      if (!m.splitLinked && this.d.store.referencesSplit(o)) return true;
      if (m.bodyHash !== undefined && m.bodyHash !== bodyHash(o)) return true;
      // Written before row pages without their database got the properties table.
      if (!m.rowProperties && isRowWithoutDatabase(o, this.d.store)) return true;
      // A link target migrated since the body was written, or a link not recognized before.
      return (m.linksResolved ?? NO_LINKS) !== this.linksResolved(o);
    });
    log(`[2/3] page bodies: ${toWrite.length} to write, ${pages.length - toWrite.length} up to date`);
    if (opts.dryRun) return;
    let done = 0;
    const wrote = async (obj: ExportedPage) => {
      if (this.d.store.referencesSplit(obj)) {
        state.update(obj.id, { splitLinked: true });
        await state.save();
      }
      log(`  [${++done}/${toWrite.length}] wrote body ${obj.title}`);
    };
    // Pages are independent once they all exist (pass 1); write several at a time.
    // When the connection breaks, every write in flight fails with it, also those that did
    // nothing wrong: one request made Confluence drop the connection on each run, and took the
    // same 6–8 neighbours with it (seen 2026-12-14). Those are written again afterwards, one at a
    // time. Writing a body again rereads the page version and skips attachments and comments
    // recorded as done; a write that was applied but not recorded is repeated, which adds a page
    // version or an attachment version (harmless). Not when posting comments broke: a comment
    // applied but not recorded would be posted twice. Not after a connect failure either: the
    // gate has already waited for the site (see NetworkGate).
    const broken: ExportedPage[] = [];
    await runPool(toWrite, this.d.config.confluence.concurrency, (obj) =>
      this.writeBody(obj).then(
        () => wrote(obj),
        (e) => {
          if (!isTransportError(e) || isConnectError(e) || e instanceof CommentsError) return this.fail(obj, "body", e);
          log(`  page "${this.titleOf(obj)}": the connection broke while writing it (${e instanceof Error ? e.message : String(e)}); writing it again after the others`);
          broken.push(obj);
        },
      ),
    );
    if (broken.length) log(`  writing ${broken.length} bodies again, one at a time (the connection broke while they were written)`);
    for (const obj of broken) {
      await this.writeBody(obj)
        .then(() => wrote(obj))
        .catch((e) => this.fail(obj, "body", e));
    }
    // Comments added in Notion do not change a page's edit time, so pages whose body is up to
    // date can still have comments to post.
    const writing = new Set(toWrite.map((o) => o.id));
    const commented = pages.filter((o) => {
      const m = state.get(o.id)!;
      if (writing.has(o.id) || !m.bodyWritten || !m.commentsWritten) return false;
      const posted = new Set(m.commentsWritten);
      return o.comments.some((c) => !posted.has(c.id));
    });
    if (commented.length) log(`  posting new comments on ${commented.length} pages`);
    await runPool(commented, this.d.config.confluence.concurrency, async (obj) => {
      const id = state.get(obj.id)!.confluenceId;
      try {
        await this.applyRestrictions(obj.id, id, "page", true);
        await this.writeComments(obj, id);
      } catch (e) {
        this.fail(obj, "comments", e);
      }
    });
  }

  private async writeBody(obj: ExportedPage) {
    const { state } = this.d;
    const mapped = state.get(obj.id)!;
    await this.applyRestrictions(obj.id, mapped.confluenceId, "page", true);
    await this.uploadAttachments(obj);
    const client = await this.d.authors.clientFor(obj);
    const links = new Map<string, string>();
    const ctx = this.context(obj, links);
    const adf = convertPage(obj.blocks, ctx, [...this.d.authors.prefixNodes(obj), ...this.rowProperties(obj, ctx)]);
    const current = await client.getPage(mapped.confluenceId);
    const write = (title: string) =>
      client.updatePage({
        id: mapped.confluenceId,
        title,
        adf,
        version: current.version.number + 1,
        message: `Notion ${obj.id} (${obj.lastEditedTime})`,
      });
    // A page renamed in Notion is renamed here too, with the same suffixes as at creation when
    // the title is taken. Only a change of the Notion title itself renames: the planned title
    // also depends on other pages (duplicates), which must not rename a page already migrated.
    // Pages written before the Notion title was recorded keep their title once.
    const wanted = this.titleOf(obj);
    const renamedInNotion = mapped.notionTitle !== undefined && mapped.notionTitle !== obj.title;
    const keep = !renamedInNotion || titleCandidates(wanted, obj.id).includes(current.title);
    const updated = keep ? await write(current.title) : await withUniqueTitle(wanted, obj.id, write);
    if (updated.title !== current.title) this.d.log(`  renamed "${current.title}" to "${updated.title}"`);
    await this.d.authors.afterWrite(obj, mapped.confluenceId);
    try {
      await this.writeComments(obj, mapped.confluenceId);
    } catch (e) {
      throw new CommentsError(e);
    }
    state.update(obj.id, {
      version: updated.version.number,
      bodyWritten: true,
      notionLastEditedTime: obj.lastEditedTime,
      notionTitle: obj.title,
      bodyHash: bodyHash(obj),
      linksResolved: linksKey(links),
      ...(isRowWithoutDatabase(obj, this.d.store) ? { rowProperties: true } : {}),
    });
    await state.save();
  }

  /**
   * Where the links of a page go, as linksKey(): compared with the state to find bodies written
   * before a link target was migrated.
   */
  private linksResolved(page: ExportedPage): string | undefined {
    const links = new Map<string, string>();
    try {
      const ctx = { ...this.context(page, links), warn: () => {} };
      convertPage(page.blocks, ctx, this.rowProperties(page, ctx));
    } catch {
      // Undefined: written again, so that the write reports the problem for this page alone.
      return undefined;
    }
    return linksKey(links);
  }

  /**
   * A row page whose database is not migrated (only the page is, e.g. listed in rootIds) keeps
   * its properties as a table at the top: there is no database entry to hold them.
   */
  private rowProperties(page: ExportedPage, ctx: ConvertContext): AdfNode[] {
    return rowPropertiesPrefix(page, this.d.store, ctx);
  }

  /** `links`: filled with each Notion id that resolves and where it goes. */
  private context(page: ExportedPage, links?: Map<string, string>): ConvertContext {
    const { state, client, users } = this.d;
    const record = <T extends { url: string } | undefined>(notionId: string, hit: T): T => {
      if (hit) links?.set(normalizeNotionId(notionId), hit.url);
      return hit;
    };
    return {
      pageId: page.id,
      codeBlockStyle: this.d.config.convert.codeBlockStyle,
      resolveUser: (id, name) => users.resolve(id, name),
      resolvePage: (notionId) => record(notionId, this.resolvePageUrl(notionId)),
      resolveDatabase: (notionId) => record(notionId, this.resolveDatabaseEmbed(notionId)),
      // Recorded among the links, so that a body is written again when a target is found deleted.
      deletedTarget: (notionId) => {
        const deleted = this.d.store.trashedTarget(notionId);
        if (deleted) links?.set(normalizeNotionId(notionId), "deleted in Notion");
        return deleted;
      },
      linkedView: (notionId) => this.d.store.linkedViewLinks(notionId),
      resolveMedia: (block: ExportedBlock) => {
        if (!block._localFile) return undefined;
        const m = state.get(page.id);
        const a = m?.attachments?.[block._localFile];
        if (!a || !m) return undefined;
        return { fileId: a.fileId, collection: `contentId-${m.confluenceId}`, fileName: basename(block._localFile) };
      },
      warn: (w) => this.warnings.push({ pageId: page.id, ...w }),
    };
  }

  /** The Confluence URL of a migrated page or database; undefined when it is not migrated. */
  private resolvePageUrl(notionId: string): { url: string } | undefined {
    const { state, client } = this.d;
    // A link to a linked view goes to the database it shows.
    const view = this.d.store.linkedViews.get(normalizeNotionId(notionId));
    const id = view ? view.sourceId && this.d.store.canonicalId(view.sourceId) : this.d.store.canonicalId(notionId);
    const m = id ? state.get(id) : undefined;
    if (m?.webui) return { url: `${client.baseUrl}/wiki${m.webui}` };
    if (m?.kind === "database") return this.resolveDatabaseUrl(id!);
    if (m) return { url: client.pageUrl(m.confluenceId) };
    // A view's source outside this export is dropped from `sourceId`; another space may have it.
    return this.resolveInOtherSpaces(view ? (this.d.store.linkedViewSource(notionId) ?? notionId) : notionId);
  }

  /** A page or database another space migrated (`linkStates`); same site. */
  private resolveInOtherSpaces(notionId: string): { url: string } | undefined {
    const m = this.otherSpacesObject(notionId);
    if (!m) return undefined;
    if (m.webui) return { url: `${this.d.client.baseUrl}/wiki${m.webui}` };
    // A database URL needs its space key, which only the webui link gives.
    return m.kind === "database" ? undefined : { url: this.d.client.pageUrl(m.confluenceId) };
  }

  private otherSpacesObject(notionId: string) {
    const id = normalizeNotionId(notionId);
    for (const other of this.d.linkedStates ?? []) {
      const m = other.get(id);
      if (m) return m;
    }
    return undefined;
  }

  /** A migrated database to embed; a linked view resolves to the database it shows. */
  private resolveDatabaseEmbed(notionId: string): { url: string; isInline: boolean; title?: string } | undefined {
    const { state, client } = this.d;
    const target = this.d.store.databaseTarget(notionId);
    if (target.id === undefined) {
      // A linked view of a database outside this export, which another space may have migrated.
      const source = target.linkedView ? this.d.store.linkedViewSource(notionId) : undefined;
      const other = source ? this.otherSpacesObject(source) : undefined;
      const view = this.d.store.linkedViews.get(normalizeNotionId(notionId))?.view;
      return other?.kind === "database" && other.webui ? { url: `${client.baseUrl}/wiki${other.webui}`, isInline: view?.isInline ?? false } : undefined;
    }
    const id = target.id;
    const m = state.get(id);
    if (!m) {
      // A linked view of a database that another space migrated (`linkStates`).
      const other = this.otherSpacesObject(id);
      return other?.kind === "database" && other.webui ? { url: `${client.baseUrl}/wiki${other.webui}`, isInline: target.isInline } : undefined;
    }
    if (m.kind !== "database") return undefined;
    const db = this.d.store.databases.get(id);
    const url = m.webui ? `${client.baseUrl}/wiki${m.webui}` : this.resolveDatabaseUrl(id)?.url;
    if (!url) return undefined;
    return { url, isInline: target.isInline, title: db ? this.titleOf(db) : undefined };
  }

  private async uploadAttachments(page: ExportedPage) {
    const { state, client } = this.d;
    const mapped = state.get(page.id)!;
    const files: string[] = [];
    const walk = (bs: ExportedBlock[]) => {
      for (const b of bs) {
        if (b._localFile) files.push(b._localFile);
        if (b._children) walk(b._children);
      }
    };
    walk(page.blocks);
    for (const list of Object.values(page._propertyFiles ?? {})) files.push(...list);
    const root = exportPaths(this.d.config.outDir).root;
    const attachments = { ...(mapped.attachments ?? {}) };
    const maxBytes = this.d.config.confluence.maxAttachmentMB * 1024 * 1024;
    for (const rel of files) {
      // A file replaced in Notion is exported again under the same name, so the content decides.
      const hash = await fileHash(join(root, rel));
      const known = attachments[rel];
      if (known && known.sha256 === hash) continue;
      if (known && !known.sha256) {
        // Uploaded before hashes were kept: taken to be the file on disk.
        attachments[rel] = { ...known, sha256: hash };
      } else {
        // Over the site's limit the upload fails with 500 and Confluence drops the connection,
        // failing every request in flight with it (seen with a 140 MB video, 2026-12-14).
        const upload = await this.uploadable(page, rel, hash, maxBytes, !!known);
        if (!upload) continue;
        // Same file name: Confluence adds a new version of the attachment.
        const a = await client.uploadAttachment(mapped.confluenceId, upload.path, upload.name);
        attachments[rel] = { attachmentId: a.id, fileId: a.fileId, sha256: hash };
      }
      state.update(page.id, { attachments });
      await state.save();
    }
  }

  /** Videos compressed in this run, by content hash: pages sharing a video compress it once. */
  private readonly compressing = new Map<string, Promise<{ ok: boolean; reason?: string }>>();

  /**
   * The file to upload for an exported file: the file itself when it is within the site's
   * limit; a video over it compressed to fit (cached in out/compressed/ by content hash);
   * nothing, with an unresolved-file warning, for any other file over it. Its block then shows
   * the file name.
   */
  private async uploadable(
    page: ExportedPage,
    rel: string,
    hash: string,
    maxBytes: number,
    uploadedBefore: boolean,
  ): Promise<{ path: string; name: string } | undefined> {
    const path = join(exportPaths(this.d.config.outDir).root, rel);
    const { size } = await stat(path);
    if (size <= maxBytes) return { path, name: basename(rel) };
    const mb = (n: number) => `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;
    const over = `${basename(rel)} is ${mb(size)}, over confluence.maxAttachmentMB (${mb(maxBytes)})`;
    let reason = "not a video, so it cannot be compressed";
    if (isVideoFile(rel)) {
      const out = join(this.d.config.outDir, "compressed", `${hash}-${this.d.config.confluence.maxAttachmentMB}.mp4`);
      const cached = await stat(out).then(
        (st) => st.size <= maxBytes,
        () => false,
      );
      if (cached) return { path: out, name: compressedName(rel) };
      let job = this.compressing.get(out);
      if (!job) {
        this.d.log(`  ${over}: compressing it to fit (ffmpeg; this can take minutes)…`);
        job = compressVideo(path, out, maxBytes);
        this.compressing.set(out, job);
        // A failure is reported now and tried again on the next run, not cached for the others.
        void job.then((r) => {
          if (!r.ok) this.compressing.delete(out);
        });
      }
      const r = await job;
      if (r.ok) return { path: out, name: compressedName(rel) };
      reason = `could not compress it: ${r.reason}`;
    }
    const message = `${over}; ${reason}. Not uploaded${uploadedBefore ? " (the version uploaded earlier stays)" : ""}`;
    if (!this.warnings.some((w) => w.pageId === page.id && w.message === message)) this.warnings.push({ pageId: page.id, kind: "unresolved-file", message });
    return undefined;
  }

  /**
   * Posts each Notion comment once. Posted ids are saved one by one, so a run interrupted halfway
   * resumes without duplicates, and comments added in Notion later are posted on a re-run. Pages
   * whose body was written before ids were tracked count as having all their comments posted.
   */
  private async writeComments(page: ExportedPage, confluencePageId: string) {
    const { state } = this.d;
    const m = state.get(page.id);
    const legacy = m?.bodyWritten && !m.commentsWritten;
    if (legacy) {
      state.update(page.id, { commentsWritten: page.comments.map((c) => c.id) });
      await state.save();
      return;
    }
    const done = new Set(m?.commentsWritten ?? []);
    const todo = page.comments.filter((c) => !done.has(c.id));
    if (!todo.length) {
      // Recorded even when empty: "no list" is what marks a page written by an older version.
      if (!m?.commentsWritten) {
        state.update(page.id, { commentsWritten: [] });
        await state.save();
      }
      return;
    }
    const client = await this.d.authors.clientFor(page);
    for (const c of todo) {
      const author = this.d.users.resolve(c.createdBy);
      const ctx = this.context(page);
      const body = doc([
        paragraph([
          text(`Original author: `),
          author.accountId ? { type: "mention", attrs: { id: author.accountId, text: `@${author.name}` } } : text(author.name),
          text(` (${c.createdTime})`),
          ...(c.blockId ? [text(c.blockExcerpt ? ` on "${c.blockExcerpt}"` : " on a block of the page")] : []),
        ]),
        paragraph(convertRichText(c.richText, ctx)),
      ]);
      await client.createFooterComment(confluencePageId, body);
      done.add(c.id);
      state.update(page.id, { commentsWritten: [...done] });
      await state.save();
    }
  }

  /** Fallback when the API gave no webui link: built from the space key. */
  private resolveDatabaseUrl(notionId: string): { url: string } | undefined {
    const m = this.d.state.get(notionId);
    const key = m && this.d.spaces.keyOf(m.spaceId ?? this.d.config.confluence.spaceId);
    if (!m || !key) return undefined;
    return { url: `${this.d.client.baseUrl}/wiki/spaces/${encodeURIComponent(key)}/database/${m.confluenceId}` };
  }

  /** Database fields and entries (UI automation, parallel per database). */
  dbJobs(): DbJob[] {
    const jobs: DbJob[] = [];
    for (const db of this.d.store.databases.values()) {
      const m = this.d.state.get(db.id);
      if (!m) continue;
      const rows = db.dataSources.flatMap((ds) =>
        ds.rowIds.map((id) => this.d.store.pages.get(normalizeNotionId(id))).filter((p): p is ExportedPage => !!p),
      );
      jobs.push({ db, confluenceDbId: m.confluenceId, rows });
    }
    return jobs;
  }

  async pass3(): Promise<void> {
    const jobs = this.dbJobs();
    this.d.log(`[3/3] database fields and rows: ${jobs.length} databases, ${jobs.reduce((n, j) => n + j.rows.length, 0)} rows`);
    if (!jobs.length) return;
    if (!this.d.fillDatabases) {
      for (const j of jobs)
        this.warnings.push({ pageId: j.db.id, kind: "other", message: `database "${j.db.title}": fields and entries not migrated (--skip-db-content)` });
      return;
    }
    // One database failing here must not keep the others from being filled.
    const ready: DbJob[] = [];
    for (const j of jobs) {
      try {
        await this.applyRestrictions(j.db.id, j.confluenceDbId, "database", true);
        ready.push(j);
      } catch (e) {
        this.fail(j.db, "body", e);
      }
    }
    await this.d.fillDatabases(ready);
  }

  restrictionsFor(notionId: string): RestrictionSet | undefined {
    // Nearest matching rule wins (same tree logic as the space mapping).
    const hit = nearestRule(this.d.store, notionId, this.d.config.restrictions);
    if (hit) {
      const { rule, at: id } = hit;
      if (!rule.ownerOnly) return { read: rule.read, update: rule.update };
      // Owner = the Notion creator of the object the rule names (e.g. the private page).
      const root = this.d.store.pages.get(id) ?? this.d.store.databases.get(id);
      const ownerNotionId = root?.createdBy;
      const owner = ownerNotionId ? this.d.users.resolve(ownerNotionId).accountId : undefined;
      if (!owner && !this.ownerWarned.has(notionId)) {
        this.ownerWarned.add(notionId);
        // Never fall back to "no restriction": keep it to the migration account and report.
        this.warnings.push({
          pageId: notionId,
          kind: "other",
          message: `ownerOnly: the owner of ${id} has no Atlassian account mapping; restricted to the migration account only`,
        });
      }
      const set = { users: owner ? [owner] : [], groups: [] as string[] };
      return { read: set, update: set };
    }
    return undefined;
  }

  /**
   * Removes the migration account from the restrictions applied by this tool (after the migration).
   * Skips anything that would end up with no one listed, because an empty restriction means "open".
   */
  async releaseRestrictions(): Promise<{ released: number; skipped: number; viewOnly: number }> {
    let released = 0;
    let skipped = 0;
    /** Released with a view restriction and no edit restriction: no one listed can edit them. */
    let viewOnly = 0;
    for (const [notionId, m] of this.d.state.entries()) {
      if (!this.d.store.has(notionId)) {
        // Gone from the export (e.g. moved to notion/removed/): its place in the tree, and so its
        // rule, is unknown.
        skipped++;
        this.d.log(`kept the migration account on ${m.confluenceId} (${notionId} is no longer in the export)`);
        continue;
      }
      const rule = this.restrictionsFor(notionId);
      if (!rule) continue;
      const empty = (s?: { users: string[]; groups: string[] }) => !s || s.users.length + s.groups.length === 0;
      if ((rule.read && empty(rule.read)) || (rule.update && empty(rule.update))) {
        skipped++;
        this.d.log(`kept the migration account on ${m.confluenceId} (no one else is listed for ${notionId})`);
        continue;
      }
      // A read-only rule had an edit restriction naming the migration account (applyRestrictions):
      // say "no edit restriction" outright rather than leave it out, in case an endpoint keeps
      // what a request does not mention. TODO(verify): whether the page and database endpoints
      // replace the whole set either way.
      const sent = rule.read && !rule.update ? { ...rule, update: { users: [], groups: [] } } : rule;
      if (m.kind === "database") await this.d.databases.setPermissions(m.confluenceId, sent);
      else await this.d.client.setRestrictions(m.confluenceId, sent);
      if (rule.read && !rule.update) viewOnly++;
      this.d.state.update(notionId, { restrictionsApplied: JSON.stringify(rule), restrictionsReleased: true });
      await this.d.state.save();
      released++;
    }
    return { released, skipped, viewOnly };
  }

  /** Labels make migrated content findable: CQL `label = "notion-<id>"` or `label = "from-notion"`. */
  private async applyLabels(notionId: string, confluenceId: string) {
    if (!this.d.config.convert.labels || this.d.state.get(notionId)?.labeled) return;
    await this.d.client.addLabels(confluenceId, [MIGRATED_LABEL, notionIdLabel(notionId)]);
    this.d.state.update(notionId, { labeled: true });
    await this.d.state.save();
  }

  /**
   * `regrant`: the object is about to be written. After `release-restrictions` the migration
   * account is kept out of an unchanged rule, except for objects that have to be written again;
   * those get it back and are counted, so the run can say to release again.
   */
  private async applyRestrictions(notionId: string, confluenceId: string, kind: "page" | "database", regrant = false) {
    const rule = this.restrictionsFor(notionId);
    if (!rule) return;
    const m = this.d.state.get(notionId);
    if (m?.restrictionsReleased) {
      if (m.restrictionsApplied === JSON.stringify(rule) && !regrant) return;
      // Either written now or its rule changed: the account comes back and needs releasing again.
      this.regranted.add(notionId);
    }
    // Keep the migration account in every restriction: later passes, re-runs and verify still
    // have to read and write these pages and databases. A rule that restricts only viewing still
    // gets an edit restriction naming the account: on Confluence Cloud a page restricted for
    // viewing with no edit restriction cannot be edited even by those listed as viewers (seen on
    // a live site, 2026-12-14: bodies 404, attachments 403; the permission check said read yes,
    // update no). `release-restrictions` drops it again. TODO(verify): that the edit restriction
    // lets the bodies be written, and that databases behave the same way.
    const self = await this.d.client.currentAccountId();
    const withSelf = (s?: { users: string[]; groups: string[] }) => s && { ...s, users: [...new Set([...s.users, self])] };
    const r = { read: withSelf(rule.read), update: withSelf(rule.update ?? (rule.read ? { users: [], groups: [] } : undefined)) };
    const applied = JSON.stringify(r);
    if (this.d.state.get(notionId)?.restrictionsApplied === applied && !this.d.state.get(notionId)?.restrictionsReleased) return;
    if (kind === "page") await this.d.client.setRestrictions(confluenceId, r);
    else await this.d.databases.setPermissions(confluenceId, r);
    this.d.state.update(notionId, { restrictionsApplied: applied, restrictionsReleased: false });
    await this.d.state.save();
  }

  private async writeReport() {
    const dir = this.d.config.outDir;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "import-report.json"), JSON.stringify({ failures: this.failures, warnings: this.warnings }, null, 2));
  }
}

/** Text put into stub pages so they can be recognised as this object's (see createObject). */
export const stubMarker = (notionId: string) => `n2c:${notionId.replaceAll("-", "").toLowerCase()}`;

/** Thrown inside withUniqueTitle when an existing object was adopted instead of creating one. */
class AdoptSignal extends Error {}

/**
 * Confluence requires page titles, and database titles, to be unique per space. On a title
 * conflict, first ask `adopt` whether the existing object is ours; else retry with part of the
 * Notion id appended, then with all of it. The tail of the id is used because ids in one
 * workspace often share their leading characters.
 */
/** The titles withUniqueTitle tries, in order: an object holding any of them is up to date. */
export function titleCandidates(title: string, notionId: string, max = MAX_TITLE): string[] {
  const compact = notionId.replaceAll("-", "");
  return [fitTitle(title, "", max), fitTitle(title, ` (${compact.slice(-8)})`, max), fitTitle(title, ` (${compact})`, max)];
}

export async function withUniqueTitle<T>(
  title: string,
  notionId: string,
  create: (title: string) => Promise<T>,
  adopt?: (title: string) => Promise<boolean>,
  max = MAX_TITLE,
): Promise<T> {
  const candidates = titleCandidates(title, notionId, max);
  for (const [i, candidate] of candidates.entries()) {
    try {
      return await create(candidate);
    } catch (e) {
      const conflict = errorStatus(e) === 400 && /title/i.test(errorBodyText(e));
      if (!conflict) throw e;
      if (adopt && (await adopt(candidate))) throw new AdoptSignal(candidate);
      if (i === candidates.length - 1) throw e;
    }
  }
  throw new Error("unreachable");
}

/**
 * The attachment name of a compressed video: unlike the plain "<name>.mp4" it cannot be the
 * name of another file of the page, which the upload would turn into a new version of it.
 */
function compressedName(rel: string): string {
  return `${basename(rel, extname(rel))}-compressed.mp4`;
}

async function fileHash(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** linksKey() of a page without resolved links. */
const NO_LINKS = linksKey(new Map());

/** Where a body's links went, in a form to compare (see ObjectState.linksResolved). */
export function linksKey(links: ReadonlyMap<string, string>): string {
  const sorted = [...links].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

/** What a body write depends on from the export: a change means the body must be written again. */
export function bodyHash(page: ExportedPage): string {
  // Notion-hosted files come with signed URLs that change on every export; the local copy is
  // what is uploaded (and has its own hash), so those URLs are left out.
  const stable = (_k: string, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) && "expiry_time" in v ? { ...(v as object), url: undefined, expiry_time: undefined } : v;
  return createHash("sha256").update(JSON.stringify([page.title, page.blocks, page.properties], stable)).digest("hex");
}
