import { describe, expect, it } from "vitest";
import { ConfluenceClient } from "../src/confluence/client.js";
import { isGroupId, resolveRestrictionGroups, restrictionGroupNames } from "../src/restriction-groups.js";

const ID_A = "00000000-0000-4000-8000-0000000000a1";
const ID_B = "00000000-0000-4000-8000-0000000000b2";
const PAGE = "00000000-0000-4000-8000-000000000001";

const config = {
  restrictions: [
    { notionIds: [PAGE], ownerOnly: false, read: { users: ["acc-1"], groups: ["example-directors", ID_A] } },
    { notionIds: [PAGE], ownerOnly: false, read: { users: [], groups: ["example-directors"] }, update: { users: [], groups: ["example-editors"] } },
    { notionIds: [PAGE], ownerOnly: true },
  ],
};

describe("restriction groups", () => {
  it("tells ids from names", () => {
    expect(isGroupId(ID_A)).toBe(true);
    expect(isGroupId("example-directors")).toBe(false);
    expect(restrictionGroupNames(config)).toEqual(["example-directors", "example-editors"]);
  });

  it("replaces names with ids and keeps ids as they are", async () => {
    const ids: Record<string, string> = { "example-directors": ID_B, "example-editors": ID_A };
    const asked: string[] = [];
    const out = await resolveRestrictionGroups(config, async (n) => (asked.push(n), ids[n]));
    expect(asked).toEqual(["example-directors", "example-editors"]);
    expect(out.restrictions[0]!.read!.groups).toEqual([ID_B, ID_A]);
    expect(out.restrictions[1]!.read!.groups).toEqual([ID_B]);
    expect(out.restrictions[1]!.update!.groups).toEqual([ID_A]);
    expect(out.restrictions[2]).toEqual(config.restrictions[2]);
    // The input is not changed.
    expect(config.restrictions[0]!.read!.groups).toEqual(["example-directors", ID_A]);
  });

  it("names every missing group and writes nothing", async () => {
    await expect(resolveRestrictionGroups(config, async () => undefined)).rejects.toThrow(/"example-directors", "example-editors".*nothing was written/);
  });

  it("keeps a missing name when told to, and lists each group once", async () => {
    const seen: string[][] = [];
    const out = await resolveRestrictionGroups(config, async (n) => (n === "example-directors" ? ID_A : undefined), (m) => seen.push(m));
    expect(seen).toEqual([["example-editors"]]);
    // "example-directors" and its id ID_A were both listed: once now.
    expect(out.restrictions[0]!.read!.groups).toEqual([ID_A]);
    expect(out.restrictions[1]!.update!.groups).toEqual(["example-editors"]);
  });

  it("does not ask Confluence when there are no names", async () => {
    const onlyIds = { restrictions: [{ notionIds: [PAGE], ownerOnly: false, read: { users: [], groups: [ID_A] } }] };
    expect(await resolveRestrictionGroups(onlyIds, async () => { throw new Error("asked"); })).toBe(onlyIds);
  });
});

describe("ConfluenceClient.groupIdByName", () => {
  const client = (pages: unknown[], urls: string[] = [], status = 200) => {
    let i = 0;
    return new ConfluenceClient("https://example.atlassian.net", "me@example.com", "token", {
      log: () => undefined,
      fetch: async (input: RequestInfo | URL) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return new Response(JSON.stringify(pages[i++] ?? { results: [] }), { status, headers: { "content-type": "application/json" } });
      },
    });
  };

  it("takes only the exact name from the picker's partial matches", async () => {
    const urls: string[] = [];
    const c = client([{ results: [{ id: ID_A, name: "example-directors-emp" }, { id: ID_B, name: "Example-Directors" }] }], urls);
    expect(await c.groupIdByName("example-directors")).toBe(ID_B);
    expect(urls[0]).toContain("/wiki/rest/api/group/picker?query=example-directors");
  });

  it("reads further pages, also when the server caps them below the limit, and answers undefined when nothing matches", async () => {
    const page = (n: number, from = 0) => ({ results: Array.from({ length: n }, (_, k) => ({ id: `id-${from + k}`, name: `example-directors-${from + k}` })) });
    const urls: string[] = [];
    expect(await client([page(50), page(50, 50), { results: [{ id: ID_A, name: "example-directors" }] }], urls).groupIdByName("example-directors")).toBe(ID_A);
    expect(urls[1]).toContain("start=50");
    // A server that ignores `start` and repeats the same page does not loop for ever.
    const same = page(200);
    expect(await client([same, same, same]).groupIdByName("example-directors")).toBeUndefined();
    expect(await client([{ results: [{ id: ID_A, name: "example-directors-emp" }] }]).groupIdByName("example-directors")).toBeUndefined();
  });

  it("counts a name the picker rejects as missing, and refuses a match without an id", async () => {
    expect(await client([{ message: "bad query" }], [], 400).groupIdByName("a/b")).toBeUndefined();
    await expect(client([{ results: [{ name: "example-directors" }] }]).groupIdByName("example-directors")).rejects.toThrow(/without an id/);
  });
});

describe("ConfluenceClient.getLabelNames", () => {
  it("reads page labels through v2, following the next cursor", async () => {
    const urls: string[] = [];
    const pages = [{ results: [{ name: "a" }], _links: { next: "/wiki/api/v2/pages/123/labels?cursor=x" } }, { results: [{ name: "b" }] }];
    let i = 0;
    const c = new ConfluenceClient("https://example.atlassian.net", "me@example.com", "token", {
      log: () => undefined,
      fetch: async (input: RequestInfo | URL) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return new Response(JSON.stringify(pages[i++]), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    expect(await c.getLabelNames("123", "page")).toEqual(["a", "b"]);
    expect(urls[0]).toContain("/wiki/api/v2/pages/123/labels");
    expect(urls[1]).toContain("/wiki/api/v2/pages/123/labels?cursor=x");
  });
});
