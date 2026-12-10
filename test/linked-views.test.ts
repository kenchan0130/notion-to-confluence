import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@notionhq/client";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { convertPage } from "../src/convert/blocks.js";
import { createContext } from "../src/convert/context.js";
import { ExportStore } from "../src/export-store.js";
import { NotionExporter } from "../src/notion/exporter.js";
import type { ExportedBlock, ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { buildPlan } from "../src/plan.js";
import { MigrationState } from "../src/state.js";
import { UserDirectory } from "../src/users.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = id(1); // root page
const D = id(2); // database on P
const V = id(3); // linked view of D on P
const U = id(4); // linked view of a database not shared with the integration
const X = id(5); // database outside the roots
const W = id(6); // linked view of X on P
const DS = id(10); // D's data source
const XS = id(11); // X's data source
const R1 = id(20);
const T = "2026-01-01T00:00:00.000Z";
const hex = (x: string) => x.replace(/-/g, "");

const bulletWith = (child: ExportedBlock): ExportedBlock => ({
  id: id(40),
  type: "bulleted_list_item",
  has_children: true,
  bulleted_list_item: { rich_text: [] },
  _children: [child],
});
const dbBlock = (dbId: string): ExportedBlock => ({ id: dbId, type: "child_database", has_children: false, child_database: { title: "" } });

describe("export of linked database views", () => {
  it("records views with their source database and reads no rows for them", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-views-"));
    const queried: string[] = [];
    const retrievedDbs: string[] = [];
    const list = <T>(results: T[]) => ({ object: "list", results, next_cursor: null, has_more: false });
    const dbs: Record<string, string[]> = { [D]: [DS], [V]: [DS], [U]: [], [W]: [XS], [X]: [XS] };
    const owners: Record<string, string> = { [DS]: D, [XS]: X };
    const notion = {
      users: { list: async () => list([]) },
      pages: {
        retrieve: async ({ page_id }: { page_id: string }) => ({
          object: "page",
          id: page_id,
          url: `https://www.example.com/${page_id}`,
          parent: page_id === P ? { type: "workspace", workspace: true } : { type: "data_source_id", data_source_id: DS },
          created_time: T,
          created_by: { id: "u1" },
          last_edited_time: T,
          last_edited_by: { id: "u1" },
          properties: { title: { type: "title", title: [{ plain_text: page_id }] } },
        }),
      },
      blocks: {
        children: {
          list: async ({ block_id }: { block_id: string }) =>
            list(block_id === P ? [D, V, U, W].map((d) => ({ object: "block", ...dbBlock(d) })) : []),
        },
      },
      comments: { list: async () => list([]) },
      databases: {
        retrieve: async ({ database_id }: { database_id: string }) => {
          retrievedDbs.push(database_id);
          return { object: "database", id: database_id, parent: { type: "page_id", page_id: P }, title: [], is_inline: true, data_sources: dbs[database_id]!.map((x) => ({ id: x, name: "DS" })), last_edited_time: T };
        },
      },
      dataSources: {
        retrieve: async ({ data_source_id }: { data_source_id: string }) => ({ properties: {}, parent: { type: "database_id", database_id: owners[data_source_id] } }),
        query: async ({ data_source_id }: { data_source_id: string }) => {
          queried.push(data_source_id);
          return list(data_source_id === DS ? [{ object: "page", id: R1, last_edited_time: T }] : []);
        },
      },
    } as unknown as Client;

    await new NotionExporter(notion, { outDir }).run([P]);

    const read = async (x: string) => JSON.parse(await readFile(join(outDir, "notion", "databases", `${x}.json`), "utf8")) as ExportedDatabase;
    expect(queried).toEqual([DS]); // only the owner's rows are read
    expect(retrievedDbs).not.toContain(X); // the source of W lies outside the roots
    expect((await read(D)).linkedView).toBeUndefined();
    expect((await read(D)).dataSources[0]!.databaseId).toBe(D);
    expect(await read(V)).toMatchObject({ dataSources: [], linkedView: { sourceDatabaseId: D } });
    expect(await read(U)).toMatchObject({ dataSources: [], linkedView: {} });
    expect(await read(W)).toMatchObject({ dataSources: [], linkedView: { sourceDatabaseId: X } });
    expect(await readdir(join(outDir, "notion", "pages"))).toContain(`${R1}.json`);

    const store = await ExportStore.load(outDir);
    expect([...store.databases.keys()]).toEqual([D]);
    expect(store.linkedViews.get(V)?.sourceId).toBe(D);
    expect(store.linkedViews.get(W)?.sourceId).toBeUndefined(); // X is not in the export
    expect(store.parentOf(store.pages.get(R1)!)).toBe(D);
    expect(store.staleExportProblem()).toBeUndefined();

    // A source found later by resolve-views survives a re-export (the API still names none).
    const file = join(outDir, "notion", "databases", `${U}.json`);
    await writeFile(file, JSON.stringify({ ...(await read(U)), linkedView: { sourceDatabaseId: D } }));
    await new NotionExporter(notion, { outDir, update: true }).run([P]);
    expect((await read(U)).linkedView).toEqual({ sourceDatabaseId: D });
  });
});

