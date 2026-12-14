import { describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";
import { planTitles } from "../src/titles.js";

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const page = (n: number, title: string, parent: ExportedPage["parent"]): ExportedPage => ({
  kind: "page",
  id: id(n),
  url: `https://www.example.com/${n}`,
  title,
  parent,
  createdTime: "2026-01-01T00:00:00.000Z",
  createdBy: "u",
  lastEditedTime: "2026-01-01T00:00:00.000Z",
  lastEditedBy: "u",
  properties: {},
  blocks: [],
  comments: [],
});
const db = (n: number, title: string, parentPage: number): ExportedDatabase => ({
  kind: "database",
  id: id(n),
  url: `https://www.example.com/${n}`,
  title,
  parent: { type: "page_id", id: id(parentPage) },
  isInline: true,
  createdTime: "2026-01-01T00:00:00.000Z",
  lastEditedTime: "2026-01-01T00:00:00.000Z",
  dataSources: [{ id: id(n + 100), name: title, properties: {} } as never],
});

describe("planTitles", () => {
  it("keeps unique titles and disambiguates repeats by parent, then by id", () => {
    const s = new ExportStore();
    s.addPage(page(1, "Team", { type: "workspace" }));
    s.addPage(page(2, "Notes", { type: "page_id", id: id(1) }));
    s.addDatabase(db(10, "New database", 1));
    s.addDatabase(db(11, "New database", 1));
    s.addDatabase(db(12, "New database", 2));
    s.addPage(page(20, "", { type: "data_source_id", id: id(110) }));
    s.addPage(page(21, "", { type: "data_source_id", id: id(110) }));
    const t = planTitles(s);
    expect(t.get(id(1))).toBe("Team");
    expect(t.get(id(2))).toBe("Notes");
    const dbs = [10, 11, 12].map((n) => t.get(id(n)));
    expect(new Set(dbs).size).toBe(3);
    expect(dbs).toContain("New database");
    expect(dbs).toContain("New database (Notes)");
    const rows = [20, 21].map((n) => t.get(id(n))!);
    expect(rows[0]).toBe("Untitled");
    expect(rows[1]).toMatch(/^Untitled \(/);
  });

  it("never renames into a title another object already has", () => {
    const s = new ExportStore();
    s.addPage(page(1, "A", { type: "workspace" }));
    s.addPage(page(2, "B", { type: "page_id", id: id(1) }));
    s.addPage(page(3, "B", { type: "page_id", id: id(1) }));
    s.addPage(page(4, "B (A)", { type: "workspace" }));
    const t = planTitles(s);
    const all = [...t.values()].map((x) => x.toLowerCase());
    expect(new Set(all).size).toBe(all.length);
    expect(t.get(id(4))).toBe("B (A)");
  });
});

describe("database titles", () => {
  it("keep within 60 characters, repeats and parent titles included", () => {
    const s = new ExportStore();
    s.addPage(page(1, "親".repeat(80), { type: "workspace" }));
    s.addDatabase(db(10, "New database (" + "長".repeat(70) + ")", 1));
    s.addDatabase(db(11, "New database (" + "長".repeat(70) + ")", 1));
    s.addDatabase(db(12, "New database (" + "長".repeat(70) + ")", 1));
    const t = planTitles(s);
    const dbs = [10, 11, 12].map((n) => t.get(id(n))!);
    expect(dbs.every((x) => [...x].length <= 60)).toBe(true);
    expect(new Set(dbs.map((x) => x.toLowerCase())).size).toBe(3);
    // Pages keep the 255-character limit.
    expect([...t.get(id(1))!].length).toBe(80);
  });

  it("count emoji as two, so a cut title fits however Confluence counts", async () => {
    const { fitTitle, objectBaseTitle } = await import("../src/titles.js");
    const t = fitTitle("😀".repeat(50), " (89abcdef)", 60);
    expect(t.length).toBeLessThanOrEqual(60);
    expect(t.endsWith(" (89abcdef)")).toBe(true);
    // A long, unique database title is cut, not taken for a repeat.
    const s = new ExportStore();
    s.addPage(page(1, "P", { type: "workspace" }));
    s.addDatabase(db(10, "d".repeat(80), 1));
    expect(planTitles(s).get(id(10))).toBe(objectBaseTitle({ title: "d".repeat(80), kind: "database" }));
  });

  it("are tried within 60 characters when the title is taken", async () => {
    const { titleCandidates } = await import("../src/importer.js");
    const long = "x".repeat(100);
    expect(titleCandidates(long, id(1), 60).every((c) => [...c].length <= 60)).toBe(true);
    expect(titleCandidates(long, id(1))[0]).toBe(long);
  });
});

describe("fitTitle", () => {
  it("keeps titles within 255 characters, suffix included", async () => {
    const { fitTitle } = await import("../src/titles.js");
    const long = "あ".repeat(300);
    expect([...fitTitle(long)].length).toBe(255);
    const t = fitTitle(long, " (89abcdef)");
    expect([...t].length).toBe(255);
    expect(t.endsWith(" (89abcdef)")).toBe(true);
    expect(fitTitle("short", " (x)")).toBe("short (x)");
  });
});

describe("baseTitle", () => {
  it("turns line breaks, tabs and control characters into single spaces", async () => {
    const { baseTitle } = await import("../src/titles.js");
    expect(baseTitle("Report\nfrom chat\r\n\tdone\u0007")).toBe("Report from chat done");
    expect(baseTitle(" \n ")).toBe("Untitled");
  });

  it("is used for planned titles", () => {
    const s = new ExportStore();
    s.addPage(page(1, "Line one\nline two", { type: "workspace" }));
    expect(planTitles(s).get(id(1))).toBe("Line one line two");
  });
});

describe("planTitles for database rows", () => {
  const row = (n: number, title: string, date?: string, created = "2026-03-01T09:00:00.000Z"): ExportedPage => ({
    ...page(n, title, { type: "data_source_id", id: id(110) }),
    createdTime: created,
    properties: date ? { When: { type: "date", date: { start: date, end: null } } } : { When: { type: "date", date: null } },
  });

  it("tells repeated rows apart by date, then by created day, then by id", () => {
    const s = new ExportStore();
    s.addPage(page(1, "Team", { type: "workspace" }));
    s.addDatabase(db(10, "Weekly", 1));
    s.addPage(row(21, "Weekly", "2026-08-27"));
    s.addPage(row(22, "Weekly", "2026-09-03T10:00:00.000+09:00"));
    s.addPage(row(23, "Weekly")); // no date: created day
    s.addPage(row(24, "Weekly", "2026-08-27")); // same date again
    const t = planTitles(s);
    expect(t.get(id(10))).toBe("Weekly");
    expect([21, 22, 23, 24].map((n) => t.get(id(n)))).toEqual([
      "Weekly (2026-08-27)",
      "Weekly (2026-09-03)",
      "Weekly (2026-03-01)",
      `Weekly (${id(24).replaceAll("-", "").slice(-8)})`, // the date is taken, the parent has the same title
    ]);
  });

  it("treats rows under a database_id parent alike, skips a date already in the title and odd values", () => {
    const s = new ExportStore();
    s.addPage(page(1, "Team", { type: "workspace" }));
    s.addDatabase(db(10, "Log", 1));
    s.addPage({ ...row(31, "Note"), parent: { type: "database_id", id: id(10) }, properties: { A: null, When: { type: "date", date: { start: "2026-05-01" } } } as never });
    s.addPage({ ...row(32, "Note"), parent: { type: "database_id", id: id(10) }, properties: { When: { type: "date", date: { start: "2026-05-02" } } } });
    s.addPage(row(33, "Standup 2026-08-27", "2026-08-27"));
    s.addPage(row(34, "Standup 2026-08-27", "2026-08-27"));
    const t = planTitles(s);
    expect(t.get(id(31))).toBe("Note");
    expect(t.get(id(32))).toBe("Note (2026-05-02)");
    expect(t.get(id(34))).not.toContain("(2026-08-27)");
  });
});
