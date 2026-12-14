import { describe, expect, it, vi } from "vitest";
import { NetworkGate, isConnectError, isTransportError } from "../src/util/network-gate.js";

describe("isTransportError", () => {
  it("finds fetch failures and NetworkErrors in the cause chain, not HTTP answers", () => {
    expect(isTransportError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransportError(Object.assign(new Error("Request to https://example.com failed: fetch failed (ERR_HTTP2_STREAM_ERROR)"), { name: "NetworkError" }))).toBe(true);
    expect(isTransportError(new Error("body", { cause: new TypeError("fetch failed") }))).toBe(true);
    expect(isTransportError(new Error("Request failed: 500"))).toBe(false);
    expect(isTransportError(undefined)).toBe(false);
  });
});

const connectError = (code = "UND_ERR_CONNECT_TIMEOUT") => new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code }) });
const ok = () => new Response("{}", { status: 200 });

function gate(probe: () => Promise<boolean>, extra: { maxWaitMs?: number; now?: () => number } = {}) {
  const logs: string[] = [];
  const g = new NetworkGate({
    probeUrl: "https://example.com/",
    name: "Example",
    maxWaitMs: extra.maxWaitMs ?? 60_000,
    probeIntervalMs: 1,
    probe,
    log: (m) => logs.push(m),
    ...(extra.now ? { now: extra.now } : {}),
  });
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

  it("returns a request that broke after it was sent at once, and holds the next ones while checking", async () => {
    let release!: (v: boolean) => void;
    const probe = vi.fn<() => Promise<boolean>>().mockReturnValueOnce(new Promise((r) => (release = r))).mockResolvedValue(true);
    const { g } = gate(probe);
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(err).mockResolvedValue(ok());
    const f = g.wrap(inner);
    await expect(f("https://example.com/", { method: "POST" })).rejects.toBe(err); // not held by the pending probe
    expect(probe).toHaveBeenCalledTimes(1);
    const next = f("https://example.com/next");
    await new Promise((r) => setTimeout(r, 5));
    expect(inner).toHaveBeenCalledTimes(1);
    release(true);
    expect((await next).status).toBe(200);
  });

  const streamError = () => new TypeError("fetch failed", { cause: Object.assign(new Error("stream error"), { code: "ERR_HTTP2_STREAM_ERROR" }) });

  it("with resendBroken, sends a GET that broke after it was sent again, once the host answers", async () => {
    const probe = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const { g, logs } = gate(probe);
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(streamError()).mockRejectedValueOnce(streamError()).mockResolvedValue(ok());
    expect((await g.wrap(inner, { resendBroken: true })("https://example.com/api/x?y=1")).status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(3);
    expect(logs.filter((l) => /GET \/api\/x broke after it was sent \(ERR_HTTP2_STREAM_ERROR\); sending it again/.test(l))).toHaveLength(2);
  });

  it("with resendBroken, gives up on a GET that keeps breaking", async () => {
    const { g } = gate(async () => true);
    const err = streamError();
    const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
    await expect(g.wrap(inner, { resendBroken: true })("https://example.com/")).rejects.toBe(err);
    expect(inner).toHaveBeenCalledTimes(4); // the first attempt and 3 resends
  });

  it("never sends a PUT, DELETE or POST that broke after it was sent again", async () => {
    const { g } = gate(async () => true);
    for (const method of ["PUT", "DELETE", "POST"]) {
      const err = streamError();
      const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
      await expect(g.wrap(inner, { resendBroken: true })("https://example.com/", { method })).rejects.toBe(err);
      expect(inner).toHaveBeenCalledTimes(1);
    }
  });

  it("leaves other errors after sending (which the clients retry) to the clients", async () => {
    const { g } = gate(async () => true);
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
    await expect(g.wrap(inner, { resendBroken: true })("https://example.com/")).rejects.toBe(err);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("without resendBroken, returns a GET that broke after it was sent at once", async () => {
    const { g } = gate(async () => true);
    const err = streamError();
    const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
    await expect(g.wrap(inner)("https://example.com/")).rejects.toBe(err);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("after giving up, fails the next connect failures after one probe until the host answers", async () => {
    let t = 0;
    let up = false;
    const probe = vi.fn(async () => {
      t += 1000;
      return up;
    });
    const { g, logs } = gate(probe, { maxWaitMs: 3000, now: () => t });
    const inner = vi.fn<typeof fetch>().mockImplementation(async () => {
      if (!up) throw connectError();
      return ok();
    });
    const f = g.wrap(inner);
    await expect(f("https://example.com/1")).rejects.toThrow("fetch failed");
    const probesAfterWait = probe.mock.calls.length;
    await expect(f("https://example.com/2")).rejects.toThrow("fetch failed");
    expect(probe.mock.calls.length).toBe(probesAfterWait + 1);
    up = true;
    expect((await f("https://example.com/3")).status).toBe(200);
    expect(logs.some((m) => m.includes("still unreachable"))).toBe(true);
  });

  it("sends a fresh copy of a Request with a body on every attempt", async () => {
    const { g } = gate(async () => true);
    const bodies: string[] = [];
    let calls = 0;
    const inner: typeof fetch = async (input) => {
      bodies.push(await (input as Request).text());
      if (++calls === 1) throw connectError();
      return ok();
    };
    const req = new Request("https://example.com/api", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect((await g.wrap(inner)(req)).status).toBe(200);
    expect(bodies).toEqual(['{"a":1}', '{"a":1}']);
  });

  it("keeps the signal of a Request when adding the attempt timeout", async () => {
    const ctrl = new AbortController();
    const { g } = gate(async () => true);
    let seen: AbortSignal | undefined;
    const inner: typeof fetch = async (_input, init) => {
      seen = init?.signal ?? undefined;
      return ok();
    };
    await g.wrap(inner, { attemptTimeoutMs: 60_000 })(new Request("https://example.com/", { signal: ctrl.signal }));
    expect(seen?.aborted).toBe(false);
    ctrl.abort();
    expect(seen?.aborted).toBe(true);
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
