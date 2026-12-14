import { describe, expect, it } from "vitest";
import { AdaptiveRate } from "../src/util/adaptive-rate.js";

describe("AdaptiveRate", () => {
  it("halves on 429 and creeps back to the maximum", () => {
    const r = new AdaptiveRate(10, 0.5, 1);
    r.observe(429);
    expect(r.perSecond).toBe(5);
    r.observe(429);
    r.observe(429);
    r.observe(429);
    r.observe(429);
    expect(r.perSecond).toBe(0.5);
    for (let i = 0; i < 20; i++) r.observe(200);
    expect(r.perSecond).toBe(10);
    r.observe(503); // server errors are retried by the client; the pace stays
    expect(r.perSecond).toBe(10);
  });

  it("spaces requests by the current pace", async () => {
    let t = 0;
    const slept: number[] = [];
    const r = new AdaptiveRate(4, 0.5, 0.1, () => t, async (ms) => void slept.push(ms));
    await Promise.all([r.wait(), r.wait(), r.wait()]);
    expect(slept).toEqual([250, 500]);
  });

  it("starts the attempt timeout at the request's slot, not while it waits for it", async () => {
    const r = new AdaptiveRate(10); // a slot every 100 ms
    const inner = (async (_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      return new Response("{}");
    }) as typeof fetch;
    const f = r.wrap(inner, { attemptTimeoutMs: 400 });
    // The last waits about 1.1 s for its slot, far past the timeout.
    const res = await Promise.all(Array.from({ length: 12 }, () => f("https://example.com/")));
    expect(res.every((x) => x.status === 200)).toBe(true);
  });

  it("cuts off an attempt that takes longer than the timeout", async () => {
    const r = new AdaptiveRate(10);
    const hang = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    await expect(r.wrap(hang, { attemptTimeoutMs: 20 })("https://example.com/")).rejects.toThrow(/timeout/i);
  });
});
