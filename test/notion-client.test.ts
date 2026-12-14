import { describe, expect, it, vi } from "vitest";
import { APIErrorCode, APIResponseError, LogLevel, RequestTimeoutError, UnknownHTTPResponseError } from "@notionhq/client";
import { isTransientNotionError, quietExpectedErrorsLogger, retryAfterMs, retryTransient } from "../src/notion/client.js";

describe("quietExpectedErrorsLogger", () => {
  it("drops the expected 'is a database, not a page' probe failure", () => {
    const inner = vi.fn();
    quietExpectedErrorsLogger(inner)(LogLevel.WARN, "request fail", {
      code: "validation_error",
      message: "Provided ID 00000000-0000-0000-0000-000000000000 is a database, not a page. Use the retrieve database API instead.",
    });
    expect(inner).not.toHaveBeenCalled();
  });

  it("passes every other message through", () => {
    const inner = vi.fn();
    quietExpectedErrorsLogger(inner)(LogLevel.WARN, "request fail", { code: "rate_limited", message: "slow down" });
    quietExpectedErrorsLogger(inner)(LogLevel.WARN, "request fail", { code: "validation_error", message: "body failed validation" });
    expect(inner).toHaveBeenCalledTimes(2);
  });
});

describe("quietExpectedErrorsLogger with notShared", () => {
  it("drops 'not shared with the integration' only when asked", () => {
    const inner = vi.fn();
    const notFound = { code: "object_not_found", message: "Could not find page with ID: 00000000-0000-0000-0000-000000000000." };
    quietExpectedErrorsLogger(inner, { notShared: true })(LogLevel.WARN, "request fail", notFound);
    expect(inner).not.toHaveBeenCalled();
    quietExpectedErrorsLogger(inner)(LogLevel.WARN, "request fail", notFound);
    quietExpectedErrorsLogger(inner, { notShared: true })(LogLevel.WARN, "request fail", { code: "unauthorized", message: "bad token" });
    // Also what a missing capability gives: kept.
    quietExpectedErrorsLogger(inner, { notShared: true })(LogLevel.WARN, "request fail", { code: "restricted_resource", message: "no access" });
    expect(inner).toHaveBeenCalledTimes(3);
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

  it("leaves a failed connect to the network gate", async () => {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
    const inner = vi.fn<typeof fetch>().mockRejectedValue(err);
    await expect(retryTransient(inner, opts)("https://api.example.com/v1/pages")).rejects.toBe(err);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("retries a dropped connection", async () => {
    const inner = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(res(200));
    expect((await retryTransient(inner, opts)("https://api.example.com/v1/pages")).status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("leaves other statuses to the SDK, and 500 and 503 for GET (the SDK retries those)", async () => {
    for (const status of [400, 404, 429, 500, 503]) {
      const inner = vi.fn<typeof fetch>().mockResolvedValue(res(status));
      expect((await retryTransient(inner, opts)("https://api.example.com/v1/pages")).status).toBe(status);
      expect(inner).toHaveBeenCalledTimes(1);
    }
  });

  it("retries 500 and 503 for POST, which the SDK does not", async () => {
    for (const status of [500, 503]) {
      const inner = vi.fn<typeof fetch>().mockResolvedValueOnce(res(status)).mockResolvedValueOnce(res(200));
      const r = await retryTransient(inner, opts)("https://api.example.com/v1/data_sources/x/query", { method: "POST", body: "{}" });
      expect(r.status).toBe(200);
      expect(inner).toHaveBeenCalledTimes(2);
    }
  });

  it("cuts off an attempt that hangs and tries again", async () => {
    let calls = 0;
    const inner: typeof fetch = (_input, init) => {
      calls++;
      if (calls > 1) return Promise.resolve(res(200));
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    };
    const r = await retryTransient(inner, { ...opts, attemptTimeoutMs: 20 })("https://api.example.com/v1/pages");
    expect(r.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("reports retries through onRetry", async () => {
    const onRetry = vi.fn();
    const inner = vi.fn<typeof fetch>().mockResolvedValueOnce(res(502)).mockResolvedValueOnce(res(200));
    await retryTransient(inner, { minTimeout: 1, onRetry })("https://api.example.com/v1/comments");
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]![0]).toMatch(/GET failed \(transient HTTP 502\)/);
  });

  it("stops when the caller aborts", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const inner = vi.fn<typeof fetch>().mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(retryTransient(inner, opts)("https://api.example.com/v1/pages", { signal: ctrl.signal })).rejects.toThrow();
    expect(inner.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("retryAfterMs", () => {
  const withHeader = (v: string) => new Response(null, { status: 503, headers: { "retry-after": v } });
  it("reads delta-seconds and HTTP dates", () => {
    expect(retryAfterMs(withHeader("3"))).toBe(3000);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(retryAfterMs(withHeader("Thu, 01 Jan 2026 00:00:05 GMT"), now)).toBe(5000);
    expect(retryAfterMs(new Response(null, { status: 503 }))).toBeUndefined();
    expect(retryAfterMs(withHeader("soon"))).toBeUndefined();
  });
});

describe("isTransientNotionError", () => {
  const apiError = (code: string, status: number) =>
    new APIResponseError({ code: code as never, message: code, headers: {} as never, status, rawBodyText: "{}" } as never);
  it("is true for server errors, rate limits, timeouts and non-API failures", () => {
    expect(isTransientNotionError(apiError(APIErrorCode.ServiceUnavailable, 503))).toBe(true);
    expect(isTransientNotionError(apiError(APIErrorCode.RateLimited, 429))).toBe(true);
    expect(isTransientNotionError(new UnknownHTTPResponseError({ status: 502, headers: {} as never, rawBodyText: "<html>" } as never))).toBe(true);
    expect(isTransientNotionError(new RequestTimeoutError())).toBe(true);
    expect(isTransientNotionError(new TypeError("fetch failed"))).toBe(true);
  });
  it("is false for client errors that would fail again", () => {
    expect(isTransientNotionError(apiError(APIErrorCode.ObjectNotFound, 404))).toBe(false);
    expect(isTransientNotionError(apiError(APIErrorCode.ValidationError, 400))).toBe(false);
    expect(isTransientNotionError(apiError(APIErrorCode.RestrictedResource, 403))).toBe(false);
    expect(isTransientNotionError(new UnknownHTTPResponseError({ status: 418, headers: {} as never, rawBodyText: "" } as never))).toBe(false);
  });
});
