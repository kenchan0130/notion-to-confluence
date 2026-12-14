import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { convertPage } from "../src/convert/blocks.js";
import { createContext } from "../src/convert/context.js";
import { ExportStore } from "../src/export-store.js";
import { applyLinkCheck, checkLinkTargets, linkTargetsPath, saveLinkTargets } from "../src/notion/link-targets.js";
import type { NotionRecord, RecordPointer, RecordSource } from "../src/sharing/records.js";
import { block, p, pageMention, rt } from "./fixtures.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TRASHED = id(1);
const LIVE = id(2);
const HIDDEN = id(3);
const DB = id(4);
const url = (x: string) => `https://app.notion.com/p/${x.replaceAll("-", "")}`;

describe("links to pages deleted in Notion", () => {
  const ctx = () => createContext({ pageId: id(9), deletedTarget: (x) => (x === TRASHED ? { title: "Old page" } : undefined) });

  it("keeps the text without the link and marks it", () => {
    const c = ctx();
    const d = convertPage([p(rt("old page", {}, url(TRASHED)), rt(" and "), rt("other", {}, url(LIVE)))], c);
    const inline = d.content[0]!.content!;
    expect(inline[0]).toEqual({ type: "text", text: "old page" });
    expect(inline[1]).toEqual({ type: "text", text: " (deleted in Notion)" });
    expect(inline.at(-1)).toMatchObject({ text: "other", marks: [{ type: "link", attrs: { href: url(LIVE) } }] });
    expect(c.warnings.map((w) => `${w.kind}:${w.targetId}`)).toEqual([`deleted-link:${TRASHED}`, `unresolved-link:${LIVE}`]);
  });

  it("marks a link split into runs once, after its last run, and not an empty one", () => {
    const c = ctx();
    const d = convertPage([p(rt("old ", {}, url(TRASHED)), rt("page", { bold: true }, url(TRASHED)), rt(" then "), rt("", {}, url(TRASHED)))], c);
    expect(d.content[0]!.content!.map((n) => n.text)).toEqual(["old ", "page", " (deleted in Notion)", " then "]);
  });

  it("marks mentions and link_to_page blocks too", () => {
    const c = ctx();
    const d = convertPage([p(pageMention(TRASHED, "Untitled")), block("link_to_page", { type: "page_id", page_id: TRASHED })], c);
    expect(JSON.stringify(d)).not.toContain(TRASHED.replaceAll("-", ""));
    expect(d.content[0]!.content!.map((n) => n.text)).toEqual(["Untitled", " (deleted in Notion)"]);
    expect(JSON.stringify(d.content[1])).toContain("📄 Old page (deleted in Notion)");
    expect(c.warnings.every((w) => w.kind === "deleted-link")).toBe(true);
  });
});

class FakeSource implements RecordSource {
  constructor(private readonly records: Record<string, Record<string, Record<string, unknown>>>) {}
  async fetch(pointers: RecordPointer[]): Promise<NotionRecord[]> {
    return pointers.map((x) => ({ ...x, value: this.records[x.table]?.[x.id] ?? {} }));
  }
}

describe("check-links", () => {
  it("records what is in the trash and leaves unreadable targets alone", async () => {
    const source = new FakeSource({
      block: {
        [TRASHED]: { id: TRASHED, alive: false, properties: { title: [["Old"]] } },
        [LIVE]: { id: LIVE, alive: true, parent_table: "block", parent_id: id(10) },
        [id(10)]: { id: id(10), alive: true, parent_table: "team", parent_id: id(11) },
        // 5 sits under 6, which is in the trash; 7 sits under a page this login cannot read.
        [id(5)]: { id: id(5), alive: true, parent_table: "block", parent_id: id(6), properties: { title: [["Child"]] } },
        [id(6)]: { id: id(6), alive: false },
        [id(7)]: { id: id(7), alive: true, parent_table: "block", parent_id: id(8) },
        // What Notion answers for a page this login may not open.
        [HIDDEN]: { role: "none" },
        [id(8)]: { role: "none" },
      },
      collection: { [DB]: { id: DB, alive: false, name: [["Old DB"]] } },
    });
    const check = await checkLinkTargets(source, [TRASHED, LIVE, HIDDEN, DB, id(5), id(7), TRASHED.replaceAll("-", "")]);
    expect(check).toEqual({
      trashed: [{ id: TRASHED, title: "Old" }, { id: DB, title: "Old DB" }, { id: id(5), title: "Child" }],
      live: [LIVE],
      unreadable: [HIDDEN, id(7)],
    });
    // A target restored since the last check is no longer marked.
    const before = { trashed: { [LIVE]: { checkedAt: "earlier" }, [HIDDEN]: { checkedAt: "earlier" } } };
    expect(Object.keys(applyLinkCheck(before, check, "now").trashed).sort()).toEqual([TRASHED, HIDDEN, DB, id(5)].sort());
  });

  it("asks the integration about targets the login cannot read", async () => {
    const source = new FakeSource({ block: { [HIDDEN]: { role: "none" } } });
    const seen: Record<string, "readable" | "trashed" | "none"> = { [HIDDEN]: "trashed", [id(5)]: "readable", [id(7)]: "none" };
    const check = await checkLinkTargets(source, [HIDDEN, id(5), id(7)], async (x) => seen[x]!);
    expect(check).toEqual({ trashed: [{ id: HIDDEN }], live: [id(5)], unreadable: [id(7)] });
  });

  it("is read with the export, and a target in the export is never taken as deleted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-links-"));
    try {
      await mkdir(join(dir, "notion"), { recursive: true });
      await saveLinkTargets(dir, { trashed: { [TRASHED]: { checkedAt: "now" }, [LIVE]: { checkedAt: "now" } } });
      await mkdir(join(dir, "notion", "pages"), { recursive: true });
      await writeFile(
        join(dir, "notion", "pages", `${LIVE}.json`),
        JSON.stringify({ kind: "page", id: LIVE, url: "", title: "Live", parent: { type: "workspace" }, createdTime: "", createdBy: "u", lastEditedTime: "", lastEditedBy: "u", properties: {}, blocks: [], comments: [] }),
      );
      const store = await ExportStore.load(dir);
      expect(store.trashedTarget(TRASHED.replaceAll("-", ""))).toEqual({});
      expect(store.trashedTarget(LIVE)).toBeUndefined();
      await writeFile(linkTargetsPath(dir), "{ broken");
      await expect(ExportStore.load(dir)).rejects.toThrow(/link-targets\.json is not valid JSON/);
      expect(linkTargetsPath(dir)).toBe(join(dir, "notion", "link-targets.json"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
