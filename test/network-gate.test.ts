import { describe, expect, it, vi } from "vitest";
import { NetworkGate, isConnectError } from "../src/util/network-gate.js";

const connectError = (code = "UND_ERR_CONNECT_TIMEOUT") => new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code }) });
const ok = () => new Response("{}", { status: 200 });

function gate(probe: () => Promise<boolean>, extra: { maxWaitMs?: number; now?: () => number } = {}) {
  const logs: string[] = [];
  const g = new NetworkGate({ probeUrl: "https://example.com/", name: "Example", maxWaitMs: extra.maxWaitMs ?? 60_000, probeIntervalMs: 1, probe, log: (m) => logs.push(m), ...(extra.now ? { now: extra.now } : {}) });
  return { g, logs };
}

describe("isConnectError", () => {
  it("finds connect-phase codes in the cause chain and in AggregateError parts", () => {
    expect(isConnectError(connectError())).toBe(true);
    expect(isConnectError(connectError("ENOTFOUND"))).toBe(true);
    expect(isConnectError(new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error(), { code: "ECONNREFUSED" })]) }))).toBe(true);
  });
  it("is false for errors after the request was sent", () => {
    expect(isConnectError(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }))).toBe(false);
    expect(isConnectError(new TypeError("terminated"))).toBe(false);
    expect(isConnectError(new Error("boom"))).toBe(false);
  });
});

describe("NetworkGate", () => {
  it("waits for the host and sends a request that could not connect again", async () => {
    const probe = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const { g, logs } = gate(probe);
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(connectError()).mockResolvedValue(ok());
    expect((await g.wrap(inner)("https://example.com/api", { method: "POST" })).status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(logs[0]).toMatch(/cannot reach Example \(UND_ERR_CONNECT_TIMEOUT\); pausing/);
    expect(logs[1]).toMatch(/answers again/);
  });

  it("holds other requests while a wait is on, with one probe loop for all", async () => {
    let release!: (v: boolean) => void;
    const probe = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(new Promise((r) => (release = r))).mockResolvedValue(true);
    const { g } = gate(probe);
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(connectError()).mockResolvedValue(ok());
    const f = g.wrap(inner);
    const first = f("https://example.com/a");
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    const second = f("https://example.com/b");
    await new Promise((r) => setTimeout(r, 5));
    expect(inner).toHaveBeenCalledTimes(1); // the second request has not been sent yet
    release(true);
    await Promise.all([first, second]);
    expect(inner).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("gives up after maxWaitMs and fails with the original error", async () => {
    let t = 0;
    const { g, logs } = gate(async () => ((t += 1000), false), { maxWaitMs: 3000, now: () => t });
    const err = connectError();
    await expect(g.wrap(vi.fn<typeof fetch>().mockRejectedValue(err))("https://example.com/")).rejects.toBe(err);
    expect(logs.at(-1)).toMatch(/still unreachable/);
  });

  it("does not loop for ever when the probe answers but the request still cannot connect", async () => {
    let t = 0;
    const { g } = gate(async () => ((t += 1000), true), { maxWaitMs: 5000, now: () => t });
    const inner = vi.fn<typeof fetch>().mockRejectedValue(connectError());
    await expect(g.wrap(inner)("https://example.com/")).rejects.toThrow("fetch failed");
    expect(inner.mock.calls.length).toBeGreaterThan(1);
    expect(inner.mock.calls.length).toBeLessThan(10);
  });

  it("does not resend a request that broke after it was sent, but checks the network", async () => {
    const probe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const { g } = gate(probe);
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
    await expect(g.wrap(inner)("https://example.com/", { method: "POST" })).rejects.toBe(err);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("passes other errors and answers through untouched", async () => {
    const probe = vi.fn<() => Promise<boolean>>();
    const { g } = gate(probe);
    expect((await g.wrap(vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })))("https://example.com/")).status).toBe(503);
    await expect(g.wrap(vi.fn<typeof fetch>().mockRejectedValue(new Error("bug")))("https://example.com/")).rejects.toThrow("bug");
    expect(probe).not.toHaveBeenCalled();
  });

  it("applies the attempt timeout to the request, not to the wait", async () => {
    let up = false;
    const { g } = gate(async () => {
      await new Promise((r) => setTimeout(r, 40)); // longer than the attempt timeout
      up = true;
      return true;
    });
    const inner: typeof fetch = async (_i, init) => {
      if (!up) throw connectError();
      expect(init?.signal?.aborted).toBe(false);
      return ok();
    };
    expect((await g.wrap(inner, { attemptTimeoutMs: 20 })("https://example.com/")).status).toBe(200);
  });
});
