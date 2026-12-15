import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseMigrator, type DbJob } from "../src/db/migrator.js";
import { pasteFields } from "../src/db/schema.js";
import type { ApiEntry, ApiField } from "../src/db/compare.js";
import type { DatabaseUi } from "../src/browser/db-ui.js";
import { ExportStore } from "../src/export-store.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { MigrationState } from "../src/state.js";

const DB = "00000000-0000-4000-8000-000000000001";
const ROWS = [2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const time = "2025-01-01T00:00:00.000Z";

const db = {
  kind: "database", id: DB, url: "https://www.example.com/db", title: "Tasks", parent: { type: "workspace" },
  isInline: false, createdTime: time, lastEditedTime: time,
  dataSources: [{ id: "ds1", name: "Tasks", rowIds: ROWS, properties: { Name: { type: "title" } } }],
} as unknown as ExportedDatabase;

const rows = ROWS.map((id) => ({
  kind: "page", id, url: "", title: "Row", parent: { type: "data_source_id", id: "ds1" },
  createdTime: time, createdBy: "u", lastEditedTime: time, lastEditedBy: "u", blocks: [], comments: [],
  properties: { Name: { type: "title", title: [{ type: "text", plain_text: "Row", href: null, annotations: {} }] } },
}) as unknown as ExportedPage);

describe("pasting into rows so tall that the grid shows one at a time", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("waits until a paste is sent before it moves on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-paste-"));
    dirs.push(dir);
    const store = new ExportStore();
    store.addDatabase(db);
    rows.forEach((r) => store.addPage(r));
    const state = await MigrationState.load(join(dir, "state.json"));
    ROWS.forEach((id, i) => state.set(id, { kind: "database-row", confluenceId: String(100 + i), spaceId: "1", entryId: `e${i}` } as never));

    let apiFields: ApiField[] = [];
    const entries = ROWS.map((_, i) => ({ id: `e${i}`, values: {} })) as unknown as ApiEntry[];
    const m = new DatabaseMigrator({
      store, state,
      client: { getAllDatabaseFields: async () => apiFields, getAllDatabaseEntries: async () => entries },
      users: { resolve: () => ({ name: "Someone" }) },
      urls: { baseUrl: "https://example.atlassian.net", spaceKeyOf: () => "X", pageUrl: (id: string) => `https://example.atlassian.net/wiki/${id}` },
      backend: {}, concurrency: 1, csvChunkRows: 200, pasteChunkRows: 50, outDir: dir, log: () => undefined,
    } as never);
    const { fields } = m.plan(db);
    apiFields = fields.map((f) => ({ id: f.name, name: f.name, type: "text" }) as unknown as ApiField);
    const cols = pasteFields(fields);

    // A paste is saved only once settled; scrolling away before that drops it.
    let at = 0;
    let unsent: string | undefined;
    const saved: string[] = [];
    const settle = async () => {
      if (unsent) saved.push(unsent);
      unsent = undefined;
    };
    const ui = {
      headerNames: async () => fields.map((f) => f.name),
      visibleEntries: async () => [{ entryId: `e${at}`, index: at }],
      scrollGrid: async (by?: number) => {
        unsent = undefined;
        if (by !== undefined) return at !== (at = 0);
        return at < ROWS.length - 1 && ++at > 0;
      },
      cell: (entryId: string) => entryId,
      pasteAt: async (cell: unknown) => void (unsent = cell as string),
      settle,
    } as unknown as DatabaseUi;

    const job = { db, confluenceDbId: "10", rows } as unknown as DbJob;
    await m.pasteColumns(ui, job, fields, cols);
    await settle(); // as phase A does before it leaves the page
    expect(new Set(saved)).toEqual(new Set(["e0", "e1", "e2"]));
  });
});
