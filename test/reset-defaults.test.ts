import { describe, expect, it } from "vitest";
import { DatabaseUi, type GridField } from "../src/browser/db-ui.js";
import type { FieldPlan } from "../src/db/schema.js";

const first = { name: "Name", kind: "text" } as FieldPlan;

/** A grid that, like Confluence, refuses a name in use and keeps at least one field. */
function grid(fields: GridField[], late: GridField[] = []) {
  const ui = Object.create(DatabaseUi.prototype) as DatabaseUi;
  const free = (name: string) => {
    if (fields.some((f) => f.name === name)) throw new Error(`name in use: ${name}`);
  };
  Object.assign(ui, {
    headerFields: async () => fields.map((f) => ({ ...f })),
    deleteField: async (id: string) => {
      if (fields.length === 1) throw new Error("the last field cannot be deleted");
      fields.splice(fields.findIndex((f) => f.id === id), 1);
      fields.push(...late.splice(0));
    },
    renameField: async (id: string, name: string) => {
      free(name);
      fields.find((f) => f.id === id)!.name = name;
    },
    addField: async (f: FieldPlan) => {
      free(f.name);
      fields.push({ id: "new", name: f.name });
    },
  });
  return { ui, fields };
}

describe("DatabaseUi.resetDefaults", () => {
  it("renames the first default field of a new database the API does not list yet", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Text" }, { id: "b", name: "Tags" }]);
    await ui.resetDefaults(first);
    expect(fields).toEqual([{ id: "a", name: "Name" }]);
  });

  it("removes fields with repeated names", async () => {
    const { ui, fields } = grid([
      { id: "a", name: "Date" },
      { id: "b", name: "Name" },
      { id: "c", name: "Date" },
      { id: "d", name: "Name" },
    ]);
    await ui.resetDefaults(first, new Map([["a", "date"], ["b", "text"], ["c", "date"], ["d", "text"]]));
    expect(fields).toEqual([{ id: "b", name: "Name" }]);
  });

  it("does not turn a field of another type into the first one", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Author" }, { id: "b", name: "Date" }]);
    await ui.resetDefaults(first, new Map([["a", "user"], ["b", "date"]]));
    expect(fields).toEqual([{ id: "new", name: "Name" }]);
  });

  it("replaces a field of another type that has the first one's name", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Name" }]);
    await ui.resetDefaults(first, new Map([["a", "user"]]));
    expect(fields).toEqual([{ id: "new", name: "Name" }]);
  });

  it("does not trust a field the API does not list yet when it lists others", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Author" }, { id: "b", name: "Date" }]);
    await ui.resetDefaults(first, new Map([["a", "user"]]));
    expect(fields).toEqual([{ id: "new", name: "Name" }]);
  });

  it("does not trust the leading field of a run that failed a moment ago", async () => {
    const { ui, fields } = grid(["Author", "Date", "Tags", "Notes"].map((name, i) => ({ id: `f${i}`, name })));
    await ui.resetDefaults(first);
    expect(fields).toEqual([{ id: "new", name: "Name" }]);
  });

  it("goes on from a reset that stopped before the new field was named", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Name (old)" }, { id: "b", name: "" }]);
    await ui.resetDefaults(first, new Map([["a", "user"]]));
    expect(fields).toEqual([{ id: "new", name: "Name" }]);
  });

  it("removes a field that was never named", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Name" }, { id: "b", name: "" }]);
    await ui.resetDefaults(first, new Map([["a", "text"]]));
    expect(fields).toEqual([{ id: "a", name: "Name" }]);
  });

  it("stops when the grid shows no fields", async () => {
    const { ui } = grid([]);
    await expect(ui.resetDefaults(first)).rejects.toThrow(/no fields/);
  });

  it("also removes fields that show up while it deletes", async () => {
    const { ui, fields } = grid([{ id: "a", name: "Text" }, { id: "b", name: "Tags" }], [{ id: "c", name: "Name" }]);
    await ui.resetDefaults(first);
    expect(fields).toEqual([{ id: "a", name: "Name" }]);
  });
});
