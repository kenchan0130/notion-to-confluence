import pWaitFor, { TimeoutError } from "p-wait-for";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ConfluenceClient, isNotFound } from "../confluence/client.js";
import type { ExportedDatabase, ExportedPage } from "../notion/model.js";
import type { MigrationState } from "../state.js";
import type { UserDirectory } from "../users.js";
import type { ExportStore } from "../export-store.js";
import type { BrowserBackend } from "../browser/backend.js";
import { CellMissedError, DatabaseUi } from "../browser/db-ui.js";
import { runPool } from "../browser/pool.js";
import { normalizeNotionId } from "../notion/ids.js";
import { chunk } from "es-toolkit";
import { toCsv } from "./csv.js";
import { compareEntries, indexByNotionId, isBlankEntry, isPlaceholderEntry, type ApiEntry, type ApiField, type Mismatch } from "./compare.js";
import { pasteCell, pasteTable, type PasteUrls } from "./paste.js";
import { EXTRA_COLUMNS, csvFields, pasteFields, planFields, relationFields, type FieldPlan, type SchemaWarning } from "./schema.js";
import { cellValue, csvText, type CellValue, type ValueNote, type ValueResolvers } from "./values.js";

/** Text of the temporary entry that keeps the CSV import in "append" mode. */
const PLACEHOLDER = "n2c-placeholder (removed after the import)";

export interface DbJob {
  db: ExportedDatabase;
  confluenceDbId: string;
  rows: ExportedPage[];
}

export interface DbReport {
  notionId: string;
  title: string;
  confluenceDbId: string;
  schemaWarnings: SchemaWarning[];
  valueNotes: ValueNote[];
  mismatches: Mismatch[];
  missingRows: string[];
  missingFields: string[];
  /** Entries in Confluence that match no exported row (left in place, never deleted). */
  extraEntries: string[];
  /** Notion rows with more than one entry. */
  duplicates: Array<{ notionRowId: string; entryIds: string[] }>;
  error?: string;
}

export interface MigratorDeps {
  client: ConfluenceClient;
  store: ExportStore;
  state: MigrationState;
  users: UserDirectory;
  urls: PasteUrls;
  backend: BrowserBackend;
  concurrency: number;
  csvChunkRows: number;
  pasteChunkRows: number;
  outDir: string;
  log: (m: string) => void;
  /** Public API reads lag behind UI writes (observed 10s+). */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  /** How long a database that answers 404 to the read API is kept open and polled (default 3 minutes). */
  readApiWaitMs?: number;
  /**
   * Databases verified at once (default 16). Each poll reads fields and entries every few
   * seconds; too many at once queue behind the request pace past the poll timeout.
   */
  verifyConcurrency?: number;
}


/**
 * Fills Confluence databases (fields + entries) through the UI, in parallel
 * per database, then verifies every cell through the public API.
 *
 *   phase A (per DB, parallel): define fields → CSV append (creates entries)
 *            → map Notion ID → entryId → paste user/pageLink columns
 *   phase B (per DB, parallel): paste relation (entryLink) columns
 *   phase C: verify all cells via GET /databases/{id}/entries
 */
export class DatabaseMigrator {
  readonly reports = new Map<string, DbReport>();
  /** Databases that already matched the export: not opened, and their check is the verify result. */
  private readonly upToDate = new Set<string>();
  /** Databases changed through the UI in this run: only they wait for the API to catch up in verify. */
  private readonly touched = new Set<string>();

  constructor(private readonly d: MigratorDeps) {}

  plan(db: ExportedDatabase) {
    return planFields(
      db,
      this.d.store.allRowsOf(db),
      (dsId) => this.d.store.dataSourceToDb.get(normalizeNotionId(dsId)),
      // A relation to a split database cannot point at one Confluence database: it stays text.
      (dbId) => {
        const id = normalizeNotionId(dbId);
        if (this.d.store.splits.has(id) || this.d.store.databases.get(id)?.splitOf) return false;
        return !!this.d.state.get(id);
      },
    );
  }

  private report(job: DbJob): DbReport {
    let r = this.reports.get(job.db.id);
    if (!r) {
      r = {
        notionId: job.db.id,
        title: job.db.title,
        confluenceDbId: job.confluenceDbId,
        schemaWarnings: [],
        valueNotes: [],
        mismatches: [],
        missingRows: [],
        missingFields: [],
        extraEntries: [],
        duplicates: [],
      };
      this.reports.set(job.db.id, r);
    }
    return r;
  }

