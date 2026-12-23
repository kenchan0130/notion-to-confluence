import { describe, expect, it } from "vitest";
import { toCsv } from "../src/db/csv.js";
import { pasteCell, pasteTable } from "../src/db/paste.js";
import { planFields, csvFields, pasteFields, relationFields } from "../src/db/schema.js";
import { cellValue, csvText, toDateOnly, toLink, type ValueResolvers } from "../src/db/values.js";
import { actualKey, compareEntries, expectedKey, indexByNotionId } from "../src/db/compare.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { convertPage } from "../src/convert/blocks.js";
import { createContext } from "../src/convert/context.js";
import { csvLayout } from "../src/db/migrator.js";

const DB_ID = "dddddddd-0000-0000-0000-000000000001";
const OTHER_DB = "dddddddd-0000-0000-0000-000000000002";

const db: ExportedDatabase = {
  kind: "database",
  id: DB_ID,
  url: "https://notion.so/x",
  title: "Tasks",
  parent: { type: "page_id", id: "p" },
  isInline: true,
  createdTime: "2026-01-01T00:00:00.000Z",
  lastEditedTime: "2026-01-02T00:00:00.000Z",
  dataSources: [
    {
      id: "ds1",
      name: "Tasks",
      rowIds: ["r1"],
      properties: {
        Owner: { type: "people" },
        Name: { type: "title" },
        Status: { type: "status" },
        Tags: { type: "multi_select" },
        Due: { type: "date" },
        Points: { type: "number" },
        Done: { type: "checkbox" },
        Link: { type: "url" },
        Blocks: { type: "relation", relation: { database_id: OTHER_DB } },
        Score: { type: "formula" },
        Btn: { type: "button" },
        "Notion ID": { type: "rich_text" },
      },
    },
  ],
};

const rt = (s: string) => [{ type: "text", plain_text: s, href: null, annotations: {} }];

const row: ExportedPage = {
  kind: "page",
  id: "r1",
  url: "",
  title: "Write docs",
  parent: { type: "data_source_id", id: "ds1" },
  createdTime: "2026-03-04T23:30:00.000Z",
  createdBy: "u1",
  lastEditedTime: "2026-03-05T01:00:00.000Z",
  lastEditedBy: "u1",
  blocks: [],
  comments: [],
  properties: {
    Name: { type: "title", title: rt("Write docs, \"v2\" 🚀\nnow") },
    Owner: { type: "people", people: [{ id: "u1" }, { id: "u2" }] },
    Status: { type: "status", status: { name: "Doing" } },
    Tags: { type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] },
    Due: { type: "date", date: { start: "2026-12-01T10:00:00.000+09:00", end: "2026-12-03" } },
    Points: { type: "number", number: 3 },
    Done: { type: "checkbox", checkbox: true },
    Link: { type: "url", url: "https://example.com" },
    Blocks: { type: "relation", relation: [{ id: "t1" }, { id: "t2" }] },
    Score: { type: "formula", formula: { type: "number", number: 42 } },
    "Notion ID": { type: "rich_text", rich_text: rt("dup") },
  },
};

const resolvers: ValueResolvers = {
  user: (id) => (id === "u1" ? { accountId: "acc-1", name: "One" } : { name: "Two" }),
  bodyPage: (id) => (id === "r1" ? { id: "555", title: "Write docs" } : undefined),
  entry: (id) => (id === "t1" ? { entryId: "e-t1", title: "T1" } : undefined),
  dataSourceName: () => "Tasks",
};

