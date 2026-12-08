import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { ExportStore } from "../src/export-store.js";
import type { ExportedPage } from "../src/notion/model.js";
import { SpaceRouter } from "../src/spaces.js";
import { planTitles } from "../src/titles.js";
import { Importer } from "../src/importer.js";
import { MigrationState } from "../src/state.js";
import { UserDirectory } from "../src/users.js";

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const page = (n: number, title: string, parent: ExportedPage["parent"], createdBy = "u-owner"): ExportedPage => ({
  kind: "page",
  id: id(n),
  url: `https://www.example.com/${n}`,
  title,
  parent,
  createdTime: "2026-01-01T00:00:00.000Z",
  createdBy,
  lastEditedTime: "2026-01-01T00:00:00.000Z",
  lastEditedBy: createdBy,
  properties: {},
  blocks: [],
  comments: [],
});

// 1 Team ─ 2 Notes
// 3 Private (owner u-owner) ─ 4 Diary
function setup(extra: Record<string, unknown> = {}) {
  const store = new ExportStore();
  store.addPage(page(1, "Team", { type: "workspace" }));
  store.addPage(page(2, "Notes", { type: "page_id", id: id(1) }));
  store.addPage(page(3, "Private", { type: "workspace" }));
  store.addPage(page(4, "Notes", { type: "page_id", id: id(3) }));
  const config = ConfigSchema.parse({
    notion: { rootIds: [id(1), id(3)] },
    confluence: { spaceId: "100", rootParentId: "home" },
    spaces: [{ notionIds: [id(3)], spaceKey: "~owner", parentId: "p-personal" }],
    ...extra,
  });
  return { store, config };
}

const fakeSpaces = {
  getSpace: async (sid: string) => ({ id: sid, key: `K${sid}` }),
  getSpaceByKey: async (key: string) => ({ id: "200", key }),
};

describe("SpaceRouter", () => {
  it("routes a subtree to the mapped space and roots it under the rule's parent", async () => {
    const { store, config } = setup();
    const r = new SpaceRouter(config, store);
    await r.resolve(fakeSpaces);
    expect(r.spaceIdFor(id(2))).toBe("100");
    expect(r.spaceIdFor(id(4))).toBe("200");
    expect(r.keyOf("200")).toBe("~owner");
    expect(r.rootParentFor(store.pages.get(id(3))!)).toBe("p-personal");
    expect(r.rootParentFor(store.pages.get(id(1))!)).toBe("home");
    expect(r.sameSpaceAsParent(store.pages.get(id(4))!, id(3))).toBe(true);
  });

  it("keeps titles unique per space only", async () => {
    const { store, config } = setup();
    const r = new SpaceRouter(config, store);
    await r.resolve(fakeSpaces);
    const t = planTitles(store, (n) => r.spaceIdFor(n));
    // "Notes" exists once in each space, so neither is renamed.
    expect(t.get(id(2))).toBe("Notes");
    expect(t.get(id(4))).toBe("Notes");
  });

  it("rejects a rule with both or neither of spaceId and spaceKey", () => {
    expect(() => ConfigSchema.parse({ notion: { rootIds: ["a"] }, confluence: { spaceId: "1" }, spaces: [{ notionIds: ["a"] }] })).toThrow();
  });
});

describe("ownerOnly restrictions", () => {
  const importer = async (users: UserDirectory, extra: Record<string, unknown>) => {
    const { store, config } = setup(extra);
    const spaces = new SpaceRouter(config, store);
    await spaces.resolve(fakeSpaces);
    const restricted: Array<[string, unknown]> = [];
    const client = { setRestrictions: async (cid: string, r: unknown) => void restricted.push([cid, r]) };
    const state = await MigrationState.load("/nonexistent/n2c-state.json").catch(() => undefined);
    return { store, config, spaces, restricted, client, state, users };
  };
  const rule = { restrictions: [{ notionIds: [id(3)], ownerOnly: true }] };

  it("limits the private subtree to the Notion creator", async () => {
    const users = UserDirectory.fromSources([{ id: "u-owner", name: "Owner" }], undefined, { "u-owner": "acc-owner" });
    const { store, config, spaces } = await importer(users, rule);
    const imp = new Importer({ config, store, spaces, users } as never);
    expect(imp.restrictionsFor(id(4))).toEqual({ read: { users: ["acc-owner"], groups: [] }, update: { users: ["acc-owner"], groups: [] } });
    expect(imp.restrictionsFor(id(2))).toBeUndefined();
  });

  it("never opens a page whose owner cannot be mapped", async () => {
    const { store, config, spaces } = await importer(UserDirectory.fromSources([]), rule);
    const imp = new Importer({ config, store, spaces, users: UserDirectory.fromSources([]) } as never);
    expect(imp.restrictionsFor(id(4))).toEqual({ read: { users: [], groups: [] }, update: { users: [], groups: [] } });
    expect(imp.warnings.some((w) => /no Atlassian account/.test(w.message))).toBe(true);
  });
});