  resolvers(job: DbJob): ValueResolvers {
    const { state, users, store } = this.d;
    return {
      user: (id) => users.resolve(id),
      bodyPage: (rowId) => {
        const m = state.get(rowId);
        const p = store.pages.get(rowId);
        return m ? { id: m.confluenceId, title: p?.title ?? rowId } : undefined;
      },
      entry: (rowId) => {
        const id = normalizeNotionId(rowId);
        const m = state.get(id);
        return m?.entryId ? { entryId: m.entryId, title: store.pages.get(id)?.title ?? id } : undefined;
      },
      inMigration: (rowId) => store.pages.has(normalizeNotionId(rowId)),
      dataSourceName: (row) => {
        const ds = job.db.dataSources.find((d) => d.rowIds.map(normalizeNotionId).includes(row.id));
        return ds?.name ?? "";
      },
    };
  }

  /** Expected values of every planned cell, keyed by Notion row id then field name. */
  expected(job: DbJob, fields: FieldPlan[], notes: ValueNote[] = []): Map<string, Map<string, CellValue>> {
    const r = this.resolvers(job);
    const out = new Map<string, Map<string, CellValue>>();
    for (const row of job.rows) out.set(row.id, new Map(fields.map((f) => [f.name, cellValue(row, f, r, notes)])));
    return out;
  }

  private dbUrl(job: DbJob): string {
    const m = this.d.state.get(job.db.id);
    if (m?.webui) return `${this.d.urls.baseUrl}/wiki${m.webui}`;
    return `${this.d.urls.baseUrl}/wiki/spaces/${encodeURIComponent(this.d.urls.spaceKeyOf(job.confluenceDbId))}/database/${job.confluenceDbId}`;
  }

  async run(jobs: DbJob[]): Promise<void> {
    const { log, concurrency } = this.d;
    // API reads only. A database that fails the check takes the full path.
    log(`databases: comparing ${jobs.length} with the export through the API (can take minutes)…`);
    const checked = await runPool(jobs, concurrency, (job) => this.matchesExport(job));
    const current = new Set(checked.filter((r) => r.ok && r.value).map((r) => r.item));
    if (current.size) log(`databases: ${current.size} of ${jobs.length} already match the export; not opening them in the browser`);
    const a = await runPool(jobs.filter((j) => !current.has(j)), concurrency, (job) => this.phaseA(job));
    for (const r of a) if (!r.ok) this.fail(r.item, r.error);
    const okJobs = a.filter((r) => r.ok).map((r) => r.item);
    const b = await runPool(okJobs, concurrency, (job) => this.phaseB(job));
    for (const r of b) if (!r.ok) this.fail(r.item, r.error);
    // Only databases that were written are compared; failed ones would just wait out the poll timeout.
    const written = [...current, ...b.filter((r) => r.ok).map((r) => r.item)];
    if (written.length) log(`verifying ${written.length} databases through the API (it can lag the UI by a minute or two)…`);
    // Only API reads, several at once so that the waits for the API overlap. Not all at once:
    // hundreds of databases polling together queued their reads behind the request pace past
    // the poll timeout (seen 2026-12-14).
    const verified = await runPool(
      written,
      this.d.verifyConcurrency ?? 16,
      async (job) => {
        await this.verify(job).catch((e) => this.fail(job, e));
        const r = this.report(job);
        if (r.error) return;
        const bad = r.mismatches.length + r.missingRows.length + r.missingFields.length + r.duplicates.length;
        const extra = r.extraEntries.length ? ` (${r.extraEntries.length} entries not in the export, left in place)` : "";
        log(
          `  database "${job.db.title}": ${
            bad
              ? `${r.mismatches.length} values differ, ${r.missingRows.length} rows and ${r.missingFields.length} fields missing, ${r.duplicates.length} rows with duplicate entries`
              : "matches the export"
          }${extra}`,
        );
      },
    );
    for (const r of verified) if (!r.ok) this.fail(r.item, r.error);
    await this.writeReport();
    const failed = jobs.filter((j) => this.report(j).error).length;
    const differing = written.filter((j) => {
      const r = this.report(j);
      return !r.error && r.mismatches.length + r.missingRows.length + r.missingFields.length + r.duplicates.length > 0;
    }).length;
    log(
      `databases: ${jobs.length} processed, ${failed} failed, ${differing} differ from the export` +
        (failed || differing ? " (see out/database-report.json; re-run import to retry and repair)" : ""),
    );
    if (failed || differing) process.exitCode = 1;
  }

