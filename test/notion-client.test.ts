import { describe, expect, it, vi } from "vitest";
import { LogLevel } from "@notionhq/client";
import { quietTypeProbeLogger } from "../src/notion/client.js";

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
