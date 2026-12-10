import type { Browser, BrowserContext } from "playwright-core";
import type { CredentialStore } from "../auth/credential-store.js";
import { SessionIntegrityError, deleteSession, loadSession, saveSession } from "../auth/session-store.js";
import { launchChromium, type BrowserOptions } from "../browser/backend.js";
import { BrowserRecordSource } from "./records.js";

type StorageState = Exclude<Parameters<Browser["newContext"]>[0], undefined>["storageState"];

/** Key of the stored Notion session, apart from the Confluence one: `storage-state:notion:<host>`. */
export const notionSessionHost = (origin: string) => `notion:${new URL(origin).host}`;

/** Deletes the stored Notion session. Returns the number of entries removed. */
export function forgetNotionSession(store: CredentialStore, origin: string): Promise<number> {
  return deleteSession(store, notionSessionHost(origin));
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
      // Let the app settle on its page before the first check.
      await page.waitForLoadState("load").catch(() => undefined);
      const state = await source.loginState().catch(() => ({ ok: false }));
      if (state.ok) {
        opts.log("Notion: using the stored login session; reading records…");
        await store(opts, context);
        return { source, close };
      }
      opts.log("Notion: the stored login session has expired.");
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
    await store(opts, context);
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

/** Keeps the session for the next run. A failure to store it does not stop this run. */
async function store(opts: { origin: string; store?: CredentialStore; log: (m: string) => void }, context: BrowserContext) {
  if (!opts.store) return;
  try {
    await saveSession(opts.store, notionSessionHost(opts.origin), await context.storageState());
  } catch (e) {
    opts.log(`Notion: could not store the login session (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); you will be asked to log in next time.`);
  }
}