const page = (pid: string, blocks: ExportedBlock[]): ExportedPage => ({
  kind: "page",
  id: pid,
  url: `https://www.example.com/${pid}`,
  title: "Page",
  parent: { type: "workspace" },
  createdTime: T,
  createdBy: "u",
  lastEditedTime: T,
  lastEditedBy: "u",
  properties: {},
  blocks,
  comments: [],
});
const database = (dbId: string, extra: Partial<ExportedDatabase> = {}): ExportedDatabase => ({
  kind: "database",
  id: dbId,
  url: `https://www.example.com/${dbId}`,
  title: "Tasks",
  parent: { type: "page_id", id: P },
  isInline: false,
  createdTime: T,
  lastEditedTime: T,
  dataSources: [{ id: DS, name: "Tasks", properties: {}, rowIds: [], databaseId: dbId }],
  ...extra,
});

describe("ExportStore and linked views", () => {
  it("keeps views out of the databases and shows the source with the view's inline flag", () => {
    const s = new ExportStore();
    s.addDatabase({ ...database(V, { isInline: true, dataSources: [], linkedView: { sourceDatabaseId: D } }) });
    s.addDatabase(database(D));
    s.addDatabase(database(U, { isInline: true, dataSources: [] })); // older export: no marker, no data source
    s.resolveLinkedViews();
    expect([...s.databases.keys()]).toEqual([D]);
    expect(s.dataSourceToDb.get(DS)).toBe(D);
    expect(s.databaseTarget(V)).toEqual({ id: D, isInline: true });
    expect(s.databaseTarget(D)).toEqual({ id: D, isInline: false });
    expect(s.databaseTarget(U)).toEqual({ id: undefined, linkedView: true });
    expect(s.databaseTarget(X)).toEqual({ id: undefined, linkedView: false });
    expect(s.contested.size).toBe(0);
    expect(s.staleExportProblem()).toBeUndefined();
  });

  it("asks for export --update when data sources have no recorded owner", () => {
    const s = new ExportStore();
    s.addDatabase(database(D, { dataSources: [{ id: DS, name: "Tasks", properties: {}, rowIds: [] }] }));
    expect(s.staleExportProblem()).toMatch(/1 databases were exported without the owner.*export --update/);
  });

  it("flags a data source listed by several databases (an export made before views were told apart)", () => {
    const s = new ExportStore();
    s.addDatabase(database(V));
    s.addDatabase(database(D));
    expect(s.dataSourceToDb.get(DS)).toBe(V); // first claim kept
    expect([...s.contested.get(DS)!]).toEqual([V, D]);
    expect(s.staleExportProblem()).toMatch(/1 data sources are listed by several databases/);
  });
});

