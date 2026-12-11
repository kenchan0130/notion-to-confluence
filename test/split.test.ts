import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { ExportStore } from "../src/export-store.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { nearestRule } from "../src/rules.js";
import { partId } from "../src/split.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = id(1); // page holding the database
const D = id(2);
const DS = id(3);
const OPEN = "opt-open";
const DONE = "opt-done";

const db: ExportedDatabase = {
  kind: "database",
  id: D,
  url: "https://www.example.com/db",
  title: "Tasks",
  parent: { type: "page_id", id: P },
  isInline: false,
  createdTime: "2025-01-01T00:00:00.000Z",
  lastEditedTime: "2025-01-01T00:00:00.000Z",
  dataSources: [
    {
      id: DS,
      name: "Tasks",
      databaseId: D,
      rowIds: [id(10), id(11), id(12), id(13)],
      properties: {
        Name: { type: "title" },
        Status: {
          type: "status",
          status: {
            options: [
              { id: OPEN, name: "Not started" },
              { id: DONE, name: "Done" },
            ],
            groups: [
              { name: "To-do", option_ids: [OPEN] },
              { name: "Complete", option_ids: [DONE] },
            ],
          },
        },
      },
    },
  ],
};

const row = (n: number, status: string | undefined, created: string): ExportedPage =>
  ({
    kind: "page",
    id: id(n),
    url: `https://www.example.com/${n}`,
    title: `row ${n}`,
    parent: { type: "data_source_id", id: DS },
    createdTime: created,
    createdBy: "u1",
    lastEditedTime: created,
    lastEditedBy: "u1",
    properties: { Status: { type: "status", status: status ? { id: status, name: status } : null } },
    blocks: [],
    comments: [],
  }) as unknown as ExportedPage;

const page: ExportedPage = {
  kind: "page",
  id: P,
  url: "https://www.example.com/p",
  title: "Home",
  parent: { type: "workspace" },
  createdTime: "2025-01-01T00:00:00.000Z",
  createdBy: "u1",
  lastEditedTime: "2025-01-01T00:00:00.000Z",
  lastEditedBy: "u1",
  properties: {},
  blocks: [],
  comments: [],
} as unknown as ExportedPage;

const split = ConfigSchema.shape.databaseSplits.parse([
  {
    notionId: D.replace(/-/g, ""),
    parts: [
      { key: "open", titleSuffix: " (open)", where: { statusGroups: ["To-do", "In progress"] } },
      { key: "done-2025", titleSuffix: " (done 2025)", where: { statusGroups: ["Complete"], createdBefore: "2026-01-01" } },
      { key: "done-2026", titleSuffix: " (done 2026)", where: { statusGroups: ["Complete"], createdFrom: "2026-01-01" } },
    ],
  },
])[0]!;

function store(rows: ExportedPage[]) {
  const s = new ExportStore();
  s.addPage(page);
  for (const r of rows) s.addPage(r);
  s.addDatabase(db);
  s.applySplit(split);
  return s;
}

const rows = [row(10, OPEN, "2025-03-01T00:00:00.000Z"), row(11, DONE, "2025-05-01T00:00:00.000Z"), row(12, DONE, "2026-02-01T00:00:00.000Z"), row(13, DONE, "2026-03-01T00:00:00.000Z")];

