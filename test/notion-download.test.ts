import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { downloadFile } from "../src/notion/exporter.js";

const URL_ = "https://files.example.com/00000000-0000-0000-0000-000000000000/image.png";

describe("downloadFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "n2c-download-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function sequence(...steps: Array<() => Promise<Response>>) {
    let i = 0;
    const fetchFn = (async () => steps[Math.min(i++, steps.length - 1)]!()) as unknown as typeof fetch;
    return { fetchFn, calls: () => i };
  }

  it("retries a gateway error and a dropped connection, then writes the file", async () => {
    const dest = join(dir, "a.png");
    const messages: string[] = [];
    const { fetchFn, calls } = sequence(
      async () => new Response("bad gateway", { status: 502 }),
      async () => {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      },
      async () => new Response("content"),
    );
    await downloadFile(URL_, dest, { fetchFn, minTimeout: 0, onRetry: (m) => messages.push(m) });
    expect(calls()).toBe(3);
    expect(await readFile(dest, "utf8")).toBe("content");
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("fetch failed (ECONNRESET)");
  });

  it("fails at once on a status that another try cannot fix", async () => {
    const dest = join(dir, "b.png");
    const { fetchFn, calls } = sequence(async () => new Response("expired", { status: 403 }));
    await expect(downloadFile(URL_, dest, { fetchFn, minTimeout: 0, onRetry: () => {} })).rejects.toThrow("download failed 403");
    expect(calls()).toBe(1);
    await expect(access(dest)).rejects.toThrow();
  });

  it("cuts off an attempt that hangs and tries again", async () => {
    const dest = join(dir, "c.png");
    const hang: typeof fetch = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    let i = 0;
    const fetchFn = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      i++ === 0 ? hang(input, init) : Promise.resolve(new Response("late"))) as typeof fetch;
    await downloadFile(URL_, dest, { fetchFn, minTimeout: 0, attemptTimeoutMs: 20, onRetry: () => {} });
    expect(i).toBe(2);
    expect(await readFile(dest, "utf8")).toBe("late");
  });

  it("gives up after the retries and reports the last error", async () => {
    const dest = join(dir, "d.png");
    const { fetchFn, calls } = sequence(async () => new Response("unavailable", { status: 503 }));
    await expect(downloadFile(URL_, dest, { fetchFn, retries: 2, minTimeout: 0, onRetry: () => {} })).rejects.toThrow("download failed 503");
    expect(calls()).toBe(3);
  });
});
