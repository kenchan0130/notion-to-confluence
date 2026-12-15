import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { afterAll, describe, expect, it } from "vitest";
import { DatabaseUi, scrollStep } from "../src/browser/db-ui.js";

describe("scrollStep", () => {
  it("nudges when the last row is short", () => {
    expect(scrollStep(36, 600)).toBe(40);
  });

  it("moves half a view inside a tall row", () => {
    expect(scrollStep(1200, 600)).toBe(300);
  });

  it("stops short of the end of a tall row", () => {
    expect(scrollStep(200, 600)).toBe(160);
  });
});

/** A grid that renders only the rows near the view, a moment after it scrolled. */
const gridHtml = (heights: number[]) => `
<div id="box" style="height:400px;overflow-y:auto"><table role="grid" style="border-spacing:0"><tbody id="body"></tbody></table></div>
<script>
  const heights = ${JSON.stringify(heights)};
  const box = document.getElementById("box"), body = document.getElementById("body");
  const render = () => {
    let y = 0, before = 0, after = 0, html = "";
    heights.forEach((h, i) => {
      if (y + h < box.scrollTop - 50) before += h;
      else if (y > box.scrollTop + box.clientHeight + 50) after += h;
      else html += '<tr data-databases-table-row data-entry-id="e' + i + '" data-row-index="' + i + '"><td style="padding:0;height:' + h + 'px">' + i + '</td></tr>';
      y += h;
    });
    body.innerHTML = '<tr style="height:' + before + 'px"></tr>' + html + '<tr style="height:' + after + 'px"></tr>';
  };
  box.addEventListener("scroll", () => setTimeout(render, 50));
  render();
</script>`;

const browserPath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"]
  .find((p) => p && existsSync(p));

// Skipped where there is no Chrome, or where it may not start (a sandbox).
const browser = browserPath ? await chromium.launch({ executablePath: browserPath }).catch(() => undefined) : undefined;

describe.skipIf(!browser)("scrollGrid", () => {
  afterAll(() => browser?.close());

  it("reaches the rows after one that is much taller than the view", async () => {
    const page = await browser!.newPage();
    await page.setContent(`<iframe id="db" style="width:600px;height:450px"></iframe>`);
    await page.locator("#db").evaluate((f, html) => ((f as HTMLIFrameElement).srcdoc = html), gridHtml([40, 40, 1600, 40, 40, 900, 40]));
    const frame = page.frameLocator("#db");
    await frame.locator("tr[data-entry-id]").first().waitFor();
    // The constructor is private: `open` needs a live site.
    const ui = Object.assign(Object.create(DatabaseUi.prototype) as DatabaseUi, { page, frame });
    const seen = new Set<string>();
    do {
      for (const v of await ui.visibleEntries()) seen.add(v.entryId);
    } while (await ui.scrollGrid());
    expect([...seen]).toEqual(["e0", "e1", "e2", "e3", "e4", "e5", "e6"]);
    await page.close();
  }, 60_000);
});
