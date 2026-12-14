import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import { DatabaseMigrator, type DbJob } from "../src/db/migrator.js";
import { EXTRA_COLUMNS } from "../src/db/schema.js";
import type { ApiEntry, ApiField } from "../src/db/compare.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import type { DatabaseUi } from "../src/browser/db-ui.js";
import { MigrationState } from "../src/state.js";

const DB = "00000000-0000-4000-8000-000000000001";
const ROW = "00000000-0000-4000-8000-000000000002";

const db = {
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

describe("rebuilding a database whose rows were imported with wrong field types", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  /** The API keeps listing the deleted row for `staleReads` entry reads after the delete. */
  const setup = async (staleReads: number) => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-rebuild-"));
    dirs.push(dir);
    const store = new ExportStore();
    store.addDatabase(db);
    store.addPage(row);
    const state = await MigrationState.load(join(dir, "state.json"));
    let deleted = false;
    let readsAfterDelete = 0;
    const deps = {
      store,
      state,
      users: { resolve: () => ({ name: "Someone" }) },
      urls: { baseUrl: "https://example.atlassian.net", spaceKeyOf: () => "X" },
      backend: { openWorker: async () => Promise.reject(new Error("not used")) },
      concurrency: 1,
      csvChunkRows: 200,
      pasteChunkRows: 50,
      outDir: dir,
      log: () => undefined,
      pollIntervalMs: 5,
      pollTimeoutMs: 200,
    };
    const planner = new DatabaseMigrator({ ...deps, client: {} } as never);
    const { fields } = planner.plan(db);
    // Every field came in as text, as when Confluence replaced the fields with the CSV columns.
    const apiFields: ApiField[] = fields.map((f) => ({ id: f.name, name: f.name, type: "text" }));
    const oldEntry = { id: "e1", values: { [EXTRA_COLUMNS.notionId]: { type: "text", plain: ROW } } } as unknown as ApiEntry;
    const client = {
      getAllDatabaseFields: async () => apiFields,
      getAllDatabaseEntries: async () => {
        if (!deleted) return [oldEntry];
        return readsAfterDelete++ < staleReads ? [oldEntry] : [];
      },
    };
    const added: string[] = [];
    const ui = {
      deleteAllEntries: async () => {
        deleted = true;
      },
      resetDefaults: async () => undefined,
      addField: async (f: { name: string }) => {
        added.push(f.name);
      },
      headerNames: async () => fields.map((f) => f.name),
    } as unknown as DatabaseUi;
    const migrator = new DatabaseMigrator({ ...deps, client } as never);
    const job: DbJob = { db, confluenceDbId: "100", rows: [row] };
    return { migrator, ui, job, fields, added, reads: () => readsAfterDelete };
  };

  it("waits until the API no longer lists the deleted rows", async () => {
    const { migrator, ui, job, fields, added, reads } = await setup(3);
    await migrator.defineFields(ui, job, fields);
    expect(added).toEqual(fields.slice(1).map((f) => f.name));
    expect(reads()).toBeGreaterThan(3);
  });

  it("fails, to be run again, when the API keeps listing them", async () => {
    const { migrator, ui, job, fields } = await setup(Number.POSITIVE_INFINITY);
    await expect(migrator.defineFields(ui, job, fields)).rejects.toThrow(/still show in the public API/);
  });
});