  private fail(job: DbJob, e: unknown) {
    let msg = e instanceof Error ? e.message : String(e);
    // The database read API answers 404 on sites where it is not available (seen on Standard),
    // and for a while on databases nobody has opened in a browser yet.
    if (/\b404\b.*\/databases\/\d+\/(fields|entries)/.test(msg))
      msg += " (the database read API is not available for it: it needs Confluence Premium, and a new database may need to be opened once in a browser first; see README Limitations)";
    if (/\b413\b.*\/databases\/\d+\//.test(msg) || /DATABASE_TOO_LARGE/.test(msg))
      msg += " (the database holds more than the API can read, about 1 MB: split it with databaseSplits; see README Limitations)";
    this.report(job).error = msg;
    this.d.log(`database "${job.db.title}" failed: ${msg}`);
  }

  /**
   * Whether a database set up by an earlier run already holds every field, row and value of the
   * export, read through the API. Then it needs no browser, and this check is its verify result.
   * Extra entries and duplicates are reported but do not count: the browser path leaves them too.
   */
  async matchesExport(job: DbJob): Promise<boolean> {
    const flags = this.d.state.get(job.db.id)?.db;
    const { fields, warnings } = this.plan(job.db);
    if (!flags?.fieldsDefined || !flags.pasteDone || (relationFields(fields).length && !flags.relationsDone)) return false;
    const apiFields = await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId);
    const types = new Set(apiFields.map((f) => `${f.name}:${f.type}`));
    if (!fields.every((f) => types.has(`${f.name}:${f.kind}`))) return false;
    const entries = await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId);
    if (entries.some((e) => isBlankEntry(e) || isPlaceholderEntry(e, PLACEHOLDER))) return false;
    const notes: ValueNote[] = [];
    const expected = this.expected(job, fields, notes);
    // Links to rows not yet in their database: phase B reports those.
    if ([...expected.values()].some((cells) => [...cells.values()].some((v) => v.kind === "entryLink" && v.pending?.length))) return false;
    const r = compareEntries({ fields, apiFields, entries, expected, entryIdOf: (rowId) => this.d.state.get(rowId)?.entryId });
    if (r.mismatches.length || r.missingRows.length || r.missingFields.length) return false;
    Object.assign(this.report(job), {
      schemaWarnings: warnings,
      valueNotes: notes,
      mismatches: [],
      missingRows: [],
      missingFields: [],
      extraEntries: r.extraEntries,
      duplicates: r.duplicates,
    });
    this.upToDate.add(job.db.id);
    return true;
  }

  // ---------- phase A ----------

  async phaseA(job: DbJob) {
    const { state, backend } = this.d;
    const { fields, warnings } = this.plan(job.db);
    this.report(job).schemaWarnings = warnings;
    const say = (m: string) => this.d.log(`  database "${job.db.title}": ${m}`);
    say(`opening (${job.rows.length} rows, ${fields.length} fields)`);
    const w = await backend.openWorker();
    try {
      let ui = await DatabaseUi.open(w.page, this.dbUrl(job));
      const flags = state.get(job.db.id)?.db ?? {};
      // A new database can answer 404 to the read API for a while; it became readable minutes
      // after being opened in a browser (seen 2026-12-10 and 2026-12-11), so it stays open while
      // the API is polled. Only before its fields are defined: a set-up database that answers 404
      // (e.g. deleted) fails at once. TODO(verify): whether keeping it open here is what helps.
      if (!flags.fieldsDefined) {
        const waited = await waitWhileNotFound(() => this.d.client.getAllDatabaseFields(job.confluenceDbId), {
          timeoutMs: this.d.readApiWaitMs ?? 180_000,
          onWait: (s) => say(`the database read API answers 404; keeping the database open and retrying for up to ${s} s`),
        });
        // The page sat idle meanwhile: start again from a fresh one.
        if (waited) {
          say("the database read API answers now");
          ui = await DatabaseUi.open(w.page, this.dbUrl(job));
        }
      }
      // The flag alone is not trusted: an interrupted or failed earlier run may have left fields
      // missing or unnamed. defineFields itself refuses to reset a database that has imported rows.
      let appended = false;
      if (!flags.fieldsDefined || !(await this.fieldsPresent(job, fields))) {
        appended = await this.defineFields(ui, job, fields);
        // New fields: phase B makes sure each entry link field points at its database again.
        state.update(job.db.id, { db: { ...state.get(job.db.id)!.db, relationsDone: false } });
        state.update(job.db.id, { db: { ...flags, fieldsDefined: true } });
        await state.save();
      }
      const imported = await this.importRows(ui, job, fields);
      ui = imported.ui;
      // A fresh grid after changes to its fields or rows; otherwise the open one is current.
      if (this.touched.has(job.db.id)) ui = await DatabaseUi.open(w.page, this.dbUrl(job));
      // Always driven by the API diff, so re-runs repair rows that are wrong or were added later.
      await this.pasteColumns(ui, job, fields, pasteFields(fields));
      // CSV columns of existing rows (e.g. edited by hand after an earlier run) are repaired by
      // paste too. Skipped right after an import: the API lags new rows, so they would look wrong.
      // Notion ID is the row key: a wrong one means another row, not a value to overwrite.
      // Fields appended to rows imported earlier are empty there: fill them now, also when new
      // rows came in this run (they are pasted with the values they already have).
      if (!imported.count || appended) {
        await this.pasteColumns(ui, job, fields, csvFields(fields).filter((f) => f.source.from !== "notionId"));
      }
      state.update(job.db.id, { db: { ...state.get(job.db.id)!.db, pasteDone: true } });
      await state.save();
    } finally {
      // Edits still being sent are lost when the page closes.
      await DatabaseUi.settle(w.page).catch(() => undefined);
      await w.close();
    }
  }

  /**
   * The Confluence title of an entry link's target database, as the field editor's picker lists
   * it (it may carry a suffix added at creation), read by the id we recorded.
   */
  private async relationTargetTitle(f: FieldPlan): Promise<string> {
    const targetId = f.relationTargetDatabaseId ? normalizeNotionId(f.relationTargetDatabaseId) : undefined;
    const confluenceId = targetId ? this.d.state.get(targetId)?.confluenceId : undefined;
    if (!confluenceId) throw new Error(`entry link "${f.name}": its target database was not created`);
    return (await this.d.client.getDatabase(confluenceId)).title;
  }

  private async fieldsPresent(job: DbJob, fields: FieldPlan[]): Promise<boolean> {
    const got = new Set((await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId)).map((f) => `${f.name}:${f.type}`));
    return fields.every((f) => got.has(`${f.name}:${f.kind}`));
  }

  /** Returns true when fields were appended to a database that already had rows. */
  async defineFields(ui: DatabaseUi, job: DbJob, fields: FieldPlan[]): Promise<boolean> {
    const [first, ...rest] = fields;
    if (!first) return false;
    // resetDefaults deletes fields and rows. If rows were already imported (they carry a
    // Notion ID), the fields exist: never reset, e.g. after the state file was lost or restored.
    const existing = await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId);
    const imported = await this.importedRows(job, existing);
    let rebuilt = false;
    if (imported) {
      if (await this.fieldsPresent(job, fields)) {
        this.d.log(`  database "${job.db.title}": rows already imported; keeping its fields`);
        return false;
      }
      // The Notion database gained properties since the import (e.g. after export --update):
      // add the new fields after the existing ones and keep the rows. Presence is read from the
      // grid (the API lags new fields); types from the API, for the fields it already knows.
      const typeOf = new Map(existing.map((x) => [x.name, x.type] as const));
      const conflicts = fields.filter((f) => typeOf.has(f.name) && typeOf.get(f.name) !== f.kind);
      if (!conflicts.length) {
        const shown = new Set(await ui.headerNames());
        const added = fields.filter((f) => !shown.has(f.name));
        for (const [i, f] of added.entries()) {
          this.d.log(`  database "${job.db.title}": adding new field ${i + 1}/${added.length}: ${f.name} (${f.kind})`);
          const relationTargetTitle = f.kind === "entryLink" ? await this.relationTargetTitle(f) : undefined;
          await ui.addField(f, { relationTargetTitle });
          this.touched.add(job.db.id);
        }
        // Paste and verify read fields through the API, which shows new fields late.
        if (added.length && !(await this.poll(`database "${job.db.title}"`, () => this.fieldsPresent(job, fields))))
          throw new Error(`the ${added.length} added fields did not appear in the public API`);
        return added.length > 0;
      }
      // An earlier run imported rows while the fields were wrong (Confluence replaced them with
      // the CSV columns). Those rows are copies of the export: delete them and rebuild.
      this.d.log(
        `  database "${job.db.title}": ${imported} rows were imported with fields of the wrong type (${conflicts.map((f) => f.name).join(", ")}); deleting them to rebuild`,
      );
      await ui.deleteAllEntries(); // waits until the grid shows no rows; the API catches up later
      rebuilt = true;
    }
    const say = (m: string) => this.d.log(`  database "${job.db.title}": ${m}`);
    say(`defining ${fields.length} fields`);
    this.touched.add(job.db.id);
    await ui.resetDefaults(first, new Map(existing.map((x) => [x.id, x.type])));
    for (const [i, f] of rest.entries()) {
      say(`  field ${i + 2}/${fields.length}: ${f.name} (${f.kind})`);
      const relationTargetTitle = f.kind === "entryLink" ? await this.relationTargetTitle(f) : undefined;
      await ui.addField(f, { relationTargetTitle });
    }
    // Confirm in the grid: the public API lags by 30s or more, and nothing below needs it before
    // the first CSV import (whose rows are polled anyway). Field types are checked through the
    // API at the start of the next run (fieldsPresent); wrong values show up in verify.
    const shown = new Set(await ui.headerNames());
    const missing = fields.filter((f) => !shown.has(f.name)).map((f) => f.name);
    if (missing.length) throw new Error(`fields missing in the grid after creating them: ${missing.join(", ")}`);
    // The import below finds earlier rows through the API by Notion ID. Right after a rebuild the
    // API still lists the deleted rows for a while: the import would skip every row as done and
    // the paste would look for entries that are gone. Wait until the API drops them.
    if (rebuilt && !(await this.poll(`database "${job.db.title}"`, async () => (await this.importedRows(job)) === 0)))
      throw new Error("the deleted rows still show in the public API; run again");
    return false;
  }

  /**
   * How many entries carry a Notion ID, in any field of that name: right after a rebuild the
   * API may list the deleted field next to the new one.
   */
  private async importedRows(job: DbJob, fields?: ApiField[]): Promise<number> {
    fields ??= await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId);
    const idFields = fields.filter((x) => x.name === EXTRA_COLUMNS.notionId);
    if (!idFields.length) return 0;
    const entries = await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId);
    return new Set(idFields.flatMap((f) => [...indexByNotionId(entries, f.id).values()])).size;
  }

  /** Refresh notionId → entryId from the API into state. Returns the index. */
  async syncEntryIds(job: DbJob, opts: { fieldMayLag?: boolean } = {}): Promise<Map<string, string>> {
    const fields = await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId);
    const idField = fields.find((f) => f.name === EXTRA_COLUMNS.notionId);
    if (!idField) {
      // Right after the fields were created the API may not list them yet: no rows can exist then.
      if (opts.fieldMayLag) return new Map();
      throw new Error(`"${EXTRA_COLUMNS.notionId}" column is missing`);
    }
    const entries = await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId);
    const index = indexByNotionId(entries, idField.id);
    for (const row of job.rows) {
      const entryId = index.get(row.id);
      const m = this.d.state.get(row.id);
      if (entryId && m && m.entryId !== entryId) this.d.state.update(row.id, { entryId });
    }
    await this.d.state.save();
    return index;
  }

  /** Imports the rows that have no entry yet; returns the grid to go on with and how many were imported. */
  async importRows(ui: DatabaseUi, job: DbJob, fields: FieldPlan[]): Promise<{ ui: DatabaseUi; count: number }> {
    const cols = csvFields(fields);
    const notes = this.report(job).valueNotes;
    // Rows imported by an earlier (possibly interrupted) run are found by Notion ID.
    let index = await this.syncEntryIds(job, { fieldMayLag: true });
    const pending = job.rows.filter((r) => !index.has(r.id));
    const resolvers = this.resolvers(job);
    // CSV import only appends while some entry holds a value; otherwise it replaces every field.
    // Add a placeholder entry when no entry holds a value; it is removed after the import.
    // Decided from the API: judging from the grid misjudged 18 freshly defined databases, and
    // the import then did not offer to append (seen 2026-12-14). The API lags adds and deletes,
    // but rows deleted by a rebuild are waited out (defineFields), and a database whose rows are
    // all gone in the grid but still listed fails the import openly, to be run again.
    const valued = (e: ApiEntry) => !isBlankEntry(e) && !isPlaceholderEntry(e, PLACEHOLDER);
    if (pending.length && !(await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId)).some(valued)) {
      this.d.log(`  database "${job.db.title}": adding a placeholder entry (needed by the CSV import)`);
      await ui.addEntryWithText(PLACEHOLDER);
      this.touched.add(job.db.id);
    }
    // The CSV follows the grid's column order, with blanks under the columns filled by paste. So
    // it lands right whether the import maps columns by name or by position, also when fields
    // were appended after an earlier import.
    const layout = pending.length ? csvLayout(await ui.headerNames(), cols) : [];
    let imported = 0;
    for (const part of chunk(pending, this.d.csvChunkRows)) {
      const csv = toCsv(
        layout.map((l) => l.header),
        part.map((row) => layout.map((l) => (l.field ? csvText(cellValue(row, l.field, resolvers, notes)) : ""))),
      );
      this.d.log(`  database "${job.db.title}": importing rows ${imported + 1}-${imported + part.length} of ${pending.length} by CSV…`);
      await ui.importCsvAppend(csv);
      this.touched.add(job.db.id);
      const want = new Set(part.map((r) => r.id));
      const ok = await this.poll(`database "${job.db.title}"`, async () => {
        index = await this.syncEntryIds(job, { fieldMayLag: true });
        return [...want].every((id) => index.has(id));
      });
      if (!ok) throw new Error(`after the CSV import, some of ${part.length} rows did not appear in the public API`);
      imported += part.length;
      this.d.log(`  database "${job.db.title}": ${imported}/${pending.length} rows imported`);
    }
    // Remove the blank entries: the defaults of a new database and the one added above.
    let blank = (await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId))
      .filter((e) => isBlankEntry(e) || isPlaceholderEntry(e, PLACEHOLDER))
      .map((e) => e.id);
    if (blank.length) {
      ui = await DatabaseUi.open(ui.page, this.dbUrl(job));
      // The API may still list entries that are already gone from the grid; only delete rendered ones.
      const shown = new Set((await ui.visibleEntries()).map((e) => e.entryId));
      blank = blank.filter((id) => shown.has(id));
    }
    if (blank.length) {
      await ui.deleteEntries(blank);
      this.touched.add(job.db.id);
      this.d.log(`  database "${job.db.title}": removed ${blank.length} blank entries`);
    }
    return { ui, count: imported };
  }

  /**
   * Pastes columns into the rows whose values differ from the export (per the public API).
   * A pasted table fills cells to the right, so the columns are split into blocks that are
   * adjacent in the grid (databases filled by older runs may have them apart), and each block
   * is pasted on its own. Rows are addressed by their entry id and cells by field id; each
   * paste covers one run of adjacent grid rows, and the grid is re-read before the next one.
   */
  async pasteColumns(ui: DatabaseUi, job: DbJob, all: FieldPlan[], cols: FieldPlan[]) {
    if (!cols.length || !job.rows.length) return;
    const names = await ui.headerNames();
    const placed = cols.map((c) => ({ c, at: names.indexOf(c.name) })).sort((a, b) => a.at - b.at);
    const lost = placed.find((p) => p.at < 0);
    if (lost) throw new Error(`paste target column not found: ${lost.c.name}`);
    const blocks: FieldPlan[][] = [];
    placed.forEach((p, i) => {
      if (i > 0 && p.at === placed[i - 1]!.at + 1) blocks.at(-1)!.push(p.c);
      else blocks.push([p.c]);
    });
    // Read once for all blocks: each block compares only its own columns, which the blocks
    // pasted before it do not change.
    const api = {
      fields: await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId),
      entries: await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId),
    };
    const expected = this.expected(job, all);
    for (const block of blocks) await this.pasteBlock(ui, job, block, api, expected);
  }

  private async pasteBlock(
    ui: DatabaseUi,
    job: DbJob,
    cols: FieldPlan[],
    api: { fields: ApiField[]; entries: ApiEntry[] },
    expected: Map<string, Map<string, CellValue>>,
  ) {
    const startFieldId = api.fields.find((f) => f.name === cols[0]!.name)?.id;
    if (!startFieldId) throw new Error(`field not found in the API: ${cols[0]!.name}`);
    const entryOf = (rowId: string) => this.d.state.get(rowId)?.entryId;
    const diff = compareEntries({ fields: cols, apiFields: api.fields, entries: api.entries, expected, entryIdOf: entryOf });
    if (diff.missingRows.length) throw new Error(`${diff.missingRows.length} rows have no entry yet; run again`);
    const rowByEntry = new Map(job.rows.map((r) => [entryOf(r.id), r.id] as const).filter((x): x is [string, string] => !!x[0]));
    const todo = new Set(diff.mismatches.map((m) => m.entryId));
    if (!todo.size) return;
    // The row search below only scrolls down; an earlier block may have left the grid scrolled.
    await ui.scrollGrid(-1e7);
    const total = todo.size;
    this.d.log(`  database "${job.db.title}": pasting ${cols.map((c) => c.name).join(", ")} into ${todo.size} rows`);

    const htmlRow = (rowId: string) =>
      cols.map((c) => {
        const v = expected.get(rowId)!.get(c.name)!;
        const target = c.relationTargetDatabaseId ? this.d.state.get(normalizeNotionId(c.relationTargetDatabaseId))?.confluenceId : undefined;
        return pasteCell(v, this.d.urls, { entryDatabaseId: target });
      });
    // Down the grid, row by row as it renders (see scrollGrid); at the end, back to the top for
    // one more round, for rows that were skipped.
    let rounds = 1;
    let steps = 0;
    let missed = 0;
    const maxSteps = 50 + job.rows.length * 2; // safety net, far above what a grid needs
    while (todo.size && steps++ < maxSteps) {
      const visible = (await ui.visibleEntries()).filter((v) => todo.has(v.entryId));
      if (!visible.length) {
        if (await ui.scrollGrid()) continue;
        // At the end. A grid that never scrolled away from the top has nothing more to show.
        if (++rounds > 2 || !(await ui.scrollGrid(-1e7))) break;
        continue;
      }
      // The first run of adjacent rows (by grid row index), capped at the chunk size.
      const run = [visible[0]!];
      for (const v of visible.slice(1)) {
        if (run.length >= this.d.pasteChunkRows || v.index !== run.at(-1)!.index + 1) break;
        run.push(v);
      }
      try {
        // A row can leave the DOM between reading and clicking it (the grid re-renders): then the
        // cell is gone and the click waits in vain. Read the rows again instead of failing.
        await ui.pasteAt(ui.cell(run[0]!.entryId, startFieldId), pasteTable(run.map((r) => htmlRow(rowByEntry.get(r.entryId)!))), 5000);
      } catch (e) {
        if (!(e instanceof CellMissedError) || ++missed > 10) throw e;
        // Move the grid a little so it renders afresh, then read it again.
        await ui.scrollGrid(missed % 2 ? -40 : 40);
        continue;
      }
      missed = 0; // counts misses in a row
      this.touched.add(job.db.id);
      for (const r of run) todo.delete(r.entryId);
      this.d.log(`  database "${job.db.title}": pasted ${total - todo.size}/${total} rows`);
      // Moving on at once can lose the paste: with rows so tall that each paste needed a scroll, only
      // the last one was saved (seen twice, 2026-12-15). Wait until it is sent, also after the
      // last one: the next block starts by scrolling to the top.
      await ui.settle();
    }
    if (todo.size) throw new Error(`could not reach ${todo.size} rows in the grid to paste into`);
  }

  // ---------- phase B ----------

  async phaseB(job: DbJob) {
    const { state, backend } = this.d;
    const { fields } = this.plan(job.db);
    const rel = relationFields(fields);
    if (rel.length) {
      // Relations need entries in the target databases; if one is not filled yet, retry next run
      // instead of pasting empty links.
      const expected = this.expected(job, fields);
      const pending = [...expected.values()].flatMap((cells) => rel.flatMap((f) => {
        const v = cells.get(f.name);
        return v?.kind === "entryLink" ? (v.pending ?? []) : [];
      }));
      if (pending.length) throw new Error(`${pending.length} related rows have no entry in their database yet (did that database fail?); run again after it is filled`);
      // Nothing to paste per the API: skip the browser. Only once a run has made sure each field
      // points at its database since the fields were last defined: an empty field without its
      // source database matches the export too.
      const diff = compareEntries({
        fields: rel,
        apiFields: await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId),
        entries: await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId),
        expected,
        entryIdOf: (rowId) => state.get(rowId)?.entryId,
      });
      const linked = !!state.get(job.db.id)?.db?.relationsDone;
      if (!linked || diff.mismatches.length || diff.missingRows.length || diff.missingFields.length) {
        this.d.log(`  database "${job.db.title}": linking ${rel.length} relation fields`);
        const w = await backend.openWorker();
        try {
          const ui = await DatabaseUi.open(w.page, this.dbUrl(job));
          // A field made by an interrupted run may lack its source database; a paste then does nothing.
          for (const f of rel) {
            if (await ui.ensureEntryLinkSource(f.name, await this.relationTargetTitle(f))) {
              this.touched.add(job.db.id);
              this.d.log(`  database "${job.db.title}": set the linked database of "${f.name}"`);
            }
          }
          await this.pasteColumns(ui, job, fields, rel);
        } finally {
          await DatabaseUi.settle(w.page).catch(() => undefined);
          await w.close();
        }
      }
    }
    state.update(job.db.id, { db: { ...state.get(job.db.id)!.db, relationsDone: true } });
    await state.save();
  }

  // ---------- phase C ----------

  async verify(job: DbJob) {
    if (this.upToDate.has(job.db.id)) return; // checked before phase A; nothing written since
    const { fields } = this.plan(job.db);
    const rep = this.report(job);
    const expected = this.expected(job, fields, rep.valueNotes);
    let result: ReturnType<typeof compareEntries> | undefined;
    const check = async () => {
      const apiFields = await this.d.client.getAllDatabaseFields<ApiField>(job.confluenceDbId);
      const entries = await this.d.client.getAllDatabaseEntries<ApiEntry>(job.confluenceDbId);
      result = compareEntries({
        fields,
        apiFields,
        entries,
        expected,
        entryIdOf: (rowId) => this.d.state.get(rowId)?.entryId,
      });
      return result.mismatches.length === 0 && result.missingRows.length === 0;
    };
    // Only UI writes lag in the API: a database left as it was is read once, not polled for minutes.
    if (this.touched.has(job.db.id)) await this.poll(`database "${job.db.title}"`, check);
    else await check();
    // The poll can time out before any read answered.
    if (!result) throw new Error("the Confluence API did not answer in time to verify the database; run again");
    rep.mismatches = result.mismatches;
    rep.missingRows = result.missingRows;
    rep.missingFields = result.missingFields;
    rep.extraEntries = result.extraEntries;
    rep.duplicates = result.duplicates;
  }

  /** Polls until `check` passes; false on timeout (the public API lags UI writes). */
  private async poll(label: string, check: () => Promise<boolean>): Promise<boolean> {
    const started = Date.now();
    const timer = setInterval(() => this.d.log(`  ${label}: still waiting for the Confluence API (${Math.round((Date.now() - started) / 1000)}s)`), 30_000);
    try {
      await pWaitFor(check, {
        interval: this.d.pollIntervalMs ?? 5_000,
        timeout: this.d.pollTimeoutMs ?? 300_000, // CSV rows took over 2 minutes to show once
        before: true,
      });
      return true;
    } catch (e) {
      if (e instanceof TimeoutError) return false;
      throw e;
    } finally {
      clearInterval(timer);
    }
  }

  async writeReport() {
    await mkdir(this.d.outDir, { recursive: true });
    await writeFile(join(this.d.outDir, "database-report.json"), JSON.stringify([...this.reports.values()], null, 2));
  }
}

