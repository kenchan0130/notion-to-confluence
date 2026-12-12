import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import type { ExportedPage } from "../src/notion/model.js";
import { UserDirectory } from "../src/users.js";
import { BrowserRecordSource, DumpRecordSource, isNavigationError, notionOrigin, recordsFromResponse, type NotionRecord, type RecordPointer, type RecordSource } from "../src/sharing/records.js";
import { loadSharingRecords, parsePermission, sharingOf } from "../src/sharing/sharing.js";
import { buildSharingRows, CONCERNS, sharingCsv, sharingSummary } from "../src/sharing/report.js";

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const SPACE = id(900);
const TEAM = id(800);
const OPEN_TEAM = id(801);
const GROUP = id(700);

const page = (n: number, title: string, parent: ExportedPage["parent"]): ExportedPage => ({
  kind: "page",
  id: id(n),
  url: `https://www.example.com/${n}`,
  title,
  parent,
  createdTime: "2026-01-01T00:00:00.000Z",
  createdBy: "u-a",
  lastEditedTime: "2026-01-01T00:00:00.000Z",
  lastEditedBy: "u-a",
  properties: {},
  blocks: [],
  comments: [],
});

// Records as the internal API returns them (shapes are assumptions, see sharing.ts).
// 1 Wiki (workspace, everyone) ─ 2 Handbook (inherits)
// 3 Secret (one user only) ─ 4 Notes (inherits)
// 5 Team page (parent: teamspace)
// 6 Public page (workspace + public)
// 7 Group page (group)
const blocks: Record<string, Record<string, unknown>> = {
  [id(1)]: { id: id(1), parent_table: "space", parent_id: SPACE, space_id: SPACE, permissions: [{ type: "space_permission", role: "editor" }] },
  [id(2)]: { id: id(2), parent_table: "block", parent_id: id(1), space_id: SPACE },
  [id(3)]: { id: id(3), parent_table: "space", parent_id: SPACE, space_id: SPACE, permissions: [{ type: "user_permission", role: "editor", user_id: "u-a" }] },
  [id(4)]: { id: id(4), parent_table: "block", parent_id: id(3), space_id: SPACE },
  [id(5)]: { id: id(5), parent_table: "team", parent_id: TEAM, space_id: SPACE },
  [id(6)]: {
    id: id(6),
    parent_table: "space",
    parent_id: SPACE,
    space_id: SPACE,
    permissions: [
      { type: "space_permission", role: "editor" },
      { type: "public_permission", role: "reader" },
    ],
  },
  // 8 Open team page: only an integration's permission, under a teamspace open to the workspace
  [id(8)]: { id: id(8), parent_table: "team", parent_id: OPEN_TEAM, space_id: SPACE, permissions: [{ type: "bot_permission", role: { read_content: true }, bot_id: "b-1" }] },
  // 9 Guest added under Wiki; 10 workspace access taken away under Wiki
  [id(9)]: { id: id(9), parent_table: "block", parent_id: id(1), space_id: SPACE, permissions: [{ type: "user_permission", role: "reader", user_id: "u-g" }] },
  [id(10)]: { id: id(10), parent_table: "block", parent_id: id(1), space_id: SPACE, permissions: [{ type: "space_permission", role: "none" }] },
  // 11 Board (own sharing under Wiki: two people and its teamspace) ─ 12 Minutes (inherits)
  [id(11)]: {
    id: id(11),
    parent_table: "block",
    parent_id: id(1),
    space_id: SPACE,
    permissions: [
      { type: "explicit_team_permission", role: "editor", team_id: TEAM },
      { type: "bot_permission", role: { read_content: true }, bot_id: "b-1" },
      { type: "user_permission", role: "editor", user_id: "u-a" },
      { type: "restricted_permission" },
    ],
  },
  [id(12)]: { id: id(12), parent_table: "block", parent_id: id(11), space_id: SPACE },
  // 13 Notice: own sharing that still names the whole workspace; 14 own sharing with nobody
  [id(13)]: {
    id: id(13),
    parent_table: "block",
    parent_id: id(3),
    space_id: SPACE,
    permissions: [{ type: "restricted_permission" }, { type: "user_permission", role: "editor", user_id: "u-a" }, { type: "space_permission", role: "editor" }],
  },
  [id(14)]: { id: id(14), parent_table: "block", parent_id: id(1), space_id: SPACE, permissions: [{ type: "restricted_permission" }, { type: "bot_permission", role: { read_content: true }, bot_id: "b-1" }] },
  [id(7)]: { id: id(7), parent_table: "space", parent_id: SPACE, space_id: SPACE, permissions: [{ type: "group_permission", role: "reader", group_id: GROUP }] },
};
const others: Record<string, Record<string, Record<string, unknown>>> = {
  space: { [SPACE]: { id: SPACE, name: "Example", permission_groups: [{ id: GROUP, name: "Engineering" }] } },
  team: {
    [TEAM]: { id: TEAM, name: "Platform" },
    [OPEN_TEAM]: {
      id: OPEN_TEAM,
      name: "Everyone",
      permissions: [
        { role: "editor", type: "explicit_team_owner_permission", team_id: OPEN_TEAM },
        { role: "editor", type: "explicit_team_permission", team_id: OPEN_TEAM },
        { role: "read_and_write", type: "space_permission" },
      ],
    },
  },
  notion_user: { "u-a": { id: "u-a", name: "Alice", email: "alice@example.com" } },
};