describe("field planning", () => {
  const { fields, warnings } = planFields(db, [], undefined, (id) => id === OTHER_DB);

  it("orders title first, then csv, paste, relation columns", () => {
    expect(fields[0]!.name).toBe("Name");
    const vias = fields.map((f) => f.via);
    expect(vias).toEqual([...vias].sort((a, b) => ["csv", "paste", "relation"].indexOf(a) - ["csv", "paste", "relation"].indexOf(b)));
    expect(relationFields(fields).map((f) => f.name)).toEqual(["Blocks"]);
    expect(pasteFields(fields).map((f) => f.kind)).toEqual(["user", "select", "select", "pageLink", "user"]);
  });

  it("maps types and adds extra columns with unique names", () => {
    const by = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(by.Status!.kind).toBe("select");
    expect(by.Tags).toMatchObject({ kind: "select", multiple: true });
    expect(by.Due!.kind).toBe("date");
    expect(by.Owner!.kind).toBe("user");
    expect(by.Score!.kind).toBe("text");
    expect(by.Btn).toBeUndefined();
    // Notion already has a "Notion ID" property → ours gets a suffix
    expect(fields.filter((f) => f.source.from === "notionId")[0]!.name).toBe("Notion ID (2)");
    expect(warnings.map((w) => w.property)).toEqual(expect.arrayContaining(["Btn", "Score"]));
  });

  it("degrades relations to unmigrated databases to text", () => {
    const { fields: f2 } = planFields(db, [], undefined, () => false);
    expect(f2.find((f) => f.name === "Blocks")).toMatchObject({ kind: "text", via: "csv" });
  });
});

describe("cell values", () => {
  const { fields } = planFields(db, [], undefined, () => true);
  const by = (n: string) => fields.find((f) => f.name === n)!;

  it("extracts typed values with notes for lossy cases", () => {
    const notes: { message: string }[] = [];
    expect(cellValue(row, by("Due"), resolvers, notes as never)).toEqual({ kind: "date", value: "2026-12-01" });
    expect(notes.map((n) => n.message).join()).toMatch(/end date/);
    expect(cellValue(row, by("Tags"), resolvers)).toEqual({ kind: "select", value: ["a", "b"] });
    expect(cellValue(row, by("Score"), resolvers)).toEqual({ kind: "text", value: "42" });
    expect(cellValue(row, by("Owner"), resolvers)).toEqual({ kind: "user", accountIds: ["acc-1"], unresolved: ["Two"] });
    expect(cellValue(row, by("Blocks"), resolvers)).toEqual({ kind: "entryLink", entries: [{ entryId: "e-t1", title: "T1" }], unresolved: ["t2"] });
    expect(cellValue(row, by("Page"), resolvers)).toEqual({ kind: "pageLink", pages: [{ id: "555", title: "Write docs" }] });
    expect(cellValue(row, by("Created"), resolvers)).toEqual({ kind: "date", value: "2026-03-04" });
  });

  it("reads URL property values as links", () => {
    expect(toLink("https://example.com/a")).toBe("https://example.com/a");
    expect(toLink("  example.com/a/b ")).toBe("https://example.com/a/b");
    expect(toLink("mailto:someone@example.com")).toBe("mailto:someone@example.com");
    expect(toLink("example.com:8080/a")).toBe("https://example.com:8080/a");
    expect(toLink("http://intranet/wiki")).toBe("http://intranet/wiki");
    for (const empty of ["", " ", "-", "—"]) expect(toLink(empty)).toBe("");
    for (const text of ["not needed", "対応中", "see https://example.com/a", "javascript:alert(1)", "localhost/a", "notes.txt", "v1.2", "example.com", "https://example.com see notes", "mailto:ask the team"]) expect(toLink(text)).toBeUndefined();
  });

  it("makes a URL property with text that is no link a text column, keeping the values", () => {
    const linkDb = {
      ...db,
      dataSources: [{ ...db.dataSources[0]!, properties: { Name: { type: "title" }, Link: { type: "url" }, Doc: { type: "url" } } }],
    } as never;
    const rowWith = (link: string, doc: string) => ({ ...row, properties: { Link: { type: "url", url: link }, Doc: { type: "url", url: doc } } }) as never;
    const rows = [rowWith("https://example.com/a", "example.com/d"), rowWith("not needed", "-")];
    const { fields, warnings } = planFields(linkDb, rows, undefined, () => true);
    const f = (n: string) => fields.find((x) => x.name === n)!;
    expect(f("Link").kind).toBe("text");
    expect(f("Doc").kind).toBe("hyperlink");
    expect(warnings.map((w) => w.property)).toContain("Link");
    expect(cellValue(rows[1]!, f("Link"), resolvers)).toEqual({ kind: "text", value: "not needed" });
    expect(cellValue(rows[0]!, f("Doc"), resolvers)).toEqual({ kind: "hyperlink", value: "https://example.com/d" });
    const notes: { message: string }[] = [];
    expect(cellValue(rows[1]!, f("Doc"), resolvers, notes as never)).toEqual({ kind: "hyperlink", value: null });
    expect(notes[0]!.message).toMatch(/no link/);
  });

  it("renders CSV text", () => {
    expect(csvText({ kind: "checkbox", value: false })).toBe("false");
    expect(csvText({ kind: "select", value: ["a", "b"] })).toBe("a, b");
    expect(csvText({ kind: "number", value: null })).toBe("");
    expect(() => csvText({ kind: "user", accountIds: [], unresolved: [] })).toThrow();
    expect(toDateOnly("2026-12-01T10:00:00Z")).toBe("2026-12-01");
  });
});

