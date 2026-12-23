import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import type { ExportedPage } from "../src/notion/model.js";
import { findMissing, type Known, parentViaApi, parseContentSearchCsv, planFromContentSearch, readContentSearchCsv, removedExportIds } from "../src/sharing/audit.js";
import type { NotionRecord, RecordPointer, RecordSource } from "../src/sharing/records.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SPACE = id(90);
const TEAM = id(91);
const BOT = id(92);
const ROLE = { read_content: true };

const ROOT = id(1); // exported root at the top of the teamspace
const EXPORTED = id(2); // exported page under ROOT
const COLUMN = id(3); // a block of EXPORTED's body (in the export)
const NEW = id(10); // inherits, under EXPORTED: new since the export
const HIDDEN = id(11); // own sharing, under EXPORTED
const INSIDE_HIDDEN = id(12); // inherits from HIDDEN
const HIDDEN_IN_HIDDEN = id(13); // own sharing again, inside HIDDEN
const TOP = id(14); // top of the teamspace, not a root (shared with a few people the login is one of)
const UNDER_TOP = id(15);
const UNREADABLE = id(16); // the login cannot read it
const UNDER_UNREADABLE = id(17); // readable, but its parent is not
const TEMPLATE = id(18);
const IN_TEMPLATE = id(19);
const DELETED_PARENT = id(20);
const UNDER_DELETED = id(21);
const DETACHED_LIST = id(22); // has EXPORTED as parent, but is not in its content
const IN_DETACHED = id(23);
const MEETING = id(24); // AI meeting notes in EXPORTED's body
const VIEW = id(25); // a view of the exported database
const DB = id(26); // exported database
const DS = id(27); // its data source
const ROW = id(28); // a row of DB created since the export
const REMOVED = id(29); // moved to notion/removed/ by export --update; now outside the roots
const IN_COLUMN = id(30); // in COLUMN, a block of the exported body: the export has it as a block

const block = (bid: string, v: Record<string, unknown>): NotionRecord => ({ table: "block", id: bid, value: { id: bid, space_id: SPACE, alive: true, ...v } });
const restricted = [{ type: "restricted_permission" }];

const records: NotionRecord[] = [
  block(ROOT, { type: "page", parent_table: "team", parent_id: TEAM, content: [EXPORTED, TOP] }),
  block(EXPORTED, { type: "page", parent_table: "block", parent_id: ROOT, content: [COLUMN, NEW, HIDDEN, TEMPLATE, MEETING, VIEW] }),
  block(COLUMN, { type: "column_list", parent_table: "block", parent_id: EXPORTED, content: [IN_COLUMN] }),
  block(NEW, { type: "page", parent_table: "block", parent_id: EXPORTED }),
  block(HIDDEN, { type: "page", parent_table: "block", parent_id: EXPORTED, permissions: restricted, content: [INSIDE_HIDDEN, HIDDEN_IN_HIDDEN], properties: { title: [["Hidden"]] } }),
  block(INSIDE_HIDDEN, { type: "page", parent_table: "block", parent_id: HIDDEN }),
  block(HIDDEN_IN_HIDDEN, { type: "page", parent_table: "block", parent_id: HIDDEN, permissions: restricted }),
  block(TOP, { type: "page", parent_table: "team", parent_id: TEAM, permissions: restricted, content: [UNDER_TOP], properties: { title: [["Top"]] } }),
  block(UNDER_TOP, { type: "page", parent_table: "block", parent_id: TOP }),
  // UNREADABLE: not returned at all; UNDER_UNREADABLE names it as parent.
  block(UNDER_UNREADABLE, { type: "page", parent_table: "block", parent_id: UNREADABLE }),
  block(TEMPLATE, { type: "page", is_template: true, parent_table: "block", parent_id: EXPORTED, content: [IN_TEMPLATE] }),
  block(IN_TEMPLATE, { type: "page", parent_table: "block", parent_id: TEMPLATE }),
  block(DELETED_PARENT, { type: "page", alive: false, parent_table: "block", parent_id: ROOT, content: [UNDER_DELETED] }),
  block(UNDER_DELETED, { type: "page", parent_table: "block", parent_id: DELETED_PARENT }),
  block(DETACHED_LIST, { type: "column_list", parent_table: "block", parent_id: EXPORTED, content: [IN_DETACHED] }),
  block(IN_DETACHED, { type: "page", parent_table: "block", parent_id: DETACHED_LIST }),
  block(MEETING, { type: "meeting_note_page", parent_table: "block", parent_id: EXPORTED }),
  block(VIEW, { type: "collection_view", parent_table: "block", parent_id: EXPORTED, collection_id: DS }),
  block(DB, { type: "collection_view_page", parent_table: "block", parent_id: ROOT }),
  { table: "collection", id: DS, value: { id: DS, parent_table: "block", parent_id: DB } },
  block(ROW, { type: "page", parent_table: "collection", parent_id: DS }),
  block(REMOVED, { type: "page", parent_table: "team", parent_id: TEAM }),
];

