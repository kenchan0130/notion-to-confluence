import type { APIRequestContext, BrowserContext } from "playwright-core";
import type { CredentialStore } from "../auth/credential-store.js";
import { SessionIntegrityError, loadSession, saveSession } from "../auth/session-store.js";

export class AuthRequiredError extends Error {
  constructor(reason: string) {
    super(`a browser login to Confluence is required (${reason}); run \`n2c login\``);
  }
}

export interface CurrentUser {
  type?: string;
  accountId?: string;
  displayName?: string;
}

/** Playwright storageState object (kept in memory only). */
export type StorageState = Exclude<Parameters<import("playwright-core").Browser["newContext"]>[0], undefined>["storageState"];

export const hostOf = (baseUrl: string) => new URL(baseUrl).host;

/** A real (non-anonymous) user from `/wiki/rest/api/user/current`, or undefined. */
export async function currentUser(req: APIRequestContext, baseUrl: string): Promise<CurrentUser | undefined> {
  const res = await req.get(`${baseUrl}/wiki/rest/api/user/current`, { failOnStatusCode: false });
  if (!res.ok()) return undefined;
  const u = (await res.json().catch(() => undefined)) as CurrentUser | undefined;
  if (!u?.accountId || u.type === "anonymous") return undefined;
  return u;
}

/** Load the stored session for the site, or explain how to create one. */
export async function requireSession(store: CredentialStore, baseUrl: string): Promise<StorageState> {
  try {
    const s = await loadSession(store, hostOf(baseUrl));
    if (!s) throw new AuthRequiredError(`no login session in ${store.kind}`);
    return s as StorageState;
  } catch (e) {
    if (e instanceof SessionIntegrityError) throw new AuthRequiredError(e.message);
    throw e;
  }
}

/** Fail fast when a stored session has expired. */
export async function assertLoggedIn(ctx: BrowserContext, baseUrl: string): Promise<CurrentUser> {
  const u = await currentUser(ctx.request, baseUrl).catch(() => undefined);
  if (!u) throw new AuthRequiredError("the login session has expired");
  return u;
}

/**
 * Interactive login: open a headed browser on the wiki, wait until the user
 * has signed in (SSO / 2FA happen in the browser), then store the session in
 * the credential store. Nothing is written to disk and no value is logged.
 */
export async function interactiveLogin(opts: {
  baseUrl: string;
  store: CredentialStore;
  launch: () => Promise<BrowserContext>;
  log: (m: string) => void;
  timeoutMs?: number;
}): Promise<CurrentUser> {
  const ctx = await opts.launch();
  try {
    const page = await ctx.newPage();
    await page.goto(`${opts.baseUrl}/wiki/`);
    opts.log("Log in to Confluence in the browser window. It closes automatically once the login is detected…");
    const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
    while (Date.now() < deadline) {
      const u = await currentUser(ctx.request, opts.baseUrl).catch(() => undefined);
      if (u) {
        const state = await ctx.storageState(); // object, no path → stays in memory
        await saveSession(opts.store, hostOf(opts.baseUrl), state);
        return u;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error("login timed out");
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
