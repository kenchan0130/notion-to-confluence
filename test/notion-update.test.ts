import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APIResponseError, type Client } from "@notionhq/client";
import { describe, expect, it } from "vitest";
import { NotionExporter } from "../src/notion/exporter.js";
import { childRefs, isUnchanged, readExtraRowIds, readRefreshIds, removeRefreshIds, writeExtraRowIds, writeRefreshIds } from "../src/notion/update.js";
import { exportPaths } from "../src/notion/exporter.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = id(1); // root page
const C = id(2); // child page of P
const D = id(3); // database in P
const R1 = id(4);
const R2 = id(5);
const R3 = id(6);
const DS = id(7);
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";

type FakePage = { lastEdited: string; parent: Record<string, string>; archived?: boolean; created?: string };

interface World {
  pages: Map<string, FakePage>;
  blocks: Map<string, unknown[]>;
  rows: string[];
  dbLastEdited: string;
}

function page(pid: string, w: World) {
  const p = w.pages.get(pid)!;
  return {
    object: "page",
    id: pid,
    url: `https://www.example.com/${pid}`,
    parent: p.parent,
    created_time: p.created ?? OLD,
    created_by: { id: "u1" },
    last_edited_time: p.lastEdited,
    last_edited_by: { id: "u1" },
    archived: p.archived ?? false,
    properties: { title: { type: "title", title: [{ plain_text: `T ${pid}` }] } },
  };
}

const notFound = () =>
  new APIResponseError({ code: "object_not_found" as never, message: "not found", headers: {} as never, status: 404, rawBodyText: "{}" } as never);

/** A fake Notion client over `w`, counting body fetches per page. */
function fakeNotion(w: World, bodyFetches: string[]): Client {
  const list = <T>(results: T[]) => ({ object: "list", results, next_cursor: null, has_more: false });
  return {
    users: { list: async () => list([]) },
    pages: {
      retrieve: async ({ page_id }: { page_id: string }) => {
        if (!w.pages.has(page_id)) throw notFound();
        return page(page_id, w);
      },
    },
    blocks: {
      children: {
        list: async ({ block_id }: { block_id: string }) => {
          bodyFetches.push(block_id);
          return list(w.blocks.get(block_id) ?? []);
        },
      },
    },
    comments: { list: async () => list([]) },
    databases: {
      retrieve: async ({ database_id }: { database_id: string }) => {
        if (database_id !== D) throw notFound();
        return { object: "database", id: D, parent: { type: "page_id", page_id: P }, title: [], data_sources: [{ id: DS, name: "DS" }], last_edited_time: w.dbLastEdited };
      },
    },
    dataSources: {
      retrieve: async () => ({ properties: {} }),
      query: async () => list(w.rows.map((r) => page(r, w))),
    },
  } as unknown as Client;
}

function world(): World {
  const row = { type: "data_source_id", data_source_id: DS };
  return {
    pages: new Map<string, FakePage>([
      [P, { lastEdited: OLD, parent: { type: "workspace", workspace: "true" } }],
      [C, { lastEdited: OLD, parent: { type: "page_id", page_id: P } }],
      [R1, { lastEdited: OLD, parent: row }],
      [R2, { lastEdited: OLD, parent: row }],
      [R3, { lastEdited: OLD, parent: row }],
    ]),
    blocks: new Map([
      [P, [{ object: "block", id: C, type: "child_page", has_children: false, child_page: { title: "C" } }, { object: "block", id: D, type: "child_database", has_children: false, child_database: { title: "D" } }]],
    ]),
    rows: [R1, R2],
    dbLastEdited: OLD,
  };
}

