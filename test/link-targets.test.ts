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
  const ctx = () => createContext({ pageId: id(9), deletedTarget: (x) => x === TRASHED });

  it("keeps the text without the link and marks it", () => {
    const c = ctx();
    const d = convertPage([p(rt("old page", {}, url(TRASHED)), rt(" and "), rt("other", {}, url(LIVE)))], c);
    const inline = d.content[0]!.content!;
    expect(inline[0]).toEqual({ type: "text", text: "old page" });
    expect(inline[1]).toEqual({ type: "text", text: " (deleted in Notion)" });
    expect(inline.at(-1)).toMatchObject({ text: "other", marks: [{ type: "link", attrs: { href: url(LIVE) } }] });
    expect(c.warnings.map((w) => `${w.kind}:${w.targetId}`)).toEqual([`deleted-link:${TRASHED}`, `unresolved-link:${LIVE}`]);
  });

  it("marks mentions and link_to_page blocks too", () => {
    const c = ctx();
    const d = convertPage([p(pageMention(TRASHED, "Untitled")), block("link_to_page", { type: "page_id", page_id: TRASHED })], c);
    expect(JSON.stringify(d)).not.toContain(TRASHED.replaceAll("-", ""));
    expect(d.content[0]!.content!.map((n) => n.text)).toEqual(["Untitled", " (deleted in Notion)"]);
    expect(JSON.stringify(d.content[1])).toContain("(deleted in Notion)");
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
      block: { [TRASHED]: { id: TRASHED, alive: false, properties: { title: [["Old"]] } }, [LIVE]: { id: LIVE, alive: true } },
      collection: { [DB]: { id: DB, alive: false, name: [["Old DB"]] } },
    });
    const check = await checkLinkTargets(source, [TRASHED, LIVE, HIDDEN, DB, TRASHED.replaceAll("-", "")]);
    expect(check).toEqual({ trashed: [{ id: TRASHED, title: "Old" }, { id: DB, title: "Old DB" }], live: [LIVE], unreadable: [HIDDEN] });
    // A target restored since the last check is no longer marked.
    const before = { trashed: { [LIVE]: { checkedAt: "earlier" }, [HIDDEN]: { checkedAt: "earlier" } } };
    expect(Object.keys(applyLinkCheck(before, check, "now").trashed).sort()).toEqual([TRASHED, HIDDEN, DB].sort());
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
      expect(store.isTrashedTarget(TRASHED.replaceAll("-", ""))).toBe(true);
      expect(store.isTrashedTarget(LIVE)).toBe(false);
      expect(linkTargetsPath(dir)).toBe(join(dir, "notion", "link-targets.json"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
