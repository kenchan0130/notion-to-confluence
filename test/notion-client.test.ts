import { describe, expect, it, vi } from "vitest";
import { LogLevel } from "@notionhq/client";
import { quietTypeProbeLogger, retryTransient } from "../src/notion/client.js";

describe("quietTypeProbeLogger", () => {
  it("drops the expected 'is a database, not a page' probe failure", () => {
    const inner = vi.fn();
    quietTypeProbeLogger(inner)(LogLevel.WARN, "request fail", {
      code: "validation_error",
      message: "Provided ID 00000000-0000-0000-0000-000000000000 is a database, not a page. Use the retrieve database API instead.",
    });
    expect(inner).not.toHaveBeenCalled();
  });

  it("passes every other message through", () => {
    const inner = vi.fn();
    quietTypeProbeLogger(inner)(LogLevel.WARN, "request fail", { code: "rate_limited", message: "slow down" });
    quietTypeProbeLogger(inner)(LogLevel.WARN, "request fail", { code: "validation_error", message: "body failed validation" });
    expect(inner).toHaveBeenCalledTimes(2);
  });
});

describe("retryTransient", () => {
  const res = (status: number) => new Response(status === 200 ? "{}" : "<html>bad gateway</html>", { status });
  const opts = { minTimeout: 1, onRetry: () => {} };

  it("retries gateway errors until a response gets through", async () => {
    const inner = vi.fn<typeof fetch>().mockResolvedValueOnce(res(502)).mockResolvedValueOnce(res(504)).mockResolvedValueOnce(res(200));
    const r = await retryTransient(inner, opts)("https://api.example.com/v1/comments");
    expect(r.status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it("returns the last response when the retries run out", async () => {
    const inner = vi.fn<typeof fetch>().mockImplementation(async () => res(502));
    const r = await retryTransient(inner, { ...opts, retries: 2 })("https://api.example.com/v1/comments");
    expect(r.status).toBe(502);
    expect(inner).toHaveBeenCalledTimes(3);
  });

  it("retries a dropped connection", async () => {
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(res(200));
    expect((await retryTransient(inner, opts)("https://api.example.com/v1/pages")).status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("leaves other statuses to the SDK", async () => {
    for (const status of [400, 404, 429, 500, 503]) {
      const inner = vi.fn<typeof fetch>().mockResolvedValue(res(status));
      expect((await retryTransient(inner, opts)("https://api.example.com/v1/pages")).status).toBe(status);
      expect(inner).toHaveBeenCalledTimes(1);
    }
  });

  it("does not retry a request the SDK has aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const inner = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(retryTransient(inner, opts)("https://api.example.com/v1/pages", { signal: ctrl.signal })).rejects.toThrow();
    expect(inner).toHaveBeenCalledTimes(1);
  });
});