describe("csv", () => {
  it("quotes commas, quotes, newlines and surrounding spaces; keeps emoji", () => {
    expect(toCsv(["A", "B"], [['a,"b"', "line1\nline2"]])).toBe('A,B\r\n"a,""b""","line1\nline2"\r\n');
    expect(toCsv(["A", "B"], [[" x", "🚀"]])).toBe('A,B\r\n" x",🚀\r\n');
    expect(toCsv(["A", "B"], [["1", "x,y"]])).toBe('A,B\r\n1,"x,y"\r\n');
  });
});

describe("paste html", () => {
  const u = { baseUrl: "https://confluence.example.com", spaceKeyOf: () => "KEY" };
  it("uses the grid's own clipboard formats", () => {
    // Serialize one cell the way pasteTable does, then strip the table wrapper.
    const html = (cell: ReturnType<typeof pasteCell>) =>
      pasteTable([[cell]]).replace(/^<table><tbody><tr><td>|<\/td><\/tr><\/tbody><\/table>$/g, "");
    expect(html(pasteCell({ kind: "user", accountIds: ["a1", "a2"], unresolved: [] }, u))).toBe(
      '<span data-is-empty="false" class="nct-databases-value nct-databases-value-user"><ac:link><ri:user ri:account-id="a1"/></ac:link><ac:link><ri:user ri:account-id="a2"/></ac:link></span>',
    );
    expect(html(pasteCell({ kind: "pageLink", pages: [{ id: "9", title: "<T&>" }] }, u))).toBe(
      '<a href="https://confluence.example.com/wiki/spaces/KEY/pages/9">&lt;T&amp;></a>',
    );
    expect(html(pasteCell({ kind: "entryLink", entries: [{ entryId: "e1", title: "R" }], unresolved: [] }, u, { entryDatabaseId: "77" }))).toBe(
      '<span data-is-empty="false" class="nct-databases-value nct-databases-value-databaseEntry"><a href="https://confluence.example.com/wiki/spaces/KEY/database/77?entryId=e1">R</a></span>',
    );
    expect(html(pasteCell({ kind: "select", value: ["To <Do>", "a, b"] }, u))).toBe(
      '<span data-is-empty="false" class="nct-databases-value nct-databases-value-select"><span class="nct-databases-orderly-select-option-tag">To &lt;Do></span> <span class="nct-databases-orderly-select-option-tag">a, b</span></span>',
    );
    expect(html(pasteCell({ kind: "select", value: [] }, u))).toBe("");
    // CSV columns are pasted as plain text when repairing existing rows.
    expect(html(pasteCell({ kind: "text", value: "a <b> & c" }, u))).toBe("a &lt;b> &amp; c");
    expect(html(pasteCell({ kind: "text", value: "" }, u))).toBe("");
    expect(html(pasteCell({ kind: "text", value: "a <b>\nc\r\n\nd" }, u))).toBe("a &lt;b><br/>c<br/><br/>d");
    expect(html(pasteCell({ kind: "text", value: "a\rb" }, u))).toBe("a<br/>b");
    expect(html(pasteCell({ kind: "text", value: "\na\n" }, u))).toBe("<br/>a<br/>");
    expect(html(pasteCell({ kind: "text", value: "\n" }, u))).toBe("<br/>");
    expect(html(pasteCell({ kind: "date", value: "2026-02-13" }, u))).toBe("2026-02-13");
    expect(html(pasteCell({ kind: "date", value: null }, u))).toBe("");
    expect(html(pasteCell({ kind: "number", value: 1.5 }, u))).toBe("1.5");
    expect(html(pasteCell({ kind: "checkbox", value: true }, u))).toBe('<span data-is-empty="false" class="nct-databases-value nct-databases-value-checkbox">☑</span>');
    expect(html(pasteCell({ kind: "checkbox", value: false }, u))).toBe('<span data-is-empty="false" class="nct-databases-value nct-databases-value-checkbox">☐</span>');
    expect(html(pasteCell({ kind: "hyperlink", value: "https://example.com/a?b=1&c=2" }, u))).toBe("https://example.com/a?b=1&amp;c=2");
    const t = (s: string) => (s ? [{ type: "text" as const, value: s }] : []);
    expect(pasteTable([[t("a"), t("b")], [t("c"), t("")]])).toBe("<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td></td></tr></tbody></table>");
  });
});

