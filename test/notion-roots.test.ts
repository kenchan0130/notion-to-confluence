import type { Client } from "@notionhq/client";
import { describe, expect, it } from "vitest";
import { listTopLevel } from "../src/notion/roots.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const title = (t: string) => [{ plain_text: t }];

describe("listTopLevel", () => {
  it("keeps pages and databases whose parent is the workspace", async () => {
    const results = [
      { object: "page", id: id(1), url: "https://www.example.com/1", parent: { type: "workspace", workspace: true }, properties: { Name: { type: "title", title: title("Team") } } },
      { object: "page", id: id(2), parent: { type: "page_id", page_id: id(1) }, properties: { Name: { type: "title", title: title("Child") } } },
      { object: "page", id: id(3), parent: { type: "workspace", workspace: true }, in_trash: true, properties: {} },
      { object: "data_source", id: id(10), parent: { type: "database_id", database_id: id(20) } },
      { object: "data_source", id: id(11), parent: { type: "database_id", database_id: id(20) } }, // same database
      { object: "data_source", id: id(12), parent: { type: "database_id", database_id: id(21) } },
    ];
    const dbs: Record<string, unknown> = {
      [id(20)]: { object: "database", id: id(20), parent: { type: "workspace", workspace: true }, title: title("Ledger") },
      [id(21)]: { object: "database", id: id(21), parent: { type: "page_id", page_id: id(1) }, title: title("Inline") },
    };
    const retrieved: string[] = [];
    const notion = {
      search: async () => ({ object: "list", results, next_cursor: null, has_more: false }),
      databases: { retrieve: async ({ database_id }: { database_id: string }) => (retrieved.push(database_id), dbs[database_id]) },
    } as unknown as Client;
    const roots = await listTopLevel(notion);
    expect(roots).toEqual([
      { id: id(20), kind: "database", title: "Ledger" },
      { id: id(1), kind: "page", title: "Team", url: "https://www.example.com/1" },
    ]);
    expect(retrieved).toEqual([id(20), id(21)]);
  });
});