class FakeSource implements RecordSource {
  readonly asked: RecordPointer[] = [];
  constructor(private readonly recs: NotionRecord[]) {}
  async fetch(pointers: RecordPointer[]) {
    this.asked.push(...pointers);
    return pointers.map((p) => this.recs.find((r) => r.table === p.table && r.id === p.id)).filter((r): r is NotionRecord => !!r);
  }
}

const known: Known = {
  has: (x) => [ROOT, EXPORTED, DB].includes(x),
  pageOfBlock: (x) => (x === COLUMN || x === IN_COLUMN ? EXPORTED : undefined),
  hasDataSource: (x) => x === DS,
  removed: (x) => x === REMOVED,
};

const rows = (...ids: string[]) => ids.map((i) => ({ id: i, teamspace: "Team" }));

describe("findMissing", () => {
  it("sorts every page the export lacks by why", async () => {
    const all = [ROOT, EXPORTED, IN_COLUMN, NEW, HIDDEN, INSIDE_HIDDEN, HIDDEN_IN_HIDDEN, TOP, UNDER_TOP, UNREADABLE, UNDER_UNREADABLE, TEMPLATE, IN_TEMPLATE, UNDER_DELETED, IN_DETACHED, MEETING, VIEW, ROW, REMOVED];
    const out = await findMissing(rows(...all), known, new FakeSource(records));
    const kinds = Object.fromEntries(out.map((m) => [m.id, m.kind]));
    expect(kinds).toEqual({
      [NEW]: "inherits",
      [HIDDEN]: "hidden",
      [INSIDE_HIDDEN]: "under-target",
      [HIDDEN_IN_HIDDEN]: "hidden",
      [TOP]: "top-level",
      [UNDER_TOP]: "under-target",
      [UNREADABLE]: "unreadable",
      [UNDER_UNREADABLE]: "under-target",
      [TEMPLATE]: "template",
      [IN_TEMPLATE]: "template",
      [UNDER_DELETED]: "deleted",
      [IN_DETACHED]: "detached",
      [MEETING]: "in-body",
      [VIEW]: "linked-view",
      [ROW]: "inherits",
      [REMOVED]: "removed",
    });
    const by = new Map(out.map((m) => [m.id, m]));
    expect(by.get(NEW)?.exportedAncestor).toBe(EXPORTED);
    expect(by.get(ROW)?.exportedAncestor).toBe(DB);
    expect(by.get(HIDDEN)?.exportedAncestor).toBe(EXPORTED);
    expect(by.get(INSIDE_HIDDEN)?.target).toBe(HIDDEN);
    expect(by.get(UNDER_TOP)?.target).toBe(TOP);
    expect(by.get(UNDER_UNREADABLE)?.target).toBe(UNREADABLE);
  });

  it("does not read pages the export has", async () => {
    const source = new FakeSource(records);
    expect(await findMissing(rows(ROOT, EXPORTED, IN_COLUMN), known, source)).toEqual([]);
    expect(source.asked).toEqual([]);
  });

  it("stops at an exported page the login cannot read, and checks what is below it", async () => {
    // P was connected with --admin and exported; the login still cannot read it.
    const P = id(50), NEWER = id(51), OWN = id(52);
    const recs = [block(NEWER, { type: "page", parent_table: "block", parent_id: P }), block(OWN, { type: "page", parent_table: "block", parent_id: P, permissions: restricted })];
    const out = await findMissing(rows(NEWER, OWN), { ...known, has: (x) => x === P }, new FakeSource(recs));
    expect(out.map((m) => [m.id, m.kind, m.exportedAncestor])).toEqual([
      [NEWER, "inherits", P],
      [OWN, "hidden", P],
    ]);
  });

  it("keeps a page with its own sharing a target below a page the login cannot read, or a top page", async () => {
    const LOCKED = id(53), OWN_UNDER_LOCKED = id(54), OWN_UNDER_TOP = id(55);
    const recs = [
      ...records,
      block(OWN_UNDER_LOCKED, { type: "page", parent_table: "block", parent_id: LOCKED, permissions: restricted }),
      block(OWN_UNDER_TOP, { type: "page", parent_table: "block", parent_id: UNDER_TOP, permissions: restricted }),
    ];
    recs.find((r) => r.id === UNDER_TOP)!.value.content = [OWN_UNDER_TOP];
    const out = await findMissing(rows(LOCKED, OWN_UNDER_LOCKED, TOP, UNDER_TOP, OWN_UNDER_TOP), known, new FakeSource(recs));
    expect(out.map((m) => [m.id, m.kind])).toEqual([
      [LOCKED, "unreadable"],
      [OWN_UNDER_LOCKED, "hidden"],
      [TOP, "top-level"],
      [UNDER_TOP, "under-target"],
      [OWN_UNDER_TOP, "hidden"],
    ]);
  });

  it("makes a page its own target when what it follows gets no connection", async () => {
    // UNDER_UNREADABLE follows UNREADABLE, which the CSV does not list (another teamspace, say).
    const out = await findMissing(rows(UNDER_UNREADABLE), known, new FakeSource(records));
    expect(out.map((m) => [m.id, m.kind])).toEqual([[UNDER_UNREADABLE, "hidden"]]);
  });

  it("checks a page export --update took out when it sits under an exported page", async () => {
    const GONE = id(56);
    const recs = [...records, block(GONE, { type: "page", parent_table: "block", parent_id: EXPORTED, permissions: restricted })];
    recs.find((r) => r.id === EXPORTED)!.value.content = [...(recs.find((r) => r.id === EXPORTED)!.value.content as string[]), GONE];
    const out = await findMissing(rows(GONE, REMOVED), { ...known, removed: (x) => x === GONE || x === REMOVED }, new FakeSource(recs));
    expect(out.map((m) => [m.id, m.kind])).toEqual([
      [GONE, "hidden"],
      [REMOVED, "removed"],
    ]);
  });

  it("stops at a page with a parent the records do not name (no endless walk)", async () => {
    const loop = [block(id(40), { type: "page", parent_table: "block", parent_id: id(41) }), block(id(41), { type: "page", parent_table: "block", parent_id: id(40), content: [id(40)] })];
    const out = await findMissing(rows(id(40)), { ...known, has: () => false }, new FakeSource(loop));
    expect(out).toHaveLength(1);
  });
});

