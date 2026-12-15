import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import type { ExportedPage } from "../src/notion/model.js";
import { APIResponseError } from "@notionhq/client";
import { connectTransaction, integrationAccess, integrationOf, planConnections, unreadableExported, userPermissionTransaction } from "../src/sharing/connect.js";
import { grantsPath, loadGrants, saveGrants, withGrant, withoutGrant } from "../src/sharing/grants.js";
import type { NotionRecord, RecordPointer, RecordSource } from "../src/sharing/records.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ROOT = id(1);
const PARENT = id(2); // exported, holds a hidden page inside a toggle
const TOGGLE = id(3);
const HIDDEN = id(4); // restricted, not exported
const INNER = id(5); // inside HIDDEN, inherits from it
const INNER_RESTRICTED = id(6); // inside HIDDEN, its own sharing
const DELETED = id(7);
const NEW_PAGE = id(8); // created after the export, inherits the connection
const HIDDEN_COLUMN = id(9); // a block the export lacks, holding a restricted page
const IN_COLUMN = id(10);
const UNREADABLE = id(12); // shared with a few people, not with the logged-in user
const UNREADABLE_EMPTY = id(13); // the same, answered as an empty record
const SPACE = id(90);
const BOT = id(91);
const OTHER_BOT = id(92);
const ROLE = { read_content: true, read_comment: true };

const page = (pid: string, blocks: ExportedPage["blocks"]): ExportedPage =>
  ({
    kind: "page",
    id: pid,
    url: "",
    title: "T",
    parent: { type: "workspace" },
    createdTime: "2025-01-01T00:00:00.000Z",
    createdBy: "u",
    lastEditedTime: "2025-01-01T00:00:00.000Z",
    lastEditedBy: "u",
    properties: {},
    blocks,
    comments: [],
  }) as unknown as ExportedPage;

const block = (bid: string, value: Record<string, unknown>): NotionRecord => ({ table: "block", id: bid, value: { id: bid, space_id: SPACE, alive: true, ...value } });
const bot = (b: string) => ({ type: "bot_permission", bot_id: b, role: ROLE });

class FakeSource implements RecordSource {
  constructor(private readonly records: NotionRecord[]) {}
  async fetch(pointers: RecordPointer[]) {
    return pointers.map((p) => this.records.find((r) => r.table === p.table && r.id === p.id)).filter((r): r is NotionRecord => !!r);
  }
}

const setup = (hiddenPermissions: unknown[], parentFirst = true) => {
  // Roots carry the workspace id; a page that cannot be read does not.
  const store = new ExportStore();
  const pages = [page(ROOT, [{ id: PARENT, type: "child_page" }]), page(PARENT, [{ id: TOGGLE, type: "toggle", has_children: true, _children: [] }])];
  for (const p of parentFirst ? pages : pages.reverse()) store.addPage(p);
  const source = new FakeSource([
    block(ROOT, { type: "page", content: [PARENT], permissions: [bot(BOT), bot(OTHER_BOT)] }),
    block(PARENT, { type: "page", content: [TOGGLE, DELETED, NEW_PAGE, HIDDEN_COLUMN, UNREADABLE, UNREADABLE_EMPTY] }),
    { table: "block", id: UNREADABLE_EMPTY, value: { role: "none" } },
    block(NEW_PAGE, { type: "page", properties: { title: [["New"]] } }),
    block(HIDDEN_COLUMN, { type: "column_list", content: [IN_COLUMN] }),
    block(IN_COLUMN, { type: "collection_view_page", collection_id: id(11), permissions: [{ type: "restricted_permission" }] }),
    { table: "collection", id: id(11), value: { name: [["Ledger"]] } },
    block(TOGGLE, { type: "toggle", content: [HIDDEN] }),
    block(HIDDEN, { type: "page", properties: { title: [["Payroll"]] }, content: [INNER, INNER_RESTRICTED], permissions: hiddenPermissions }),
    block(INNER, { type: "page", properties: { title: [["Inner"]] } }),
    block(INNER_RESTRICTED, { type: "page", properties: { title: [["Own sharing"]] }, permissions: [{ type: "restricted_permission" }] }),
    block(DELETED, { type: "page", alive: false }),
  ]);
  return { store, source };
};