describe("databaseSplits", () => {
  it("replaces the database by its parts, each with its own rows", () => {
    const s = store(rows);
    const [open, d25, d26] = ["open", "done-2025", "done-2026"].map((k) => partId(D, k));
    expect(s.databases.has(D)).toBe(false);
    expect([...s.splits.get(D)!]).toEqual([open, d25, d26]);
    const part = (pid: string) => s.databases.get(pid)!;
    expect(part(open!).title).toBe("Tasks (open)");
    expect(part(open!).splitOf).toBe(D);
    expect(part(open!).dataSources[0]!.rowIds).toEqual([id(10)]);
    expect(part(d25!).dataSources[0]!.rowIds).toEqual([id(11)]);
    expect(part(d26!).dataSources[0]!.rowIds).toEqual([id(12), id(13)]);
    // Rows sit under their part; the parts under the database's own parent.
    expect(s.parentOf(s.pages.get(id(12))!)).toBe(d26);
    expect(s.ancestors(id(12))).toEqual([d26, P]);
    // Links to the database go to the first part.
    expect(s.canonicalId(D.replace(/-/g, ""))).toBe(open);
    expect(s.databaseTarget(D)).toEqual({ id: open, isInline: false });
    // Columns are planned from the rows of all parts, so every part gets the same types.
    expect(s.allRowsOf(part(d25!)).map((r) => r.id).sort()).toEqual([10, 11, 12, 13].map(id).sort());
  });

  it("compares creation times as instants, offsets included", () => {
    const jst = ConfigSchema.shape.databaseSplits.parse([
      {
        notionId: D,
        parts: [
          { key: "before", titleSuffix: " a", where: { createdBefore: "2026-01-01T00:00:00+09:00" } },
          { key: "after", titleSuffix: " b", where: { createdFrom: "2026-01-01T00:00:00+09:00" } },
        ],
      },
    ])[0]!;
    const s = new ExportStore();
    // 2025-12-31T16:00Z is already 2026-01-01 01:00 in +09:00.
    s.addPage(row(10, OPEN, "2025-12-31T16:00:00.000Z"));
    s.addDatabase({ ...db, dataSources: [{ ...db.dataSources[0]!, rowIds: [id(10)] }] });
    s.applySplit(jst);
    expect(s.parentOf(s.pages.get(id(10))!)).toBe(partId(D, "after"));
  });

  it("refuses ambiguous dates, databases listed twice and row pages the database does not list", () => {
    const parse = (v: unknown) => ConfigSchema.shape.databaseSplits.safeParse(v).success;
    const parts = (where: object) => [{ key: "a", titleSuffix: " a", where }, { key: "b", titleSuffix: " b" }];
    expect(parse([{ notionId: D, parts: parts({ createdFrom: "2026-01-01" }) }])).toBe(true);
    expect(parse([{ notionId: D, parts: parts({ createdFrom: "2026-01-01T00:00:00+09:00" }) }])).toBe(true);
    expect(parse([{ notionId: D, parts: parts({ createdFrom: "2026-01-01T00:00:00" }) }])).toBe(false);
    expect(parse([{ notionId: D, parts: parts({ createdFrom: "March 5 2026" }) }])).toBe(false);
    expect(parse([{ notionId: D, parts: parts({}) }, { notionId: D.replace(/-/g, ""), parts: parts({}) }])).toBe(false);
    expect(() => store([...rows, row(14, OPEN, "2025-03-01T00:00:00.000Z")])).toThrow(/1 row pages are not listed/);
  });

  it("gives parts stable ids that are not Notion ids", () => {
    expect(partId(D, "open")).toBe(partId(D.replace(/-/g, ""), "open"));
    expect(partId(D, "open")).not.toBe(partId(D, "done-2025"));
    expect(partId(D, "open")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("refuses rows that match no part or several", () => {
    expect(() => store([...rows.slice(0, 3), row(13, undefined, "2026-03-01T00:00:00.000Z")])).toThrow(/1 rows match none \(.*000000000013\)/);
    const overlapping = ConfigSchema.shape.databaseSplits.parse([
      { notionId: D, parts: [{ key: "a", titleSuffix: " a" }, { key: "b", titleSuffix: " b", where: { statusGroups: ["To-do"] } }] },
    ])[0]!;
    const s = new ExportStore();
    s.addPage(rows[0]!);
    s.addDatabase(db);
    expect(() => s.applySplit(overlapping)).toThrow(/1 rows match several/);
  });

  it("finds pages that link to or embed the split database or a view of it", () => {
    const s = store(rows);
    const VIEW = id(30);
    s.addDatabase({ ...db, id: VIEW, title: "", dataSources: [], linkedView: { sourceDatabaseId: D } });
    s.resolveLinkedViews();
    let n = 40; // the answer is cached per page
    const withBlocks = (blocks: unknown[]) => ({ ...page, id: id(n++), blocks }) as unknown as ExportedPage;
    expect(s.referencesSplit(withBlocks([{ type: "child_database", id: D }]))).toBe(true);
    expect(s.referencesSplit(withBlocks([{ type: "link_to_page", link_to_page: { database_id: VIEW.replace(/-/g, "") } }]))).toBe(true);
    expect(s.referencesSplit(withBlocks([{ type: "paragraph", text: `https://www.example.com/${D.replace(/-/g, "").toUpperCase()}` }]))).toBe(true);
    expect(s.referencesSplit(withBlocks([{ type: "paragraph", id: id(50) }]))).toBe(false);
  });

  it("applies rules that name the Notion database to its parts and rows", () => {
    const s = store(rows);
    const rule = { notionIds: [D], label: "x" };
    const hit = nearestRule(s, id(12), [rule]);
    expect(hit?.rule).toBe(rule);
    // The hit names the part, which is in the store (e.g. for the owner of an ownerOnly rule).
    expect(s.databases.has(hit!.at)).toBe(true);
  });
});

describe("the database made before a split", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });
  const setup = async (getDatabase: () => Promise<{ status?: string }>) => {
    const { MigrationState } = await import("../src/state.js");
    const { Importer } = await import("../src/importer.js");
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "n2c-split-"));
    dirs.push(dir);
    const state = await MigrationState.load(join(dir, "state.json"));
    state.set(D, { kind: "database", confluenceId: "100" });
    const logs: string[] = [];
    const s = store(rows);
    const imp = new Importer({ config: ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }), store: s, state, client: { getDatabase }, spaces: { spaceIdFor: () => "1" }, log: (m: string) => logs.push(m) } as never);
    imp.goneRecheckMs = 0;
    return { imp, state, logs, s };
  };
  const notFound = async () => {
    const { HTTPError } = await import("ky");
    throw new HTTPError(new Response("", { status: 404 }), new Request("https://example.com/x"), {} as never);
  };

  it("is named while it exists", async () => {
    const { imp, state, logs } = await setup(async () => ({ status: "current" }));
    await imp.noteSplitOrigins(false);
    expect(state.get(D)).toBeDefined();
    expect(logs.join("\n")).toMatch(/database 100 was made .* no longer uses it/);
  });

  it.each([
    ["trashed", async () => ({ status: "trashed" })],
    ["deleted", notFound],
  ])("leaves the state file once %s, and is named no more", async (_, getDatabase) => {
    const { imp, state, logs } = await setup(getDatabase);
    await imp.noteSplitOrigins(false);
    expect(state.get(D)).toBeUndefined();
    expect(logs.join("\n")).toMatch(/database 100, made .* removed it from the state file/);
    logs.length = 0;
    await imp.noteSplitOrigins(false);
    expect(logs).toEqual([]);
  });

  it("stays while it is only a draft, or a 404 does not repeat", async () => {
    for (const getDatabase of [
      async () => ({ status: "draft" }),
      (() => {
        let n = 0;
        return async () => (n++ === 0 ? notFound() : { status: "current" });
      })(),
    ]) {
      const { imp, state } = await setup(getDatabase as never);
      await imp.noteSplitOrigins(false);
      expect(state.get(D)).toBeDefined();
    }
  });

  it("warns, and stays, when row pages may have gone with it", async () => {
    const { imp, state, logs } = await setup(async () => ({ status: "trashed" }));
    state.set(id(12), { kind: "database-row", confluenceId: "200" }); // a row not moved yet
    await imp.noteSplitOrigins(false);
    expect(state.get(D)).toBeDefined();
    expect(logs.join("\n")).toMatch(/warning: .* 1 row pages have not moved .* restore it from the trash/);
  });

  it("never stops the import when the check itself fails", async () => {
    const { imp, state, logs } = await setup(async () => ({ status: "trashed" }));
    state.save = async () => {
      throw new Error("disk full");
    };
    await imp.noteSplitOrigins(false);
    expect(logs.join("\n")).toMatch(/could not check database 100 .*disk full[\s\S]*database 100 was made/);
  });

  it("is only named in a dry run (no requests)", async () => {
    const { imp, state, logs } = await setup(async () => {
      throw new Error("no request in a dry run");
    });
    await imp.noteSplitOrigins(true);
    expect(state.get(D)).toBeDefined();
    expect(logs).toHaveLength(1);
  });
});
