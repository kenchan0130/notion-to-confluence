import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../src/auth/credential-store.js";
import { SessionIntegrityError, decodeSession, deleteSession, encodeSession, loadSession, saveSession, sessionAccount } from "../src/auth/session-store.js";
import { Mutex } from "async-mutex";
import { runPool } from "../src/browser/pool.js";

// Large enough to need several chunks (cookies are long, random strings).
const state = {
  cookies: Array.from({ length: 40 }, (_, i) => ({
    name: `c${i}`,
    value: randomBytes(150).toString("base64"),
    domain: ".confluence.example.com",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  })),
  origins: [],
};
const host = "confluence.example.com";

describe("session store (chunked, integrity-checked)", () => {
  it("round-trips through several chunks, each under the Windows blob limit", async () => {
    const store = new MemoryStore();
    const meta = await saveSession(store, host, state, 500);
    expect(meta.chunks).toBeGreaterThan(2);
    for (const [k, v] of store.data) {
      expect(k.startsWith(sessionAccount(host))).toBe(true);
      expect(v.length * 2).toBeLessThan(2500); // UTF-16 bytes
    }
    expect(await loadSession(store, host)).toEqual(state);
  });

  it("returns undefined when nothing is stored", async () => {
    expect(await loadSession(new MemoryStore(), host)).toBeUndefined();
  });

  it("rejects a tampered or missing chunk", async () => {
    const store = new MemoryStore();
    await saveSession(store, host, state, 500);
    const k = `${sessionAccount(host)}#1`;
    store.data.set(k, store.data.get(k)!.replace(/^./, (c) => (c === "A" ? "B" : "A")));
    await expect(loadSession(store, host)).rejects.toBeInstanceOf(SessionIntegrityError);
    store.data.delete(k);
    await expect(loadSession(store, host)).rejects.toBeInstanceOf(SessionIntegrityError);
  });

  it("removes stale chunks when a smaller session is saved, and logout deletes everything", async () => {
    const store = new MemoryStore();
    await saveSession(store, host, state, 300);
    const before = store.data.size;
    await saveSession(store, host, { cookies: [], origins: [] }, 300);
    expect(store.data.size).toBeLessThan(before);
    expect(await loadSession(store, host)).toEqual({ cookies: [], origins: [] });
    expect(await deleteSession(store, host)).toBeGreaterThan(0);
    expect(store.data.size).toBe(0);
  });

  it("encode/decode is pure and detects corruption", () => {
    const { chunks, meta } = encodeSession({ a: 1 }, 4);
    expect(decodeSession(chunks, meta)).toEqual({ a: 1 });
    expect(() => decodeSession([...chunks].reverse(), meta)).toThrow(SessionIntegrityError);
  });
});

describe("pool", () => {
  it("bounds concurrency and collects errors", async () => {
    let inFlight = 0;
    let peak = 0;
    const res = await runPool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (n === 3) throw new Error("boom");
      return n * 2;
    });
    expect(peak).toBe(2);
    expect(res.filter((r) => !r.ok).map((r) => r.item)).toEqual([3]);
    expect(res.filter((r) => r.ok).length).toBe(5);
  });

  it("mutex (async-mutex) serializes critical sections as the browser code expects", async () => {
    const m = new Mutex();
    const log: string[] = [];
    await Promise.all(
      [1, 2, 3].map((i) =>
        m.runExclusive(async () => {
          log.push(`in${i}`);
          await new Promise((r) => setTimeout(r, 3));
          log.push(`out${i}`);
        }),
      ),
    );
    expect(log).toEqual(["in1", "out1", "in2", "out2", "in3", "out3"]);
  });
});

describe("stored Notion session", () => {
  it("is kept apart from the Confluence session and deleted on its own", async () => {
    const { MemoryStore } = await import("../src/auth/credential-store.js");
    const { saveSession, loadSession } = await import("../src/auth/session-store.js");
    const { notionSessionHost, forgetNotionSession } = await import("../src/sharing/notion-browser.js");
    const store = new MemoryStore();
    expect(notionSessionHost("https://app.notion.com")).toBe("notion:app.notion.com");
    await saveSession(store, "example.atlassian.net", { cookies: [], origins: [] });
    await saveSession(store, notionSessionHost("https://app.notion.com"), { cookies: [{ name: "n" }], origins: [] });
    await saveSession(store, notionSessionHost("https://www.notion.so"), { cookies: [], origins: [] });
    // Without a config the usual hosts are cleared.
    expect(await forgetNotionSession(store)).toBeGreaterThan(0);
    expect(await loadSession(store, notionSessionHost("https://www.notion.so"))).toBeUndefined();
    expect(await loadSession(store, notionSessionHost("https://app.notion.com"))).toBeUndefined();
    expect(await loadSession(store, "example.atlassian.net")).toEqual({ cookies: [], origins: [] });
  });
});
