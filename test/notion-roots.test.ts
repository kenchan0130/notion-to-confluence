import type { Client } from "@notionhq/client";
import { describe, expect, it } from "vitest";
import { listRoots } from "../src/notion/roots.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const title = (t: string) => [{ plain_text: t }];
const page = (n: number, parent: Record<string, unknown>, name: string, extra: Record<string, unknown> = {}) => ({
  object: "page",
  id: id(n),
  parent,
  properties: { Name: { type: "title", title: title(name) } },
  ...extra,
});

function fake(results: unknown[], dbs: Record<string, unknown>, retrieved: string[] = []): Client {
  return {
    search: async () => ({ object: "list", results, next_cursor: null, has_more: false }),
    databases: {
      retrieve: async ({ database_id }: { database_id: string }) => {
        retrieved.push(database_id);
        const db = dbs[database_id];
        if (!db) throw new Error("Could not find database");
        return db;
      },
    },
  } as unknown as Client;
}

describe("listRoots", () => {
  it("lists workspace-level pages and databases, skipping what lies below shared objects", async () => {
    const results = [
      page(1, { type: "workspace", workspace: true }, "Team", { url: "https://www.example.com/1" }),
      page(2, { type: "page_id", page_id: id(1) }, "Child"),
      page(3, { type: "workspace", workspace: true }, "Trashed", { in_trash: true }),
      { object: "data_source", id: id(10), parent: { type: "database_id", database_id: id(20) } },
      { object: "data_source", id: id(11), parent: { type: "database_id", database_id: id(20) } }, // same database
      { object: "data_source", id: id(12), parent: { type: "database_id", database_id: id(21) } },
      page(4, { type: "data_source_id", data_source_id: id(10) }, "Row"),
      page(5, { type: "block_id", block_id: id(99) }, "In a column"),
    ];
    const retrieved: string[] = [];
    const { roots, warnings } = await listRoots(
      fake(results, {
        [id(20)]: { object: "database", id: id(20), parent: { type: "workspace", workspace: true }, title: title("Ledger") },
        [id(21)]: { object: "database", id: id(21), parent: { type: "page_id", page_id: id(1) }, title: title("Inline") },
      }, retrieved),
    );
    expect(roots).toEqual([
      { id: id(20), kind: "database", title: "Ledger", reason: "top-level" },
      { id: id(1), kind: "page", title: "Team", url: "https://www.example.com/1", reason: "top-level" },
    ]);
    expect(retrieved).toEqual([id(20), id(21)]);
    expect(warnings).toEqual([]);
  });

  it("also lists objects shared below a page or database the integration cannot see", async () => {
    const results = [
      page(1, { type: "page_id", page_id: id(90) }, "Shared alone"),
      page(2, { type: "page_id", page_id: id(1) }, "Its child"),
      page(3, { type: "data_source_id", data_source_id: id(91) }, "Row of an unshared database"),
    ];
    const { roots } = await listRoots(fake(results, {}));
    expect(roots.map((r) => [r.title, r.reason])).toEqual([
      ["Row of an unshared database", "parent-not-shared"],
      ["Shared alone", "parent-not-shared"],
    ]);
  });

  it("goes on when one database cannot be read", async () => {
    const results = [
      page(1, { type: "workspace", workspace: true }, "Team"),
      { object: "data_source", id: id(10), parent: { type: "database_id", database_id: id(20) } },
    ];
    const { roots, warnings } = await listRoots(fake(results, {}));
    expect(roots.map((r) => r.title)).toEqual(["Team"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(id(20));
  });
});
