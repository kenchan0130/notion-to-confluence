import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "../src/notion/exporter.js";
import { NetworkGate } from "../src/util/network-gate.js";

const connectError = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ENOTFOUND" }) });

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
    expect(messages[0]).toMatch(/^notion: download of .*a\.png failed \(download failed 502/);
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

  it("releases the body of a failed answer before trying again", async () => {
    const dest = join(dir, "e.png");
    const cancel = vi.fn(async () => {});
    const failed = new Response("bad gateway", { status: 502 });
    vi.spyOn(failed.body!, "cancel").mockImplementation(cancel);
    const { fetchFn } = sequence(async () => failed, async () => new Response("ok"));
    await downloadFile(URL_, dest, { fetchFn, minTimeout: 0, onRetry: () => {} });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("starts no retry once the budget is spent", async () => {
    const dest = join(dir, "f.png");
    const { fetchFn, calls } = sequence(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return new Response("unavailable", { status: 503 });
    });
    await expect(downloadFile(URL_, dest, { fetchFn, minTimeout: 0, budgetMs: 10, onRetry: () => {} })).rejects.toThrow("download failed 503");
    expect(calls()).toBe(1);
  });

  it("with a network gate, waits for the network instead of retrying a failed connect", async () => {
    const dest = join(dir, "g.png");
    const logs: string[] = [];
    const probe = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const networkGate = new NetworkGate({ probeUrl: "https://example.com/", name: "Example", maxWaitMs: 60_000, probeIntervalMs: 1, probe, log: (m) => logs.push(m) });
    const messages: string[] = [];
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValueOnce(connectError()).mockResolvedValue(new Response("back"));
    await downloadFile(URL_, dest, { fetchFn, networkGate, minTimeout: 0, onRetry: (m) => messages.push(m) });
    expect(await readFile(dest, "utf8")).toBe("back");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(messages).toEqual([]); // the gate sent it again, not the download's retries
    expect(logs[0]).toMatch(/cannot reach Example/);
  });

  it("with a network gate, fails at once when the gate has given up", async () => {
    const dest = join(dir, "h.png");
    let t = 0;
    const networkGate = new NetworkGate({ probeUrl: "https://example.com/", name: "Example", maxWaitMs: 3000, probeIntervalMs: 1, probe: async () => ((t += 1000), false), now: () => t, log: () => {} });
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(connectError());
    await expect(downloadFile(URL_, dest, { fetchFn, networkGate, minTimeout: 0, onRetry: () => {} })).rejects.toThrow("fetch failed");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
