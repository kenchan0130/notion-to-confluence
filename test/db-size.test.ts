import { describe, expect, it } from "vitest";
import { DATABASE_SIZE_WARNING, describeLargeDatabase, estimateDatabaseSize, largeDatabases } from "../src/db/size.js";
import { ExportStore } from "../src/export-store.js";
import type { ExportedDatabase, ExportedPage } from "../src/notion/model.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const D = id(1);
const DS = id(2);
const T = "2026-01-01T00:00:00.000Z";

const db = (rowIds: string[]): ExportedDatabase => ({
  kind: "database",
  id: D,
  url: "https://www.example.com/db",
  title: "Tasks",
  parent: { type: "workspace" },
  isInline: false,
  createdTime: T,
  lastEditedTime: T,
  dataSources: [{ id: DS, name: "Tasks", databaseId: D, rowIds, properties: { Name: { type: "title" }, Notes: { type: "rich_text" } } }],
});

const row = (n: number, notes: string): ExportedPage =>
  ({
    kind: "page",
    id: id(100 + n),
    url: "https://www.example.com/r",
    title: `row ${n}`,
    parent: { type: "data_source_id", id: DS },
    createdTime: T,
    createdBy: "u1",
    lastEditedTime: T,
    lastEditedBy: "u1",
    properties: {
      Name: { type: "title", title: [{ plain_text: `row ${n}`, annotations: { color: "default" } }] },
      Notes: { type: "rich_text", rich_text: [{ plain_text: notes }] },
    },
    blocks: [],
    comments: [],
  }) as unknown as ExportedPage;

describe("database size estimate", () => {
  it("counts a cost per cell plus the UTF-8 text of the cells, not ids or styles", () => {
    const e = estimateDatabaseSize(db([]), [row(1, "あいう")], 10);
    // 10 cells × 200 bytes, "row 1" (5 bytes) and three 3-byte characters.
    expect(e.bytes).toBe(10 * 200 + 5 + 9);
  });

  it("reports only databases near the limit, with what to do", () => {
    const store = (n: number) => {
      const s = new ExportStore();
      const rows = Array.from({ length: n }, (_, i) => row(i, "x"));
      for (const r of rows) s.addPage(r);
      s.addDatabase(db(rows.map((r) => r.id)));
      return s;
    };
    expect(largeDatabases(store(10))).toEqual([]);
    const [big] = largeDatabases(store(1000));
    expect(big?.bytes).toBeGreaterThanOrEqual(DATABASE_SIZE_WARNING);
    expect(big?.rows).toBe(1000);
    expect(describeLargeDatabase(big!)).toMatch(/Tasks.*1000 rows.*databaseSplits/);
  });
});
