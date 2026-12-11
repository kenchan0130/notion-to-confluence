import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { createContext } from "../src/convert/context.js";
import type { AdfNode } from "../src/convert/adf.js";
import { propertiesTable } from "../src/convert/properties.js";
import { ExportStore } from "../src/export-store.js";
import { Importer, bodyHash, linksKey } from "../src/importer.js";
import { MigrationState } from "../src/state.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExportedPage } from "../src/notion/model.js";
import { rt } from "./fixtures.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ROW = id(1);
const LINKED = id(2);
const GONE = id(3);
const DS = id(9);

const row = (parent: ExportedPage["parent"]): ExportedPage =>
  ({
    kind: "page",
    id: ROW,
    url: "https://www.example.com/row",
    title: "Row",
    parent,
    createdTime: "2025-01-01T00:00:00.000Z",
    createdBy: "u1",
    lastEditedTime: "2025-01-01T00:00:00.000Z",
    lastEditedBy: "u1",
    properties: {
      Name: { type: "title", title: [rt("Row")] },
      Status: { type: "status", status: { name: "Done" } },
      Empty: { type: "rich_text", rich_text: [] },
      Notes: { type: "rich_text", rich_text: [rt("see "), rt("this", {}, "https://example.com/a")] },
      Assignee: { type: "people", people: [{ id: "u1", name: "Alice" }, { id: "u2", name: "Bob" }] },
      Link: { type: "url", url: "https://example.com/x" },
      Related: { type: "relation", relation: [{ id: LINKED }, { id: GONE }] },
    },
    blocks: [],
    comments: [],
  }) as unknown as ExportedPage;

const cellText = (n: AdfNode): string =>
  (n.content ?? []).map((c) => (c.type === "text" ? c.text : c.type === "mention" ? `[${c.attrs?.text}]` : c.type === "inlineCard" ? `<${c.attrs?.url}>` : cellText(c))).join("");

describe("properties of a row page whose database is not migrated", () => {
  const ctx = () =>
    createContext({
      pageId: ROW,
      resolveUser: (uid, name) => (uid === "u1" ? { accountId: "acc-1", name: name! } : { name: name! }),
      resolvePage: (pid) => (pid === LINKED ? { url: "https://example.atlassian.net/wiki/x/1" } : undefined),
    });

  it("lists every property with a value, in order, as a name/value table", () => {
    const t = propertiesTable(row({ type: "data_source_id", id: DS }), ctx())!;
    expect(t.type).toBe("table");
    const rows = t.content!.map((r) => r.content!.map(cellText));
    expect(rows).toEqual([
      ["Status", "Done"],
      ["Notes", "see this"],
      ["Assignee", "[@Alice], Bob"],
      ["Link", "https://example.com/x"],
      ["Related", "<https://example.atlassian.net/wiki/x/1>, 1 related page(s) not in Confluence"],
    ]);
    expect(t.content![0]!.content![0]!.type).toBe("tableHeader");
  });

  it("is added only for a row page whose database is not part of the migration", () => {
    const store = new ExportStore();
    const imp = new Importer({ config: ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }), store, log: () => {} } as never);
    const of = (p: ExportedPage) => (imp as unknown as { rowProperties(p: ExportedPage, c: unknown): AdfNode[] }).rowProperties(p, ctx());
    expect(of(row({ type: "data_source_id", id: DS }))).toHaveLength(1);
    expect(of(row({ type: "page_id", id: id(4) }))).toHaveLength(0);
    const inDb = row({ type: "data_source_id", id: DS });
    store.addDatabase({
      kind: "database",
      id: id(5),
      url: "https://www.example.com/db",
      title: "Db",
      parent: { type: "workspace" },
      isInline: false,
      createdTime: "2025-01-01T00:00:00.000Z",
      lastEditedTime: "2025-01-01T00:00:00.000Z",
      dataSources: [{ id: DS, name: "Db", databaseId: id(5), rowIds: [ROW], properties: {} }],
    } as never);
    store.addPage(inDb);
    expect(of(inDb)).toHaveLength(0);
  });

  it("writes once more a row page written before it had the table", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-rowprops-"));
    try {
      const page = { ...row({ type: "data_source_id", id: DS }), properties: { Status: { type: "status", status: { name: "Done" } } } } as unknown as ExportedPage;
      const store = new ExportStore();
      store.addPage(page);
      const state = await MigrationState.load(join(dir, "state.json"));
      const written = { bodyWritten: true, commentsWritten: [], notionLastEditedTime: page.lastEditedTime, notionTitle: page.title, bodyHash: bodyHash(page), linksResolved: linksKey(new Map()) };
      state.set(ROW, { kind: "database-row", confluenceId: "10", ...written });
      const logs: string[] = [];
      const imp = new Importer({ config: ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }), store, state, spaces: { spaceIdFor: () => "1" }, users: { resolve: (_: string, n?: string) => ({ name: n ?? "?" }) }, log: (m: string) => logs.push(m) } as never);
      const toWrite = async () => {
        logs.length = 0;
        await imp.pass2({ dryRun: true });
        return Number(/(\d+) to write/.exec(logs.join("\n"))?.[1]);
      };
      expect(await toWrite()).toBe(1);
      state.update(ROW, { rowProperties: true });
      expect(await toWrite()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
