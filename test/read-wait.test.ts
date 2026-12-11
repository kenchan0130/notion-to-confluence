import { HTTPError } from "ky";
import { describe, expect, it } from "vitest";
import { waitWhileNotFound } from "../src/db/migrator.js";

const httpError = (status: number) => {
  const request = new Request("https://example.com/wiki/api/v2/databases/1/fields");
  return new HTTPError(new Response("", { status }), request, {} as never);
};

/** A read that fails with the given errors, then succeeds. */
const reads = (...errors: unknown[]) => {
  let n = 0;
  const read = async () => {
    const e = errors[n++];
    if (e) throw e;
  };
  return { read, calls: () => n };
};

describe("waitWhileNotFound", () => {
  it("returns at once when the read works", async () => {
    const r = reads();
    expect(await waitWhileNotFound(r.read, { timeoutMs: 1000, intervalMs: 1 })).toBe(false);
    expect(r.calls()).toBe(1);
  });

  it("retries while the read answers 404, says so once, and reports that it waited", async () => {
    const r = reads(httpError(404), httpError(404));
    const told: number[] = [];
    expect(await waitWhileNotFound(r.read, { timeoutMs: 1000, intervalMs: 1, onWait: (s) => told.push(s) })).toBe(true);
    expect(r.calls()).toBe(3);
    expect(told).toEqual([1]);
  });

  it("throws the 404 once the time is up", async () => {
    const r = reads(...Array.from({ length: 1000 }, () => httpError(404)));
    await expect(waitWhileNotFound(r.read, { timeoutMs: 20, intervalMs: 5 })).rejects.toBeInstanceOf(HTTPError);
  });

  it("does not wait on other errors and leaves them to the steps after it", async () => {
    const r = reads(httpError(502));
    expect(await waitWhileNotFound(r.read, { timeoutMs: 1000, intervalMs: 1 })).toBe(false);
    expect(r.calls()).toBe(1);
  });
});