class FakeSource implements RecordSource {
  calls = 0;
  async fetch(pointers: RecordPointer[]): Promise<NotionRecord[]> {
    this.calls++;
    return pointers
      .map((p) => {
        const value = p.table === "block" ? blocks[p.id] : others[p.table]?.[p.id];
        return value ? { ...p, value } : undefined;
      })
      .filter((r): r is NotionRecord => !!r);
  }
}

function store() {
  const s = new ExportStore();
  s.addPage(page(1, "Wiki", { type: "workspace" }));
  s.addPage(page(2, "Handbook", { type: "page_id", id: id(1) }));
  s.addPage(page(3, "Secret", { type: "workspace" }));
  s.addPage(page(4, "Notes", { type: "page_id", id: id(3) }));
  s.addPage(page(5, "Team page", { type: "workspace" }));
  s.addPage(page(6, "Public page", { type: "workspace" }));
  s.addPage(page(7, "Group page", { type: "workspace" }));
  return s;
}

describe("Notion records", () => {
  it("reads both the flat and the nested recordMap shape", () => {
    const flat = recordsFromResponse({ recordMap: { block: { [id(1)]: { value: { id: id(1), x: 1 }, role: "editor" } } } });
    const nested = recordsFromResponse({ recordMap: { block: { [id(1)]: { value: { value: { id: id(1), x: 1 }, role: "editor" } } } } });
    expect(flat).toEqual([{ table: "block", id: id(1), value: { id: id(1), x: 1 } }]);
    expect(nested).toEqual(flat);
  });

  it("serves a saved dump without contacting Notion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-sharing-"));
    await writeFile(join(dir, "0001.json"), JSON.stringify({ request: {}, response: { recordMap: { block: { [id(1)]: { value: blocks[id(1)] } } } } }));
    const src = await DumpRecordSource.load(dir);
    expect(await src.fetch([{ table: "block", id: id(1) }, { table: "block", id: id(2) }])).toHaveLength(1);
  });

  it("maps permission types to principals", () => {
    expect(parsePermission({ type: "user_permission", role: "editor", user_id: "u-a" })).toEqual({ kind: "user", id: "u-a", role: "editor" });
    expect(parsePermission({ type: "public_permission", role: { read_content: true } })).toEqual({ kind: "public", role: '{"read_content":true}' });
    expect(parsePermission({ type: "something_new", role: "reader" })).toMatchObject({ kind: "unknown", id: "something_new" });
  });
});