describe("verification", () => {
  it("normalizes API shapes observed on a live site", () => {
    expect(actualKey({ type: "number", value: "1" }, "number")).toBe(expectedKey({ kind: "number", value: 1 }));
    expect(actualKey({ type: "hyperlink", value: [{ url: "https://example.com" }] }, "hyperlink")).toBe("https://example.com");
    expect(actualKey({ type: "select", value: [{ id: "x", label: "b" }, { id: "y", label: "a" }] }, "select")).toBe(
      expectedKey({ kind: "select", value: ["a", "b"] }),
    );
    expect(actualKey({ type: "date", value: null }, "date")).toBe("");
    // Line breaks pasted as <br> come back as \n, whatever the export used.
    expect(actualKey({ type: "text", plain: "a\nb" }, "text")).toBe(expectedKey({ kind: "text", value: "a\rb" }));
    expect(actualKey(undefined, "checkbox")).toBe("false");
  });

  it("reports mismatches, missing rows and missing fields", () => {
    const { fields } = planFields(db, [], undefined, () => true);
    const by = (n: string) => fields.find((x) => x.name === n)!;
    const f = [by("Name"), by("Status")];
    const expected = new Map([
      ["r1", new Map([["Name", { kind: "text" as const, value: "A" }], ["Status", { kind: "select" as const, value: ["Doing"] }]])],
      ["r2", new Map([["Name", { kind: "text" as const, value: "B" }]])],
    ]);
    const res = compareEntries({
      fields: [...f, { name: "Ghost", kind: "text", via: "csv", source: { from: "notionId" } }],
      apiFields: [{ id: "f1", name: "Name", type: "text" }, { id: "f2", name: "Status", type: "select" }],
      entries: [{ id: "e1", values: { f1: { type: "text", plain: "A" }, f2: { type: "select", value: [{ id: "o", label: "Todo" }] } } }],
      expected,
      entryIdOf: (id) => (id === "r1" ? "e1" : undefined),
    });
    expect(res.mismatches).toEqual([{ notionRowId: "r1", entryId: "e1", field: "Status", expected: "Doing", actual: "Todo" }]);
    expect(res.missingRows).toEqual(["r2"]);
    expect(res.missingFields).toEqual(["Ghost"]);
    expect(res.extraEntries).toEqual([]);
    expect(res.duplicates).toEqual([]);
  });

  it("reports entries not in the export and rows imported twice", () => {
    const { fields } = planFields(db, [], undefined, () => true);
    const name = fields.find((x) => x.name === "Name")!;
    const nid = fields.find((x) => x.source.from === "notionId")!;
    const res = compareEntries({
      fields: [name, nid],
      apiFields: [{ id: "f1", name: "Name", type: "text" }, { id: "f9", name: nid.name, type: "text" }],
      entries: [
        { id: "e1", values: { f1: { type: "text", plain: "A" }, f9: { type: "text", plain: "r1" } } },
        { id: "e2", values: { f1: { type: "text", plain: "A" }, f9: { type: "text", plain: "r1" } } },
        { id: "e3", values: { f1: { type: "text", plain: "Gone" }, f9: { type: "text", plain: "r9" } } },
      ],
      expected: new Map([["r1", new Map([["Name", { kind: "text" as const, value: "A" }]])]]),
      entryIdOf: (id) => (id === "r1" ? "e1" : undefined),
    });
    expect(res.mismatches).toEqual([]);
    expect(res.extraEntries).toEqual(["e2", "e3"]);
    expect(res.duplicates).toEqual([{ notionRowId: "r1", entryIds: ["e1", "e2"] }]);
    expect(indexByNotionId([{ id: "e1", values: { f9: { type: "text", plain: " r1 " } } }], "f9").get("r1")).toBe("e1");
  });
});