describe("export --update", () => {
  it("fetches only changed objects, adds new rows and moves removed ones away", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);

    // Notion changes: C edited, R2 deleted, R3 added; P, D and R1 untouched.
    w.pages.get(C)!.lastEdited = NEW;
    w.pages.delete(R2);
    w.rows = [R1, R3];

    const fetched: string[] = [];
    const logs: string[] = [];
    await new NotionExporter(fakeNotion(w, fetched), { outDir, update: true, log: (m) => logs.push(m) }).run([P]);

    expect(fetched.sort()).toEqual([C, R3].sort()); // P and R1 are not read again
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.added).toEqual([R3]);
    expect(report.changed).toEqual([C]);
    expect(report.removed).toEqual([{ id: R2, kind: "page", reason: expect.stringContaining("not reached") }]);
    expect(report.unchanged).toBe(3); // P, D, R1
    expect(await readdir(join(outDir, "notion", "removed", "pages"))).toEqual([`${R2}.json`]);
    expect((await readdir(join(outDir, "notion", "pages"))).sort()).toEqual([P, C, R1, R3].map((x) => `${x}.json`).sort());
    const db = JSON.parse(await readFile(join(outDir, "notion", "databases", `${D}.json`), "utf8"));
    expect(db.dataSources[0].rowIds).toEqual([R1, R3]);
    expect(logs.at(-1)).toContain("1 added, 1 changed, 3 unchanged, 1 removed");
  });

  it("reads a page again for refreshIds although unchanged, finding a page shared later", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    // A page under P becomes visible to the integration: P's edit time does not move.
    const N = id(8);
    w.pages.set(N, { lastEdited: OLD, parent: { type: "page_id", page_id: P } });
    w.blocks.set(P, [...w.blocks.get(P)!, { object: "block", id: N, type: "child_page", has_children: false, child_page: { title: "N" } }]);

    const plain: string[] = [];
    await new NotionExporter(fakeNotion(w, plain), { outDir, update: true }).run([P]);
    expect(plain).toEqual([]); // P is unchanged, so N stays unseen

    const fetched: string[] = [];
    const exporter = new NotionExporter(fakeNotion(w, fetched), { outDir, update: true, refreshIds: [P, id(9)] });
    await exporter.run([P]);
    expect(fetched.sort()).toEqual([P, N].sort());
    expect([...exporter.refreshed]).toEqual([P]); // id(9) was not reached
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.added).toEqual([N]);
    expect(report.changed).toEqual([P]);
  });

  it("reads rows the data source query leaves out (extraRowIds) and keeps them on later updates", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    // A row with sharing of its own, connected later: readable, but not in the query results.
    const HID = id(10);
    w.pages.set(HID, { lastEdited: OLD, parent: { type: "data_source_id", data_source_id: DS } });
    const logs: string[] = [];
    await new NotionExporter(fakeNotion(w, []), { outDir, update: true, extraRowIds: [HID, id(11)], log: (m) => logs.push(m) }).run([P]);
    const db = JSON.parse(await readFile(join(outDir, "notion", "databases", `${D}.json`), "utf8"));
    expect(db.dataSources[0].rowIds).toContain(HID);
    expect(await readdir(join(outDir, "notion", "pages"))).toContain(`${HID}.json`);
    // One that is not found (deleted, or no longer shared) is simply not exported.
    expect(logs.some((l) => l.includes(id(11)))).toBe(false);
    expect(logs.some((l) => l.includes("extra rows: 1 not exported"))).toBe(false);
    // The next update keeps it (it is not "not reached").
    await new NotionExporter(fakeNotion(w, []), { outDir, update: true, extraRowIds: [HID] }).run([P]);
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.removed).toEqual([]);
    expect(await readdir(join(outDir, "notion", "pages"))).toContain(`${HID}.json`);
  });

  it("does not report an extra row the query lists as unplaced", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const logs: string[] = [];
    await new NotionExporter(fakeNotion(w, []), { outDir, extraRowIds: [R1], log: (m) => logs.push(m) }).run([P]);
    // Under a row cap, and on --resume (the saved database is not queried again).
    await new NotionExporter(fakeNotion(w, []), { outDir: await mkdtemp(join(tmpdir(), "n2c-update-")), maxRowsPerDatabase: 5, extraRowIds: [R1], log: (m) => logs.push(m) }).run([P]);
    await new NotionExporter(fakeNotion(w, []), { outDir, resume: true, extraRowIds: [R1], log: (m) => logs.push(m) }).run([P]);
    expect(logs.some((l) => l.includes("not exported"))).toBe(false);
  });

  it("keeps an extra row that cannot be read for a passing reason, and reports a failure", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const HID = id(12);
    w.pages.set(HID, { lastEdited: OLD, parent: { type: "data_source_id", data_source_id: DS } });
    await new NotionExporter(fakeNotion(w, []), { outDir, extraRowIds: [HID] }).run([P]);
    const flaky = fakeNotion(w, []);
    const retrieve = flaky.pages.retrieve.bind(flaky.pages);
    (flaky.pages as { retrieve: unknown }).retrieve = async (a: { page_id: string }) => {
      if (a.page_id === HID) throw new Error("socket hang up");
      return retrieve(a as never);
    };
    const before = process.exitCode;
    await new NotionExporter(flaky, { outDir, update: true, extraRowIds: [HID] }).run([P]);
    process.exitCode = before;
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.removed).toEqual([]);
    const db = JSON.parse(await readFile(join(outDir, "notion", "databases", `${D}.json`), "utf8"));
    expect(db.dataSources[0].rowIds).toContain(HID);
    const failures = JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"));
    expect(failures.map((f: { id: string }) => f.id)).toContain(HID);
  });

  it("keeps exported rows under the row cap when a new row comes first", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const R4 = id(8); // an old row that was never exported because of the cap
    w.pages.set(R4, { lastEdited: OLD, parent: { type: "data_source_id", data_source_id: DS } });
    w.rows = [R1, R2, R4];
    await new NotionExporter(fakeNotion(w, []), { outDir, maxRowsPerDatabase: 2 }).run([P]);

    w.pages.get(R3)!.created = "2999-01-01T00:00:00.000Z"; // created after the first export
    w.rows = [R3, R4, R1, R2]; // the query returns the new row first
    await new NotionExporter(fakeNotion(w, []), { outDir, update: true, maxRowsPerDatabase: 2 }).run([P]);

    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.removed).toEqual([]);
    expect(report.added).toEqual([R3]);
    const db = JSON.parse(await readFile(join(outDir, "notion", "databases", `${D}.json`), "utf8"));
    expect(db.dataSources[0].rowIds).toEqual([R3, R1, R2]);
  });

  it("--resume walks on from pages and databases already exported", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    // Interrupted run: the root and the database files exist, a child page and a row do not.
    await rm(join(outDir, "notion", "pages", `${C}.json`));
    await rm(join(outDir, "notion", "pages", `${R2}.json`));
    const fetched: string[] = [];
    await new NotionExporter(fakeNotion(w, fetched), { outDir, resume: true, log: () => {} }).run([P]);
    expect(fetched.sort()).toEqual([C, R2].sort());
    expect((await readdir(join(outDir, "notion", "pages"))).sort()).toEqual([P, C, R1, R2].map((x) => `${x}.json`).sort());
  });

  it("reads comments on blocks too, noting which block", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const B = id(20);
    w.blocks.set(C, [{ object: "block", id: B, type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: "Hello block" }] } }]);
    const notion = fakeNotion(w, []) as unknown as { comments: { list: (a: { block_id: string }) => Promise<unknown> } };
    notion.comments.list = async ({ block_id }) => ({
      object: "list",
      next_cursor: null,
      has_more: false,
      results: block_id === B ? [{ id: "cm-1", created_time: OLD, created_by: { id: "u1" }, rich_text: [], discussion_id: "d-1" }] : [],
    });
    await new NotionExporter(notion as unknown as Client, { outDir }).run([P]);
    const child = JSON.parse(await readFile(join(outDir, "notion", "pages", `${C}.json`), "utf8"));
    expect(child.comments).toMatchObject([{ id: "cm-1", blockId: B, blockExcerpt: "Hello block" }]);
  });

  it("fails a page whose comments cannot be read, so --resume fetches it again", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const notion = fakeNotion(w, []) as unknown as { comments: { list: (a: { block_id: string }) => Promise<unknown> } };
    const ok = notion.comments.list;
    notion.comments.list = async (a) => {
      if (a.block_id === C) throw new Error("Request to Notion API failed with status: 502");
      return ok(a);
    };
    const prevExitCode = process.exitCode;
    await new NotionExporter(notion as unknown as Client, { outDir, log: () => {} }).run([P]);
    process.exitCode = prevExitCode;
    const failures = JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"));
    expect(failures).toMatchObject([{ id: C, kind: "page" }]);
    expect(await readdir(join(outDir, "notion", "pages"))).not.toContain(`${C}.json`);

    notion.comments.list = ok;
    const fetched: string[] = [];
    await new NotionExporter(fakeNotion(w, fetched), { outDir, resume: true, log: () => {} }).run([P]);
    expect(fetched).toEqual([C]);
    expect(JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"))).toEqual([]);
  });

  it("skips the comments of a block that cannot have them, keeping the page", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const B = id(21);
    w.blocks.set(C, [{ object: "block", id: B, type: "paragraph", has_children: false, paragraph: { rich_text: [] } }]);
    const notion = fakeNotion(w, []) as unknown as { comments: { list: (a: { block_id: string }) => Promise<unknown> } };
    const ok = notion.comments.list;
    notion.comments.list = async (a) => {
      if (a.block_id === B) throw notFound();
      return ok(a);
    };
    const logs: string[] = [];
    await new NotionExporter(notion as unknown as Client, { outDir, log: (m) => logs.push(m) }).run([P]);
    expect(JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"))).toEqual([]);
    expect(await readdir(join(outDir, "notion", "pages"))).toContain(`${C}.json`);
    expect(logs.some((m) => m.startsWith(`skipped comments of ${B}`))).toBe(true);
  });

  it("exports a page without comments when the integration may not read them", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const notion = fakeNotion(w, []) as unknown as { comments: { list: () => Promise<unknown> } };
    notion.comments.list = async () => {
      throw new APIResponseError({ code: "restricted_resource" as never, message: "no capability", headers: {} as never, status: 403, rawBodyText: "{}" } as never);
    };
    const logs: string[] = [];
    await new NotionExporter(notion as unknown as Client, { outDir, log: (m) => logs.push(m) }).run([P]);
    expect(JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"))).toEqual([]);
    expect(logs.some((m) => m.includes("read-comments capability"))).toBe(true);
  });

  it("applies the row cap to a database the previous export did not have", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const blocksOfP = w.blocks.get(P)!;
    w.blocks.set(P, blocksOfP.filter((b) => (b as { id: string }).id !== D)); // D not reachable yet
    await new NotionExporter(fakeNotion(w, []), { outDir, maxRowsPerDatabase: 1 }).run([P]);
    w.blocks.set(P, blocksOfP); // D added to the page later
    w.pages.get(P)!.lastEdited = NEW;
    await new NotionExporter(fakeNotion(w, []), { outDir, update: true, maxRowsPerDatabase: 1 }).run([P]);
    const db = JSON.parse(await readFile(join(outDir, "notion", "databases", `${D}.json`), "utf8"));
    expect(db.dataSources[0].rowIds).toEqual([R1]);
  });

  it("--resume keeps the time the interrupted export started", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    const started = JSON.parse(await readFile(join(outDir, "notion", "export-started.json"), "utf8")).startedAt;
    await new NotionExporter(fakeNotion(w, []), { outDir, resume: true, log: () => {} }).run([P]);
    const manifest = JSON.parse(await readFile(join(outDir, "notion", "manifest.json"), "utf8"));
    expect(manifest.exportedAt).toBe(started);
  });

  it("keeps non-ASCII property names apart in file names", async () => {
    const { safe } = await import("../src/notion/exporter.js");
    expect(safe("Files")).toBe("Files");
    expect(safe("添付")).not.toBe(safe("資料"));
    expect(safe("添付")).toMatch(/^_+_[0-9a-f]{8}$/);
  });

  it("records a failing object, finishes the rest, and --resume retries it", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    const notion = fakeNotion(w, []) as unknown as { pages: { retrieve: (a: { page_id: string }) => Promise<unknown> } };
    const retrieve = notion.pages.retrieve;
    let broken = true;
    notion.pages.retrieve = async (a) => {
      if (broken && a.page_id === C) throw new Error("boom");
      return retrieve(a);
    };
    await new NotionExporter(notion as unknown as Client, { outDir, log: () => {} }).run([P]);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    const failures = JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"));
    expect(failures).toEqual([{ id: C, kind: "page", error: "boom" }]);
    expect((await readdir(join(outDir, "notion", "pages"))).sort()).toEqual([P, R1, R2].map((x) => `${x}.json`).sort());
    broken = false;
    await new NotionExporter(notion as unknown as Client, { outDir, resume: true, log: () => {} }).run([P]);
    expect((await readdir(join(outDir, "notion", "pages"))).sort()).toEqual([P, C, R1, R2].map((x) => `${x}.json`).sort());
    expect(JSON.parse(await readFile(join(outDir, "notion", "export-failures.json"), "utf8"))).toEqual([]);
  });

  it("--update does not report what lies under a failing page as removed", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    w.pages.get(P)!.lastEdited = NEW; // P must be fetched again, and that fails
    const notion = fakeNotion(w, []) as unknown as { blocks: { children: { list: (a: { block_id: string }) => Promise<unknown> } } };
    const list = notion.blocks.children.list;
    notion.blocks.children.list = async (a) => {
      if (a.block_id === P) throw new Error("boom");
      return list(a);
    };
    await new NotionExporter(notion as unknown as Client, { outDir, update: true, log: () => {} }).run([P]);
    process.exitCode = undefined;
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.removed).toEqual([]);
  });

  it("reports archived pages as removed", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    const w = world();
    await new NotionExporter(fakeNotion(w, []), { outDir }).run([P]);
    w.pages.get(C)!.archived = true;
    w.pages.get(C)!.lastEdited = NEW;
    await new NotionExporter(fakeNotion(w, []), { outDir, update: true }).run([P]);
    const report = JSON.parse(await readFile(join(outDir, "notion", "update-report.json"), "utf8"));
    expect(report.removed).toEqual([{ id: C, kind: "page", reason: "archived or in the trash" }]);
  });

  it("refuses --update with --resume", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-update-"));
    await expect(new NotionExporter(fakeNotion(world(), []), { outDir, update: true, resume: true }).run([P])).rejects.toThrow(/cannot be combined/);
  });
});