describe("findMissing, edge cases", () => {
  it("checks a configured root that export --update took out (it lost the connection)", async () => {
    const LOST_ROOT = id(70), BELOW = id(71);
    const recs = [block(LOST_ROOT, { type: "page", parent_table: "team", parent_id: TEAM, permissions: restricted, content: [BELOW] }), block(BELOW, { type: "page", parent_table: "block", parent_id: LOST_ROOT })];
    const k = { ...known, removed: (x: string) => x === LOST_ROOT || x === BELOW, isRoot: (x: string) => x === LOST_ROOT };
    const out = await findMissing(rows(LOST_ROOT, BELOW), k, new FakeSource(recs));
    expect(out.map((m) => [m.id, m.kind])).toEqual([
      [LOST_ROOT, "top-level"],
      [BELOW, "under-target"],
    ]);
  });

  it("connects a page with its own sharing that the CSV does not list, instead of each page below it", async () => {
    const UNLISTED = id(72), A = id(73), B = id(74);
    const recs = [
      ...records,
      block(UNLISTED, { type: "collection_view", parent_table: "block", parent_id: EXPORTED, permissions: restricted, content: [A, B] }),
      block(A, { type: "page", parent_table: "block", parent_id: UNLISTED }),
      block(B, { type: "page", parent_table: "block", parent_id: UNLISTED }),
    ];
    recs.find((r) => r.id === EXPORTED)!.value.content = [...(recs.find((r) => r.id === EXPORTED)!.value.content as string[]), UNLISTED];
    const out = await findMissing(rows(A, B), known, new FakeSource(recs));
    expect(out.map((m) => [m.id, m.kind, m.target ?? m.exportedAncestor])).toEqual([
      [A, "under-target", UNLISTED],
      [B, "under-target", UNLISTED],
      [UNLISTED, "hidden", EXPORTED],
    ]);
  });
});