describe("database placement in page bodies", () => {
  const ctx = (isInline: boolean) =>
    createContext({
      pageId: "p",
      resolveDatabase: (id) => (id === DB_ID ? { url: "https://confluence.example.com/wiki/spaces/K/database/1", isInline } : undefined),
    });
  const childDb = { id: DB_ID, type: "child_database", child_database: { title: "Tasks" } };

  it("embeds an inline database at its position", () => {
    const d = convertPage([childDb], ctx(true));
    expect(d.content[0]).toMatchObject({
      type: "extension",
      attrs: {
        extensionKey: "native-embed:database",
        extensionType: "com.atlassian.confluence.macro.core",
        parameters: { macroParams: { url: { value: "https://confluence.example.com/wiki/spaces/K/database/1" } } },
      },
    });
  });

  it("links a full-page child database, embeds a linked database view", () => {
    expect(convertPage([childDb], ctx(false)).content[0]!.type).toBe("paragraph");
    const linked = { id: "b2", type: "link_to_page", link_to_page: { type: "database_id", database_id: DB_ID } };
    expect(convertPage([linked], ctx(false)).content[0]!.attrs?.extensionKey).toBe("native-embed:database");
  });
});


describe("isBlankEntry", async () => {
  const { isBlankEntry } = await import("../src/db/compare.js");
  it("treats the default rows of a new database as blank", () => {
    expect(isBlankEntry({ id: "e1", values: {} })).toBe(true);
    expect(isBlankEntry({ id: "e2", values: { f1: { type: "text", plain: null, rich: null }, f2: { type: "select", value: [] }, f3: { type: "user", value: null } } })).toBe(true);
  });
  it("keeps entries that hold any value", () => {
    expect(isBlankEntry({ id: "e3", values: { f1: { type: "text", plain: "row", rich: null } } })).toBe(false);
    expect(isBlankEntry({ id: "e4", values: { f1: { type: "number", value: 0 } } })).toBe(false);
  });
});

describe("isPlaceholderEntry", async () => {
  const { isPlaceholderEntry } = await import("../src/db/compare.js");
  const P = "n2c-placeholder";
  it("matches an entry holding only the placeholder text", () => {
    expect(isPlaceholderEntry({ id: "e1", values: { f1: { type: "text", plain: P, rich: null }, f2: { type: "select", value: [] } } }, P)).toBe(true);
  });
  it("does not match imported or edited entries", () => {
    expect(isPlaceholderEntry({ id: "e2", values: { f1: { type: "text", plain: P, rich: null }, f2: { type: "text", plain: "0123456789abcdef", rich: null } } }, P)).toBe(false);
    expect(isPlaceholderEntry({ id: "e3", values: { f1: { type: "text", plain: "Row", rich: null } } }, P)).toBe(false);
  });
});

describe("isBlankEntry with rich text", async () => {
  const { isBlankEntry } = await import("../src/db/compare.js");
  it("treats an empty text value with an empty ADF doc as blank", () => {
    const rich = { version: 1, type: "doc", content: [{ type: "paragraph", content: [] }] };
    expect(isBlankEntry({ id: "e1", values: { f1: { type: "text", plain: "", rich }, f2: { type: "number", value: null } } })).toBe(true);
  });
});

describe("csvLayout", () => {
  it("follows the grid order, with blanks under columns not filled by CSV", () => {
    const { fields } = planFields(db, [], undefined, (id) => id === OTHER_DB);
    const cols = csvFields(fields);
    const headers = [...fields.map((f) => f.name).reverse(), "Added later"];
    const layout = csvLayout(headers, cols);
    expect(layout.map((l) => l.header)).toEqual(headers);
    expect(layout.filter((l) => l.field).map((l) => l.field!.name).sort()).toEqual(cols.map((c) => c.name).sort());
    expect(layout.at(-1)!.field).toBeUndefined();
  });

  it("refuses when a CSV column is missing from the grid", () => {
    const { fields } = planFields(db, [], undefined, (id) => id === OTHER_DB);
    expect(() => csvLayout([], csvFields(fields))).toThrow(/columns missing/);
  });
});
