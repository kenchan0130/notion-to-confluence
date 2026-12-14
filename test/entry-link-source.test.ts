import { describe, expect, it } from "vitest";
import { matchSourceOption, sameTitle, sourceQueries } from "../src/browser/entry-link-source.js";
import { waitForSourceOption } from "../src/browser/db-ui.js";

describe("sourceQueries", () => {
  it("tries the title, then shorter queries, then the recent list", () => {
    expect(sourceQueries("QA会議（開催回）")).toEqual(["QA会議（開催回）", "QA会議(開催回)", "QA会議", "QA", ""]);
  });

  it("does not repeat a query", () => {
    expect(sourceQueries("Tasks")).toEqual(["Tasks", ""]);
    expect(sourceQueries("Tasks Archive")).toEqual(["Tasks Archive", "Tasks", ""]);
  });

  it("skips empty prefixes", () => {
    expect(sourceQueries("【議事録】")).toEqual(["【議事録】", ""]);
  });
});

describe("matchSourceOption", () => {
  it("picks the option named like the title", () => {
    expect(matchSourceOption(["Tasks Archive", "Tasks"], "Tasks")).toEqual({ index: 1 });
  });

  it("accepts the space name after the title when only one option starts with it", () => {
    expect(matchSourceOption(["Notes", "Tasks  Team space"], "Tasks")).toEqual({ index: 1 });
  });

  it("does not take a longer title for the title", () => {
    expect(matchSourceOption(["TasksArchive"], "Tasks")).toBeUndefined();
  });

  it("reports several matches instead of guessing", () => {
    expect(matchSourceOption(["Tasks Team A", "Tasks Team B"], "Tasks")).toEqual({ ambiguous: 2 });
  });

  it("matches full-width and half-width forms alike", () => {
    expect(matchSourceOption(["QA会議(開催回)"], "QA会議（開催回）")).toEqual({ index: 0 });
  });
});

describe("waitForSourceOption", () => {
  it("waits for the search results to show the title", async () => {
    let reads = 0;
    const options = { allInnerTexts: async () => (++reads < 3 ? ["Recent page"] : ["Recent page", "Tasks"]) };
    expect(await waitForSourceOption(options, "Tasks", 2000)).toEqual({ index: 1 });
  });

  it("gives up when the title does not show in time", async () => {
    const options = { allInnerTexts: async () => ["Recent page"] };
    expect(await waitForSourceOption(options, "Tasks", 50)).toBeUndefined();
  });
});

describe("sameTitle", () => {
  it("accepts the title in either width and rejects a longer one", () => {
    expect(sameTitle(" QA会議(開催回) ", "QA会議（開催回）")).toBe(true);
    expect(sameTitle("Tasks Archive", "Tasks")).toBe(false);
    expect(sameTitle("", "Tasks")).toBe(false);
  });
});

describe("waitForSourceOption with a list still updating", () => {
  it("waits past several matches for the one named like the title", async () => {
    let reads = 0;
    const options = { allInnerTexts: async () => (++reads < 3 ? ["Tasks Team A", "Tasks Team B"] : ["Tasks Team A", "Tasks"]) };
    expect(await waitForSourceOption(options, "Tasks", 2000)).toEqual({ index: 1 });
  });

  it("reports several matches when they stay", async () => {
    const options = { allInnerTexts: async () => ["Tasks Team A", "Tasks Team B"] };
    expect(await waitForSourceOption(options, "Tasks", 50)).toEqual({ ambiguous: 2 });
  });
});