describe("effective sharing", () => {
  it("inherits from the nearest ancestor with permissions and names people, groups and teamspaces", async () => {
    const src = new FakeSource();
    const cache = await loadSharingRecords(src, [id(2), id(4), id(5), id(7)]);
    expect(sharingOf(cache, id(2))).toMatchObject({ from: id(1), principals: [{ kind: "workspace", role: "editor" }] });
    expect(sharingOf(cache, id(4)).principals).toEqual([{ kind: "user", id: "u-a", role: "editor", name: "Alice", email: "alice@example.com" }]);
    expect(sharingOf(cache, id(5)).principals).toEqual([{ kind: "teamspace", id: TEAM, name: "Platform", role: "teamspace members" }]);
    expect(sharingOf(cache, id(7)).principals[0]).toMatchObject({ kind: "group", name: "Engineering" });
    // Level by level: a few requests, not one per page.
    const open = await loadSharingRecords(new FakeSource(), [id(8)]);
    expect(sharingOf(open, id(8))).toMatchObject({ from: OPEN_TEAM });
    expect(sharingOf(open, id(8)).principals.map((p) => p.kind)).toEqual(["teamspace", "workspace"]);
    // Own entries add to inherited ones; the nearer entry for the same principal wins.
    const extra = await loadSharingRecords(new FakeSource(), [id(9), id(10)]);
    expect(sharingOf(extra, id(9)).principals.map((p) => `${p.kind}=${p.role}`)).toEqual(["user=reader", "workspace=editor"]);
    expect(sharingOf(extra, id(10)).principals.map((p) => `${p.kind}=${p.role}`)).toEqual(["workspace=none"]);
    expect(src.calls).toBeLessThanOrEqual(4);
  });

  it("stops at a block with its own sharing instead of inheriting from above it", async () => {
    const cache = await loadSharingRecords(new FakeSource(), [id(12), id(13), id(14)]);
    // Wiki above it is open to the workspace; Board and what is under it are not.
    expect(sharingOf(cache, id(12))).toMatchObject({ from: id(11) });
    expect(sharingOf(cache, id(12)).principals.map((p) => p.kind)).toEqual(["teamspace", "user"]);
    expect(sharingOf(cache, id(13)).principals.map((p) => p.kind)).toEqual(["user", "workspace"]);
    expect(sharingOf(cache, id(14))).toMatchObject({ principals: [], note: expect.stringMatching(/own sharing/) });
  });

  it("reports pages the logged-in account cannot read", async () => {
    const cache = await loadSharingRecords(new FakeSource(), [id(99)]);
    expect(sharingOf(cache, id(99))).toMatchObject({ principals: [], note: expect.stringMatching(/no access/) });
  });
});

