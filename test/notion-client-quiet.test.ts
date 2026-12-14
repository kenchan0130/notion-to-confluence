import { afterEach, describe, expect, it, vi } from "vitest";
import { createNotionClient } from "../src/notion/client.js";

const ID = "00000000-0000-4000-8000-000000000001";

/** A Notion API answer for an id not shared with the integration. */
const notShared = () =>
  new Response(JSON.stringify({ object: "error", status: 404, code: "object_not_found", message: `Could not find page with ID: ${ID}.` }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });

describe("createNotionClient quietNotShared", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const lookup = async (quietNotShared: boolean) => {
    vi.stubGlobal("fetch", vi.fn(async () => notShared()));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = createNotionClient({ token: "test-token", apiVersion: "2022-06-28", requestsPerSecond: 1000, quietNotShared });
    await expect(client.pages.retrieve({ page_id: ID })).rejects.toThrow();
    return errors.mock.calls.filter((c) => String(c[0]).startsWith("@notionhq/client"));
  };

  it("drops the SDK's warning when asked", async () => {
    expect(await lookup(true)).toEqual([]);
  });

  it("keeps it otherwise", async () => {
    expect((await lookup(false)).length).toBeGreaterThan(0);
  });
});
