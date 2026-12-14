import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import { DatabaseMigrator, type DbJob } from "../src/db/migrator.js";
import type { ApiEntry, ApiField } from "../src/db/compare.js";
import type { CellValue } from "../src/db/values.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { MigrationState } from "../src/state.js";

const DB = "00000000-0000-4000-8000-000000000001";
const ROW = "00000000-0000-4000-8000-000000000002";

const db: ExportedDatabase = {
  kind: "database",
  id: DB,
  url: "https://www.example.com/db",
  title: "Tasks",
  parent: { type: "workspace" },
  isInline: false,
  createdTime: "2025-01-01T00:00:00.000Z",
  lastEditedTime: "2025-01-01T00:00:00.000Z",
  dataSources: [{ id: "ds1", name: "Tasks", rowIds: [ROW], properties: { Name: { type: "title" }, Done: { type: "checkbox" } } }],
} as unknown as ExportedDatabase;

const row = {
  kind: "page",
  id: ROW,
  url: "",
  title: "Write docs",
  parent: { type: "data_source_id", id: "ds1" },
  createdTime: "2025-01-01T00:00:00.000Z",
  createdBy: "u",
  lastEditedTime: "2025-01-01T00:00:00.000Z",
  lastEditedBy: "u",
  blocks: [],
  comments: [],
  properties: {
    Name: { type: "title", title: [{ type: "text", plain_text: "Write docs", href: null, annotations: {} }] },
    Done: { type: "checkbox", checkbox: true },
  },
} as unknown as ExportedPage;

/** What the read API answers for a cell holding `v` (see actualKey). */
function apiValue(v: CellValue): unknown {
  switch (v.kind) {
    case "text":
      return { type: "text", plain: v.value };
    case "number":
    case "checkbox":
    case "date":
      return { type: v.kind, value: v.value };
    case "hyperlink":
      return { type: "hyperlink", value: v.value ? [{ url: v.value }] : [] };
    case "select":
      return { type: "select", value: v.value.map((label) => ({ id: label, label })) };
    case "user":
      return { type: "user", value: v.accountIds.map((accountId) => ({ accountId })) };
    case "pageLink":
      return { type: "pageLink", value: v.pages.map((p) => ({ contentId: p.id })) };
    case "entryLink":
      return { type: "entryLink", value: v.entries.map((e) => ({ entryId: e.entryId })) };
  }
}

describe("databases that already match the export", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  const setup = async (change?: (entry: ApiEntry) => void, poll = { pollIntervalMs: 60_000, pollTimeoutMs: 60_000 }) => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-skip-"));
    dirs.push(dir);
    const store = new ExportStore();
    store.addDatabase(db);
    store.addPage(row);
    const state = await MigrationState.load(join(dir, "state.json"));
    state.set(DB, { kind: "database", confluenceId: "100", db: { fieldsDefined: true, pasteDone: true, relationsDone: true } });
    state.set(ROW, { kind: "page", confluenceId: "200", entryId: "e1" });
    let opened = 0;
    const deps = {
      store,
      state,
      users: { resolve: () => ({ name: "Someone" }) },
      urls: { baseUrl: "https://example.atlassian.net", spaceKeyOf: () => "X" },
      backend: {
        openWorker: async () => {
          opened++;
          throw new Error("browser opened");
        },
      },
      concurrency: 2,
      csvChunkRows: 200,
      pasteChunkRows: 50,
      outDir: dir,
      log: () => undefined,
      // By default long enough that a poll would time the test out.
      ...poll,
    };
    const m = new DatabaseMigrator({ ...deps, client: {} } as never);
    const job: DbJob = { db, confluenceDbId: "100", rows: [row] };
    const { fields } = m.plan(db);
    const apiFields: ApiField[] = fields.map((f) => ({ id: f.name, name: f.name, type: f.kind }));
    const cells = m.expected(job, fields).get(ROW)!;
    const entry = { id: "e1", values: Object.fromEntries([...cells].map(([name, v]) => [name, apiValue(v)])) } as ApiEntry;
    change?.(entry);
    let entryReads = 0;
    const client = {
      getAllDatabaseFields: async () => apiFields,
      getAllDatabaseEntries: async () => {
        entryReads++;
        return [entry];
      },
    };
    const migrator = new DatabaseMigrator({ ...deps, client } as never);
    return { migrator, job, opened: () => opened, reads: () => entryReads };
  };

  it("does not open the browser and reports the database as matching", async () => {
    const { migrator, job, opened } = await setup();
    await migrator.run([job]);
    expect(opened()).toBe(0);
    const rep = migrator.reports.get(DB)!;
    expect(rep.error).toBeUndefined();
    expect(rep.mismatches).toEqual([]);
    expect(rep.missingRows).toEqual([]);
  });

  it("verifies a limited number of databases at once", async () => {
    const { migrator, job } = await setup();
    (migrator as unknown as { d: { verifyConcurrency: number } }).d.verifyConcurrency = 3;
    let running = 0;
    let most = 0;
    migrator.verify = async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
    };
    await migrator.run(Array.from({ length: 10 }, () => ({ ...job })));
    expect(most).toBe(3);
  });

  it("opens the browser when a value differs", async () => {
    const { migrator, job, opened } = await setup((e) => {
      (e.values as Record<string, unknown>).Done = { type: "checkbox", value: false };
    });
    await migrator.run([job]);
    expect(opened()).toBe(1);
    expect(migrator.reports.get(DB)!.error).toContain("browser opened");
  });

  it("reads once in verify when nothing was written in this run", async () => {
    const { migrator, job } = await setup((e) => {
      (e.values as Record<string, unknown>).Done = { type: "checkbox", value: false };
    });
    await migrator.verify(job); // would wait 60 s if it polled
    expect(migrator.reports.get(DB)!.mismatches.map((x) => x.field)).toEqual(["Done"]);
  });

  it("polls in verify after the database was changed in the UI (the API lags)", async () => {
    const { migrator, job, reads } = await setup((e) => {
      (e.values as Record<string, unknown>).Done = { type: "checkbox", value: false };
    }, { pollIntervalMs: 10, pollTimeoutMs: 100 });
    (migrator as unknown as { touched: Set<string> }).touched.add(DB);
    await migrator.verify(job);
    expect(reads()).toBeGreaterThan(1);
    expect(migrator.reports.get(DB)!.mismatches.map((x) => x.field)).toEqual(["Done"]);
  });
});