describe("sharing report", () => {
  async function rows(restricted: Record<string, { read: { users: string[]; groups: string[] } }> = {}) {
    const s = store();
    const cache = await loadSharingRecords(new FakeSource(), [...s.pages.keys()]);
    const users = UserDirectory.fromSources([{ id: "u-a", name: "Alice" }], undefined, { "u-a": "acc-a" });
    return buildSharingRows({
      store: s,
      sharingOf: (x) => sharingOf(cache, x),
      users,
      principalMap: { workspace: "g-all", Platform: "g-platform" },
      spaceOf: (x) => (x === id(3) || x === id(4) ? "200" : "100"),
      restrictionsFor: (x) => restricted[x],
    });
  }
  const by = (rs: Awaited<ReturnType<typeof rows>>, n: number) => rs.find((r) => r.notionId === id(n))!;

  it("flags pages that are limited in Notion but would be open in Confluence", async () => {
    const r = await rows();
    expect(by(r, 4)).toMatchObject({ path: "Secret / Notes", space: "200", sharingFrom: id(3), sharedWith: "user:Alice=editor", confluenceEquivalent: "account:acc-a" });
    expect(by(r, 4).concerns).toContain(CONCERNS.opensUp);
    expect(by(r, 2).concerns).toEqual([]);
    expect(by(r, 1)).toMatchObject({ sharingFrom: "itself", confluenceEquivalent: "group:g-all", n2cRestriction: "none (space permissions)" });
    expect(by(r, 5).confluenceEquivalent).toBe("group:g-platform");
    expect(by(r, 6).concerns).toContain(CONCERNS.public);
    expect(by(r, 7).concerns).toEqual(expect.arrayContaining([CONCERNS.unmapped, CONCERNS.opensUp]));
  });

  it("flags a page with its own sharing under a page open to everyone", async () => {
    const s = new ExportStore();
    s.addPage(page(1, "Wiki", { type: "workspace" }));
    s.addPage(page(11, "Board", { type: "page_id", id: id(1) }));
    s.addPage(page(12, "Minutes", { type: "page_id", id: id(11) }));
    const cache = await loadSharingRecords(new FakeSource(), [...s.pages.keys()]);
    const r = buildSharingRows({
      store: s,
      sharingOf: (x) => sharingOf(cache, x),
      users: UserDirectory.fromSources([{ id: "u-a", name: "Alice" }], undefined, { "u-a": "acc-a" }),
      principalMap: { workspace: "g-all", Platform: "g-platform" },
      spaceOf: () => "100",
      restrictionsFor: () => undefined,
    });
    expect(by(r, 1).concerns).toEqual([]);
    expect(by(r, 11).concerns).toEqual([CONCERNS.opensUp]);
    expect(by(r, 12)).toMatchObject({ sharingFrom: id(11), concerns: [CONCERNS.opensUp] });
  });

  it("flags people who would lose access through an n2c restriction", async () => {
    const r = await rows({ [id(4)]: { read: { users: ["acc-b"], groups: [] } }, [id(3)]: { read: { users: ["acc-a"], groups: [] } } });
    expect(by(r, 4).concerns).toContain(CONCERNS.mayLoseAccess);
    expect(by(r, 4).n2cRestriction).toBe("read: account:acc-b");
    expect(by(r, 3).concerns).toEqual([]);
  });

  it("writes a CSV and a per-space summary", async () => {
    const r = await rows();
    const csv = sharingCsv(r);
    expect(csv.split("\r\n")[0]).toBe("notion_id,kind,title,path,confluence_space,notion_sharing_from,notion_shared_with,confluence_equivalent,unmapped,n2c_restriction,concerns");
    const sum = sharingSummary(r);
    expect(sum.map((s) => [s.space, s.objects])).toEqual([["100", 5], ["200", 2]]);
    expect(sum.find((s) => s.space === "200")!.concerns[CONCERNS.opensUp]).toBe(2);
  });
});

describe("notionOrigin", () => {
  it("accepts Notion app hosts only", () => {
    expect(notionOrigin("https://app.notion.com/p/Page-0123456789abcdef0123456789abcdef")).toBe("https://app.notion.com");
    expect(notionOrigin("https://www.notion.so/x")).toBe("https://www.notion.so");
    expect(notionOrigin("https://accounts.example.com/login")).toBeUndefined();
    expect(notionOrigin("https://notion.so.example.com/")).toBeUndefined();
    expect(notionOrigin("about:blank")).toBeUndefined();
  });
});

describe("BrowserRecordSource", () => {
  it("tries again when the Notion app navigates during a read", async () => {
    let calls = 0;
    const page = {
      evaluate: async () => {
        if (++calls === 1) throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
        return { status: 200, json: { recordMap: { block: { "00000000-0000-0000-0000-000000000001": { value: { id: "00000000-0000-0000-0000-000000000001" } } } } } };
      },
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      url: () => "https://app.notion.com/",
    };
    const src = new BrowserRecordSource(page as never, "https://www.notion.so", undefined, 100);
    const got = await src.fetch([{ table: "block", id: "00000000-0000-0000-0000-000000000001" }]);
    expect(got.map((r) => r.id)).toEqual(["00000000-0000-0000-0000-000000000001"]);
    expect(calls).toBe(2);
  });

  it("tells navigation errors from others", () => {
    expect(isNavigationError(new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation"))).toBe(true);
    expect(isNavigationError(new Error("Notion /api/v3/syncRecordValues answered 401"))).toBe(false);
  });
});
