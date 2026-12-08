import { launchChromium, type BrowserOptions } from "../browser/backend.js";
import { BrowserRecordSource } from "./records.js";

/**
 * Opens a visible browser on Notion and waits until the user has logged in there. The session
 * lives only in this browser context: it is not stored, read or logged, and the browser is closed
 * by the returned `close`.
 */
export async function openNotionSession(opts: {
  browser: BrowserOptions;
  origin: string;
  dumpDir?: string;
  log: (m: string) => void;
  timeoutMs?: number;
}): Promise<{ source: BrowserRecordSource; close: () => Promise<void> }> {
  const browser = await launchChromium(opts.browser, false);
  const close = () => browser.close().catch(() => undefined);
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(opts.origin);
    const source = new BrowserRecordSource(page, opts.origin, opts.dumpDir);
    opts.log("Log in to Notion in the browser window (the workspace being migrated). Waiting for the login…");
    const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
    let lastLog = Date.now();
    for (;;) {
      const state = await source.loginState().catch((e: Error) => ({ ok: false, detail: e.message.split("\n")[0] }));
      if (state.ok) break;
      if (Date.now() > deadline) throw new Error(`Notion login timed out (${state.detail})`);
      if (Date.now() - lastLog >= 30_000) {
        opts.log(`  still waiting for the Notion login: ${state.detail}`);
        lastLog = Date.now();
      }
      await page.waitForTimeout(3000);
    }
    opts.log("Notion login detected; reading sharing settings…");
    return { source, close };
  } catch (e) {
    await close();
    throw e;
  }
}
