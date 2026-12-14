import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandLinkStates } from "../src/link-states.js";

async function spaces(names: string[]) {
  const root = await mkdtemp(join(tmpdir(), "n2c-link-states-"));
  for (const n of names) {
    await mkdir(join(root, n));
    await writeFile(join(root, n, "n2c.state.json"), "{}");
  }
  await mkdir(join(root, "empty"));
  return root;
}

describe("linkStates", () => {
  it("matches the other spaces with a pattern, skipping this space's own file", async () => {
    const root = await spaces(["A", "B", "C"]);
    const got = await expandLinkStates([join(root, "*/n2c.state.json")], join(root, "B", "n2c.state.json"));
    expect(got).toEqual([join(root, "A", "n2c.state.json"), join(root, "C", "n2c.state.json")]);
  });

  it("accepts a pattern that matches nothing yet, and lists a file only once", async () => {
    const root = await spaces(["A"]);
    const empty: string[] = [];
    expect(await expandLinkStates([join(root, "none-*/n2c.state.json")], join(root, "A", "n2c.state.json"), (x) => empty.push(x))).toEqual([]);
    expect(empty).toEqual([join(root, "none-*/n2c.state.json")]);
    const both = await expandLinkStates([join(root, "A", "n2c.state.json"), join(root, "*/n2c.state.json")], join(root, "B.json"));
    expect(both).toEqual([join(root, "A", "n2c.state.json")]);
  });

  it("still refuses a missing plain path and this space's own file named plainly", async () => {
    const root = await spaces(["A"]);
    await expect(expandLinkStates([join(root, "B", "n2c.state.json")], join(root, "x.json"))).rejects.toThrow(/does not exist/);
    await expect(expandLinkStates([join(root, "A", "n2c.state.json")], join(root, "A", "n2c.state.json"))).rejects.toThrow(/own state file/);
  });
});
