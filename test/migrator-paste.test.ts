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

  it("waits until each paste is sent before it moves on, also between blocks of columns", async () => {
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
      users: { resolve: () => ({ name: "Someone", accountId: "account-1" }) },
      urls: { baseUrl: "https://example.atlassian.net", spaceKeyOf: () => "X", pageUrl: (id: string) => `https://example.atlassian.net/wiki/${id}` },
      backend: {}, concurrency: 1, csvChunkRows: 200, pasteChunkRows: 50, outDir: dir, log: () => undefined,
    } as never);
    const { fields } = m.plan(db);
    apiFields = fields.map((f) => ({ id: f.name, name: f.name, type: "text" }) as unknown as ApiField);
    const cols = pasteFields(fields);
    expect(cols.length).toBeGreaterThan(1);
    // The first paste column stands apart from the others, so they are pasted as two blocks.
    const names = fields.map((f) => f.name);
    const first = cols[0]!.name;
    const apart = [first, ...names.filter((n) => !cols.some((c) => c.name === n)), ...cols.slice(1).map((c) => c.name)];

    // A paste is saved only once settled; scrolling away before that drops it.
    let at = 0;
    let unsent: string | undefined;
    const saved: string[] = [];
    const settle = async () => {
      if (unsent) saved.push(unsent);
      unsent = undefined;
    };
    const ui = {
      headerNames: async () => apart,
      visibleEntries: async () => [{ entryId: `e${at}`, index: at }],
      scrollGrid: async (by?: number) => {
        unsent = undefined;
        if (by !== undefined) return at !== (at = 0);
        return at < ROWS.length - 1 && ++at > 0;
      },
      cell: (entryId: string, fieldId: string) => `${entryId} ${fieldId}`,
      pasteAt: async (cell: unknown) => void (unsent = cell as string),
      settle,
    } as unknown as DatabaseUi;

    const job = { db, confluenceDbId: "10", rows } as unknown as DbJob;
    await m.pasteColumns(ui, job, fields, cols);
    const second = cols[1]!.name;
    expect(saved).toEqual([first, second].flatMap((f) => ["e0", "e1", "e2"].map((e) => `${e} ${f}`)));
  });
});
