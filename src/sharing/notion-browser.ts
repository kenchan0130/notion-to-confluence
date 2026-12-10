import type { Browser, BrowserContext } from "playwright-core";
import type { CredentialStore } from "../auth/credential-store.js";
import { SessionIntegrityError, deleteSession, loadSession, saveSession } from "../auth/session-store.js";
import { launchChromium, type BrowserOptions } from "../browser/backend.js";
import { BrowserRecordSource } from "./records.js";

type StorageState = Exclude<Parameters<Browser["newContext"]>[0], undefined>["storageState"];

/** Key of the stored Notion session, apart from the Confluence one: `storage-state:notion:<host>`. */
export const notionSessionHost = (origin: string) => `notion:${new URL(origin).host}`;

/**
 * Deletes the stored Notion session for the given origin and for the usual Notion hosts (so it
 * is found even when the config cannot be read). Returns the number of entries removed.
 */
export async function forgetNotionSession(store: CredentialStore, origin?: string): Promise<number> {
  const origins = new Set([...(origin ? [origin] : []), "https://app.notion.com", "https://www.notion.so"]);
  let n = 0;
  for (const o of origins) n += await deleteSession(store, notionSessionHost(o));
  return n;
}

/**
 * Opens a visible browser on Notion and waits until the user is logged in there. With a
 * credential store, the session is kept in it (the OS keyring, like `n2c login`'s) and used
 * on the next run, so the login is asked again only when it has expired; it is refreshed after
 * each successful login check. The session is never written to disk or logged. Without a store
 * it lives only in this browser context. The browser is closed by the returned `close`.
 */
export async function openNotionSession(opts: {
  browser: BrowserOptions;
  origin: string;
  store?: CredentialStore;
  dumpDir?: string;
  log: (m: string) => void;
  timeoutMs?: number;
}): Promise<{ source: BrowserRecordSource; close: () => Promise<void> }> {
  const browser = await launchChromium(opts.browser, false);
  const close = () => browser.close().catch(() => undefined);
  try {
    const stored = opts.store ? await loadStored(opts.store, opts.origin, opts.log) : undefined;
    const context = await browser.newContext(stored ? { storageState: stored } : {});
    const page = await context.newPage();
    await page.goto(opts.origin);
    const source = new BrowserRecordSource(page, opts.origin, opts.dumpDir);
    if (stored) {
      // The app still navigates after loading, which can cut a check off: try for a while
      // before calling the session expired.
      let detail = "";
      for (let attempt = 1; attempt <= 5; attempt++) {
        await page.waitForLoadState("load").catch(() => undefined);
        const state = await source.loginState().catch((e: Error) => ({ ok: false, detail: e.message.split("\n")[0] }));
        if (state.ok) {
          opts.log("Notion: using the stored login session; reading records…");
          await store(opts, context, stored);
          return { source, close };
        }
        detail = state.detail ?? "";
        await page.waitForTimeout(2000 * attempt);
      }
      opts.log(`Notion: the stored login session does not work any more (${detail}).`);
    }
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
    opts.log("Notion login detected; reading records…");
    await store(opts, context, stored);
    return { source, close };
  } catch (e) {
    await close();
    throw e;
  }
}

async function loadStored(store: CredentialStore, origin: string, log: (m: string) => void): Promise<StorageState | undefined> {
  try {
    return (await loadSession(store, notionSessionHost(origin))) as StorageState | undefined;
  } catch (e) {
    if (!(e instanceof SessionIntegrityError)) throw e;
    log(`Notion: ignoring the stored login session (${e.message}); log in again.`);
    return undefined;
  }
}

/**
 * Keeps the session for the next run: the Notion cookies only (the login lives in them; local
 * storage is large and not needed), and only when they changed, so a run does not rewrite the
 * keyring needlessly. A failure to store it does not stop this run.
 */
async function store(opts: { origin: string; store?: CredentialStore; log: (m: string) => void }, context: BrowserContext, stored: StorageState | undefined) {
  if (!opts.store) return;
  try {
    const cookies = (await context.cookies()).filter((c) => /(^|\.)notion\.(so|com)$/.test(c.domain.replace(/^\./, "")));
    const state = { cookies, origins: [] };
    if (stored && JSON.stringify(stored) === JSON.stringify(state)) return;
    await saveSession(opts.store, notionSessionHost(opts.origin), state);
    if (!stored) opts.log("Notion: login session stored in the OS keyring for later runs; `n2c logout --notion` deletes it.");
  } catch (e) {
    opts.log(`Notion: could not store the login session (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); you will be asked to log in next time.`);
  }
}
