import { describe, expect, it } from "vitest";
import { ConfluenceClient } from "../src/confluence/client.js";

describe("ConfluenceClient.movePage", () => {
  const client = (statuses: number[], urls: string[]) => {
    let i = 0;
    const c = new ConfluenceClient("https://example.atlassian.net", "me@example.com", "token", {
      log: () => undefined,
      fetch: async (input: RequestInfo | URL) => {
        urls.push(String(input instanceof Request ? input.url : input));
        const status = statuses[Math.min(i++, statuses.length - 1)];
        return new Response(JSON.stringify(status === 200 ? { id: "123" } : { message: "conflict" }), { status, headers: { "content-type": "application/json" } });
      },
    });
    c.moveConflictDelayMs = 1;
    return c;
  };

  it("sends a move that answered 409 again, and goes on once it passes", async () => {
    const urls: string[] = [];
    await client([409, 409, 200], urls).movePage("123", "456");
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain("/wiki/rest/api/content/123/move/append/456");
  });

  it("gives up after a few 409s, and does not send other errors again", async () => {
    const urls: string[] = [];
    await expect(client([409], urls).movePage("123", "456")).rejects.toThrow(/409/);
    expect(urls).toHaveLength(6);
    const other: string[] = [];
    await expect(client([400], other).movePage("123", "456")).rejects.toThrow(/400/);
    expect(other).toHaveLength(1);
  });
});