describe("connect", () => {
  it("finds hidden pages, also inside toggles, and restricted pages inside them", async () => {
    const { store, source } = setup([{ type: "restricted_permission" }]);
    const plan = await planConnections({ store, source, rootIds: [ROOT], botId: BOT });
    expect(plan.botId).toBe(BOT);
    expect(plan.role).toEqual(ROLE);
    const rows = plan.targets.map((t) => [t.id, t.title, t.reason, t.exportedParent, t.connected]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(rows).toEqual([
      [HIDDEN, "Payroll", "hidden", PARENT, false],
      [INNER_RESTRICTED, "Own sharing", "restricted-inside", PARENT, false],
      [NEW_PAGE, "New", "not-exported", PARENT, false],
      [IN_COLUMN, "Ledger", "restricted-inside", PARENT, false],
      [UNREADABLE, "(cannot be read with your login)", "unreadable", PARENT, false],
      [UNREADABLE_EMPTY, "(cannot be read with your login)", "unreadable", PARENT, false],
    ]);
    // The space of a page that cannot be read is the roots' workspace.
    expect(plan.targets.find((t) => t.id === UNREADABLE)?.spaceId).toBe(SPACE);
  });

  it("names the page that holds a hidden one, whatever order the pages were loaded in", async () => {
    const { store, source } = setup([{ type: "restricted_permission" }], false);
    const plan = await planConnections({ store, source, rootIds: [ROOT], botId: BOT });
    expect(new Set(plan.targets.map((t) => t.exportedParent))).toEqual(new Set([PARENT]));
  });

  it("marks a page that already has the integration", async () => {
    const { store, source } = setup([{ type: "restricted_permission" }, bot(BOT)]);
    const plan = await planConnections({ store, source, rootIds: [ROOT], botId: BOT });
    expect(plan.targets.find((t) => t.id === HIDDEN)).toMatchObject({ id: HIDDEN, reason: "hidden", connected: true });
  });

  it("takes the integration every root shares, or asks which one", () => {
    const root = (perms: unknown[]) => block(ROOT, { type: "page", permissions: perms });
    expect(integrationOf([root([bot(BOT)])])).toEqual({ botId: BOT, role: ROLE });
    expect(() => integrationOf([root([bot(BOT), bot(OTHER_BOT)])])).toThrow(/--bot/);
    expect(() => integrationOf([root([bot(BOT)])], OTHER_BOT)).toThrow(/not shared with every root/);
    expect(() => integrationOf([root([])])).toThrow(/no root is shared/);
    // A root that inherits the connection (a row of a shared database) has no bot of its own.
    expect(integrationOf([root([bot(BOT), bot(OTHER_BOT)]), root([bot(BOT)]), root([])])).toEqual({ botId: BOT, role: ROLE });
  });

  it("builds the transaction the web app sends", () => {
    let n = 0;
    const body = connectTransaction({ id: HIDDEN, spaceId: SPACE }, BOT, ROLE, () => `uuid-${++n}`);
    expect(body).toEqual({
      requestId: "uuid-1",
      transactions: [
        {
          id: "uuid-2",
          spaceId: SPACE,
          debug: { userAction: "n2c.connect" },
          operations: [
            {
              pointer: { table: "block", id: HIDDEN, spaceId: SPACE },
              path: ["permissions"],
              command: "setPermissionItem",
              args: { type: "bot_permission", bot_id: BOT, parent_id: SPACE, parent_table: "space", role: ROLE },
            },
          ],
        },
      ],
    });
  });

  it("sends admin-mode changes and removals the way the admin content search does", () => {
    const body = connectTransaction({ id: HIDDEN, spaceId: SPACE }, BOT, "none", () => "uuid", true);
    const tx = body.transactions[0]!;
    expect(tx.inSudoMode).toBe(true);
    expect(tx.debug.userAction).toBe("n2c.connect.revert");
    expect(tx.operations[0]!.args).toMatchObject({ type: "bot_permission", bot_id: BOT, role: "none" });
    expect(connectTransaction({ id: HIDDEN, spaceId: SPACE }, BOT, ROLE, () => "uuid").transactions[0]).not.toHaveProperty("inSudoMode");
  });
});

describe("connect --self", () => {
  it("lists the topmost exported objects the login cannot read", async () => {
    const { store, source } = setup([{ type: "restricted_permission" }]);
    // HIDDEN and INNER are exported now; the login can read neither (HIDDEN shared with a few people).
    store.addPage({ ...page(HIDDEN, []), parent: { type: "block_id", id: TOGGLE } } as ExportedPage);
    store.addPage({ ...page(INNER, []), parent: { type: "page_id", id: HIDDEN } } as ExportedPage);
    const unreadable = new FakeSource(
      (source as unknown as { records: NotionRecord[] }).records.filter((r) => r.id !== HIDDEN && r.id !== INNER),
    );
    expect((await unreadableExported(store, unreadable)).map((t) => t.id)).toEqual([HIDDEN]);
    expect(await unreadableExported(store, source)).toEqual([]);
  });

  it("gives and takes away read access in admin mode", () => {
    const tx = userPermissionTransaction({ id: HIDDEN, spaceId: SPACE }, id(93), "reader", () => "uuid").transactions[0]!;
    expect(tx.inSudoMode).toBe(true);
    expect(tx.operations[0]).toEqual({
      pointer: { table: "block", id: HIDDEN, spaceId: SPACE },
      path: ["permissions"],
      command: "setPermissionItem",
      args: { type: "user_permission", role: "reader", user_id: id(93) },
    });
    expect(userPermissionTransaction({ id: HIDDEN, spaceId: SPACE }, id(93), "none", () => "uuid").transactions[0]!.operations[0]!.args.role).toBe("none");
  });
});

describe("integrationAccess", () => {
  const err = (code: string, status: number) =>
    new APIResponseError({ code: code as never, message: code, headers: {} as never, status, rawBodyText: "{}" } as never);
  const client = (page: () => unknown, database: () => unknown) =>
    ({ pages: { retrieve: async () => page() }, databases: { retrieve: async () => database() } }) as never;
  const fail = (e: Error) => () => {
    throw e;
  };

  it("tells readable, trashed and unseen pages and databases apart", async () => {
    expect(await integrationAccess(client(() => ({ in_trash: false }), fail(err("object_not_found", 404))), HIDDEN)).toBe("readable");
    expect(await integrationAccess(client(() => ({ in_trash: true }), fail(err("object_not_found", 404))), HIDDEN)).toBe("trashed");
    expect(await integrationAccess(client(fail(err("validation_error", 400)), () => ({ archived: false })), HIDDEN)).toBe("readable");
    expect(await integrationAccess(client(fail(err("object_not_found", 404)), fail(err("object_not_found", 404))), HIDDEN)).toBe("none");
    expect(await integrationAccess(client(fail(err("restricted_resource", 403)), fail(err("restricted_resource", 403))), HIDDEN)).toBe("none");
  });

  it("does not read other errors as no access", async () => {
    await expect(integrationAccess(client(fail(err("object_not_found", 404)), fail(err("validation_error", 400))), HIDDEN)).rejects.toThrow();
    await expect(integrationAccess(client(fail(err("unauthorized", 401)), () => ({})), HIDDEN)).rejects.toThrow();
  });
});

describe("connect grants", () => {
  const grant = (gid: string, botId = BOT) => ({ id: gid, kind: "bot" as const, botId, spaceId: SPACE, admin: false, title: "T", exportedParent: PARENT, grantedAt: "2025-01-01T00:00:00.000Z" });

  it("keeps the integration and the user apart on the same page", () => {
    const g = withGrant(withGrant({ grants: [] }, grant(HIDDEN)), { ...grant(HIDDEN), kind: "user" });
    expect(g.grants).toHaveLength(2);
    expect(withoutGrant(g, { id: HIDDEN, botId: BOT, kind: "user" }).grants.map((x) => x.kind)).toEqual(["bot"]);
  });

  it("keeps one record per page and integration, and drops it on revert", () => {
    let g = withGrant({ grants: [] }, grant(HIDDEN));
    g = withGrant(g, { ...grant(HIDDEN), admin: true });
    g = withGrant(g, grant(HIDDEN, OTHER_BOT));
    expect(g.grants.map((x) => [x.id, x.botId, x.admin])).toEqual([
      [HIDDEN, BOT, true],
      [HIDDEN, OTHER_BOT, false],
    ]);
    expect(withoutGrant(g, { id: HIDDEN.replaceAll("-", ""), botId: BOT }).grants.map((x) => x.botId)).toEqual([OTHER_BOT]);
  });

  it("reads a missing file as empty and refuses a broken one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-grants-"));
    expect(await loadGrants(dir)).toEqual({ grants: [] });
    await saveGrants(dir, { grants: [grant(HIDDEN)] });
    expect((await loadGrants(dir)).grants).toHaveLength(1);
    await writeFile(grantsPath(dir), "{");
    await expect(loadGrants(dir)).rejects.toThrow(/fix it by hand/);
    // Records written before access for the user was recorded are connections.
    await writeFile(grantsPath(dir), JSON.stringify({ grants: [{ ...grant(HIDDEN), kind: undefined }] }));
    expect((await loadGrants(dir)).grants[0]!.kind).toBe("bot");
    await writeFile(grantsPath(dir), "null");
    await expect(loadGrants(dir)).rejects.toThrow(/not a list of connections/);
    await writeFile(grantsPath(dir), JSON.stringify({ grants: [{ id: HIDDEN }] }));
    await expect(loadGrants(dir)).rejects.toThrow(/not a list of connections/);
  });
});