describe("update helpers", () => {
  it("keeps the pages to read again that were not reached", async () => {
    const paths = exportPaths(await mkdtemp(join(tmpdir(), "n2c-refresh-")));
    await writeRefreshIds(paths, [P, C]);
    await writeRefreshIds(paths, [C, D]);
    expect(await readRefreshIds(paths)).toEqual([P, C, D].sort());
    expect(await removeRefreshIds(paths, new Set([P, D]))).toEqual([C]);
    expect(await removeRefreshIds(paths, new Set([C]))).toEqual([]);
    expect(await readRefreshIds(paths)).toEqual([]);
  });

  it("treats a file as current only when written a minute after the edit", () => {
    const local = { kind: "page" as const, lastEditedTime: OLD, exportedAt: "2026-01-01T00:00:59.000Z" };
    expect(isUnchanged(OLD, local)).toBe(false); // same minute: an edit may be missing
    expect(isUnchanged(OLD, { ...local, exportedAt: "2026-01-01T00:01:00.000Z" })).toBe(true);
    expect(isUnchanged(NEW, { ...local, exportedAt: "2026-01-03T00:00:00.000Z" })).toBe(false);
    expect(isUnchanged(OLD, { kind: "page", lastEditedTime: OLD }, "2026-01-05T00:00:00.000Z")).toBe(true); // manifest fallback
    expect(isUnchanged(OLD, { kind: "page", lastEditedTime: OLD })).toBe(false);
    expect(isUnchanged(OLD, undefined)).toBe(false);
  });

  it("finds child pages and databases in nested blocks", () => {
    expect(
      childRefs([
        { id: "a", type: "child_page" },
        { id: "b", type: "toggle", _children: [{ id: "c", type: "child_database" }] },
        { id: "d", type: "paragraph" },
      ]),
    ).toEqual([
      { kind: "page", id: "a" },
      { kind: "database", id: "c" },
    ]);
  });
});

describe("extra rows file", () => {
  it("merges ids and survives being read back", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-extra-"));
    const paths = exportPaths(outDir);
    expect(await readExtraRowIds(paths)).toEqual([]);
    await writeExtraRowIds(paths, [id(2), id(1)]);
    await writeExtraRowIds(paths, [id(1), id(3)]);
    expect(await readExtraRowIds(paths)).toEqual([id(1), id(2), id(3)]);
  });
});