describe("plan and conversion of linked views", () => {
  it("embeds the source for a view and leaves a note for a view without one", async () => {
    const s = new ExportStore();
    const mention: ExportedBlock = {
      id: id(30),
      type: "paragraph",
      has_children: false,
      paragraph: { rich_text: [{ type: "mention", plain_text: "view", href: null, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" }, mention: { type: "database", database: { id: V } } }] },
    };
    s.addPage(page(P, [dbBlock(V), dbBlock(U), dbBlock(W), mention]));
    s.addDatabase(database(D));
    s.addDatabase(database(V, { isInline: true, dataSources: [], linkedView: { sourceDatabaseId: D } }));
    s.addDatabase(database(U, { isInline: true, dataSources: [], linkedView: {} }));
    s.addDatabase(database(W, { isInline: true, dataSources: [], url: `https://www.notion.so/${hex(W)}`, linkedView: { sourceDatabaseId: X } }));
    s.resolveLinkedViews();

    const ctx = createContext({
      pageId: P,
      resolvePage: (x) => {
        const t = s.databaseTarget(x);
        return t.id ? { url: `https://example.com/db/${t.id}` } : undefined;
      },
      resolveDatabase: (x) => {
        const t = s.databaseTarget(x);
        return t.id ? { url: `https://example.com/db/${t.id}`, isInline: t.isInline } : undefined;
      },
      linkedView: (x) => s.linkedViewLinks(x),
    });
    const blocks = convertPage(s.pages.get(P)!.blocks, ctx);
    const json = JSON.stringify(blocks);
    // V: a note (it was a view; the database without its filters; the view in Notion), then the embed.
    expect(json).toContain(`https://example.com/db/${D}`);
    expect(json).toContain("A Notion database view was here. It shows the database");
    expect(json).toContain(`https://www.example.com/${V}`);
    // U: a warning note with the view in Notion; W: also its source database in Notion.
    expect(json).toContain("could not be migrated");
    expect(json).toContain(`https://www.example.com/${U}`);
    expect(json).toContain(`https://www.notion.so/${hex(X)}`);
    expect(ctx.warnings.map((w) => w.blockId)).toEqual([U, W]);

    // In a list item a panel is not allowed: the note is a paragraph, with the same links.
    const inList = createContext({ pageId: P, resolveDatabase: (x) => ({ url: `https://example.com/db/${x}`, isInline: true }), linkedView: (x) => s.linkedViewLinks(x) });
    const listDoc = convertPage([{ ...bulletWith(dbBlock(V)) }], inList);
    expect(JSON.stringify(listDoc)).not.toContain('"panel"');
    expect(JSON.stringify(listDoc)).toContain("A Notion database view was here");
    expect(inList.warnings).toEqual([]);

    // The source is being migrated but has no Confluence database (its create failed): no claim
    // that it is outside the migration.
    const failed = createContext({ pageId: P, resolveDatabase: () => undefined, linkedView: (x) => s.linkedViewLinks(x) });
    const out = JSON.stringify(convertPage([dbBlock(V)], failed));
    expect(out).not.toContain("could not be migrated");
    expect(failed.warnings).toEqual([expect.objectContaining({ blockId: V, message: expect.stringContaining("database not migrated") })]);

    const dir = await mkdtemp(join(tmpdir(), "n2c-views-plan-"));
    const config = ConfigSchema.parse({ notion: { rootIds: [P] }, confluence: { spaceId: "S" }, outDir: dir, statePath: join(dir, "state.json") });
    const r = buildPlan(s, await MigrationState.load(config.statePath), UserDirectory.fromSources([]), config);
    expect(r.counts).toMatchObject({ databases: 1, linkedViews: 3, linkedViewsWithoutSource: 2 });
    expect(r.tree.filter((l) => l.includes("[DB"))).toHaveLength(1);
    expect(r.warnings.filter((w) => w.message.includes("linked database view"))).toHaveLength(2);
    expect(r.warningsByKind["unresolved-link"]).toBe(2); // the mention of V resolves to D
  });
});