describe("planFromContentSearch", () => {
  it("connects the topmost targets only, with the integration of the roots", async () => {
    const rootRec = block(ROOT, { type: "page", parent_table: "team", parent_id: TEAM, permissions: [{ type: "bot_permission", bot_id: BOT, role: ROLE }] });
    const store = new ExportStore();
    store.addPage({ kind: "page", id: ROOT, title: "Root", parent: { type: "workspace" }, blocks: [], properties: {}, comments: [] } as unknown as ExportedPage);
    store.addPage({ kind: "page", id: EXPORTED, title: "Exported", parent: { type: "page_id", page_id: ROOT }, blocks: [{ id: COLUMN, type: "column_list", _children: [{ id: IN_COLUMN, type: "paragraph" }] }], properties: {}, comments: [] } as unknown as ExportedPage);
    const { plan, missing } = await planFromContentSearch({
      store,
      source: new FakeSource([rootRec, ...records.filter((r) => r.id !== ROOT)]),
      rootIds: [ROOT],
      rows: rows(EXPORTED, IN_COLUMN, HIDDEN, INSIDE_HIDDEN, TOP, UNDER_TOP, UNREADABLE),
      removed: new Set(),
    });
    expect(plan.botId).toBe(BOT);
    expect(plan.targets.map((t) => [t.id, t.reason, t.title, t.exportedParent])).toEqual([
      [HIDDEN, "hidden", "Hidden", EXPORTED],
      [TOP, "top-level", "Top", ""],
      [UNREADABLE, "unreadable", "(cannot be read with your login)", ""],
    ]);
    expect(missing.map((m) => m.kind)).toEqual(["hidden", "under-target", "top-level", "under-target", "unreadable"]);
  });
});

describe("content search CSV", () => {
  const csv = [
    "\uFEFFTitle,ID,Page Link,Teamspace,Page status,Content status,Audience",
    `A,${id(1)},https://example.com/a,Team,Active,None,shared externally`,
    `B,${id(2)},https://example.com/b,N/A,Active,None,private`,
    `C,${id(3)},https://example.com/c,team,In Trash,None,shared externally`,
    `"D, with comma",${id(4).replaceAll("-", "")},https://example.com/d,Other,Active,None,shared internally`,
  ].join("\n");

  it("keeps the active pages of the given teamspaces", () => {
    expect(parseContentSearchCsv(csv, ["team"])).toEqual([{ id: id(1), teamspace: "Team" }]);
    expect(parseContentSearchCsv(csv, ["Team", "Other"]).map((r) => r.id)).toEqual([id(1), id(4)]);
  });

  it("refuses a CSV without the columns it needs", () => {
    expect(() => parseContentSearchCsv("Name,Value\na,b\n", ["Team"])).toThrow(/ID.*Teamspace/);
  });

  it("asks to unzip the download first", async () => {
    await expect(readContentSearchCsv("/nowhere/download.zip", ["Team"])).rejects.toThrow(/unzip/);
  });
});

describe("removedExportIds", () => {
  it("lists the pages and databases in notion/removed/, and nothing when there is none", async () => {
    const root = await mkdtemp(join(tmpdir(), "n2c-audit-"));
    expect(await removedExportIds(root)).toEqual(new Set());
    await mkdir(join(root, "removed", "pages"), { recursive: true });
    await writeFile(join(root, "removed", "pages", `${id(5)}.json`), "{}");
    expect(await removedExportIds(root)).toEqual(new Set([id(5)]));
  });
});

describe("parentViaApi", () => {
  const notion = (parent: Record<string, unknown>, isDb = false) => ({
    pages: { retrieve: async () => (isDb ? Promise.reject(new Error("validation_error")) : { parent }) },
    databases: { retrieve: async () => ({ parent }) },
  });
  it("tells a teamspace top, a page, a block and a database apart", async () => {
    expect(await parentViaApi(notion({ type: "workspace", workspace: true }), id(1))).toEqual({ type: "workspace", id: "" });
    expect(await parentViaApi(notion({ type: "page_id", page_id: id(2) }), id(1))).toEqual({ type: "page", id: id(2) });
    expect(await parentViaApi(notion({ type: "block_id", block_id: id(3) }, true), id(1))).toEqual({ type: "block", id: id(3) });
    expect(await parentViaApi(notion({ type: "data_source_id", data_source_id: id(4) }), id(1))).toEqual({ type: "database", id: id(4) });
  });
});

describe("knownFromStore", () => {
  it("does not count a child page stub without a file of its own, nor a stale removed file", async () => {
    const { knownFromStore } = await import("../src/sharing/audit.js");
    const store = new ExportStore();
    store.addPage({ kind: "page", id: id(60), title: "P", parent: { type: "workspace" }, blocks: [{ id: id(61), type: "child_page" }, { id: id(62), type: "column_list", _children: [{ id: id(63), type: "paragraph" }] }], properties: {}, comments: [] } as unknown as ExportedPage);
    const k = knownFromStore(store, new Set([id(60), id(64)]));
    expect(k.pageOfBlock(id(61))).toBeUndefined();
    expect(k.pageOfBlock(id(63))).toBe(id(60));
    expect(k.removed(id(60))).toBe(false); // exported again since
    expect(k.removed(id(64))).toBe(true);
  });
});