/**
 * The columns of an import CSV: every grid header in grid order, each with the CSV field it
 * carries, or none when the column is filled another way.
 */
export function csvLayout(headers: string[], cols: FieldPlan[]): Array<{ header: string; field?: FieldPlan }> {
  const missing = cols.filter((c) => !headers.includes(c.name)).map((c) => c.name);
  if (missing.length) throw new Error(`columns missing from the database: ${missing.join(", ")}`);
  return headers.map((header) => ({ header, field: cols.find((c) => c.name === header) }));
}

/**
 * Calls `read` until it stops answering "not found", for up to `timeoutMs`. Returns whether it
 * had to wait. Gives up quietly on other errors: they are not what this waits for, and the
 * steps after it read the API again and report them. Throws the 404 once the time is up.
 */
export async function waitWhileNotFound(
  read: () => Promise<unknown>,
  opts: { timeoutMs: number; intervalMs?: number; onWait?: (secondsLeft: number) => void },
): Promise<boolean> {
  const deadline = Date.now() + opts.timeoutMs;
  let waited = false;
  for (;;) {
    try {
      await read();
      return waited;
    } catch (e) {
      if (!isNotFound(e)) return waited;
      if (Date.now() >= deadline) throw e;
      if (!waited) opts.onWait?.(Math.ceil((deadline - Date.now()) / 1000));
      waited = true;
      await new Promise((r) => setTimeout(r, Math.min(opts.intervalMs ?? 10_000, Math.max(0, deadline - Date.now()))));
    }
  }
}
