import { describe, expect, it } from "vitest";
import { visibleWithin } from "../src/browser/db-ui.js";

/** A locator stand-in whose element shows after `showsAfterMs`. */
const lateLocator = (showsAfterMs: number) => ({
  waitFor: async (o?: { timeout?: number }) => {
    if ((o?.timeout ?? 0) < showsAfterMs) {
      await new Promise((r) => setTimeout(r, o?.timeout ?? 0));
      throw new Error("Timeout exceeded");
    }
    await new Promise((r) => setTimeout(r, showsAfterMs));
  },
});

describe("visibleWithin", () => {
  it("waits for an element that renders a moment late", async () => {
    expect(await visibleWithin(lateLocator(30), 1000)).toBe(true);
  });

  it("answers false when it does not show in time", async () => {
    expect(await visibleWithin(lateLocator(1000), 20)).toBe(false);
  });
});
