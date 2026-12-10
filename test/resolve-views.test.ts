import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExportStore } from "../src/export-store.js";
import type { ExportedDatabase } from "../src/notion/model.js";
import { internalText, resolveLinkedViews, saveResolvedViews } from "../src/notion/resolve-views.js";
import type { NotionRecord, RecordPointer, RecordSource } from "../src/sharing/records.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T = "2026-01-01T00:00:00.000Z";
const db = (dbId: string, title: string, extra: Partial<ExportedDatabase> = {}): ExportedDatabase => ({
  kind: "database",
  id: dbId,
  url: `https://www.example.com/${dbId}`,
  title,
  parent: { type: "page_id", id: id(1) },
  isInline: true,
  createdTime: T,
  lastEditedTime: T,
  dataSources: [],
  ...extra,
});
const owned = (dbId: string, title: string, dsId: string) => db(dbId, title, { dataSources: [{ id: dsId, name: title, properties: {}, rowIds: [], databaseId: dbId }] });

function source(records: NotionRecord[]): RecordSource & { asked: RecordPointer[][] } {
  const asked: RecordPointer[][] = [];
  return {
    asked,
    fetch: async (ps) => {
      asked.push(ps);
      return ps.flatMap((p) => records.filter((r) => r.table === p.table && r.id === p.id));
    },
  };
}

const TASKS = id(10);
const TASKS_DS = id(11);
const PLAN = id(20);
const PLAN_DS = id(21);
const OTHER = id(30);

describe("resolveLinkedViews", () => {
  it("matches views by data source, through a view record, by parent and by name", async () => {
    const s = new ExportStore();
    s.addDatabase(owned(TASKS, "Tasks", TASKS_DS));
    s.addDatabase(owned(PLAN, "Plan 2026", PLAN_DS));
    const [V1, V2, V3, V4, V5, V6] = [101, 102, 103, 104, 105, 106].map(id);
    for (const v of [V1, V2, V3, V4, V5, V6]) s.addDatabase(db(v!, "Untitled"));
    const VIEW_REC = id(200);
    const COL_P = id(300); // a collection not known as a data source, whose parent is PLAN
    const COL_N = id(301); // known only by name
    const COL_X = id(302); // outside the export
    const src = source([
      { table: "block", id: V1!, value: { id: V1, type: "collection_view", collection_id: TASKS_DS } },
      { table: "block", id: V2!, value: { id: V2, type: "collection_view", view_ids: [id(199), VIEW_REC] } },
      { table: "collection_view", id: id(199), value: { id: id(199), format: {} } },
      { table: "collection_view", id: VIEW_REC, value: { id: VIEW_REC, format: { collection_pointer: { id: PLAN_DS, table: "collection" } } } },
      { table: "block", id: V3!, value: { id: V3, format: { collection_pointer: { id: COL_P } } } },
      { table: "collection", id: COL_P, value: { id: COL_P, parent_id: PLAN, name: [["Plan 2026"]] } },
      { table: "block", id: V4!, value: { id: V4, collection_id: COL_N } },
      { table: "collection", id: COL_N, value: { id: COL_N, name: [["Tasks"]] } },
      { table: "block", id: V5!, value: { id: V5, collection_id: COL_X } },
      // Named like an exported database, but its parent says otherwise.
      { table: "collection", id: COL_X, value: { id: COL_X, parent_id: OTHER, name: [["Tasks"]] } },
      { table: "block", id: V6!, value: { id: V6, type: "collection_view" } },
    ]);
    const r = await resolveLinkedViews(s, src);
    expect(r.resolved).toEqual([
      { viewId: V1, sourceDatabaseId: TASKS, by: "data source" },
      { viewId: V2, sourceDatabaseId: PLAN, by: "data source" },
      { viewId: V3, sourceDatabaseId: PLAN, by: "parent" },
      { viewId: V4, sourceDatabaseId: TASKS, by: "name" },
      { viewId: V5, sourceDatabaseId: OTHER, by: "outside export" },
    ]);
    expect(r.unresolved).toEqual([{ viewId: V6, reason: expect.stringContaining("names no collection (keys: id, type)") }]);
  });

  it("asks nothing when every view already has its source", async () => {
    const s = new ExportStore();
    s.addDatabase(owned(TASKS, "Tasks", TASKS_DS));
    s.addDatabase(db(id(101), "Untitled", { linkedView: { sourceDatabaseId: TASKS } }));
    const src = source([]);
    expect(await resolveLinkedViews(s, src)).toEqual({ resolved: [], unresolved: [] });
    expect(src.asked).toEqual([]);
  });

  it("saves the sources into the view files, which the store then resolves", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "n2c-views-"));
    const dir = join(outDir, "notion", "databases");
    await mkdir(dir, { recursive: true });
    const V = id(101);
    await writeFile(join(dir, `${TASKS}.json`), JSON.stringify(owned(TASKS, "Tasks", TASKS_DS)));
    await writeFile(join(dir, `${V}.json`), JSON.stringify(db(V, "Untitled", { linkedView: {} })));
    const before = await ExportStore.load(outDir);
    await saveResolvedViews(before, outDir, [{ viewId: V, sourceDatabaseId: TASKS, by: "data source" }]);
    expect(JSON.parse(await readFile(join(dir, `${V}.json`), "utf8")).linkedView).toEqual({ sourceDatabaseId: TASKS });
    const after = await ExportStore.load(outDir);
    expect(after.databaseTarget(V)).toEqual({ id: TASKS, isInline: true });
  });

  it("reads internal rich text", () => {
    expect(internalText([["Plan "], ["2026", [["b"]]]])).toBe("Plan 2026");
    expect(internalText(undefined)).toBe("");
  });
});
