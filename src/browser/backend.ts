import { spawn, type ChildProcess } from "node:child_process";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { DB_IFRAME, GRID } from "./selectors.js";
import type { StorageState } from "./auth.js";

export interface BrowserOptions {
  backend: "auto" | "chromium" | "lightpanda";
  headless: boolean;
  /** Playwright channel for the locally installed browser (no download). */
  chromeChannel: string;
  executablePath?: string;
  lightpanda?: { endpoint?: string; binaryPath?: string; basePort?: number };
}

export interface Worker {
  page: Page;
  context: BrowserContext;
  close(): Promise<void>;
}

export interface BrowserBackend {
  readonly name: "chromium" | "lightpanda";
  openWorker(): Promise<Worker>;
  close(): Promise<void>;
}

const originOf = (u: string) => new URL(u).origin;

async function grantClipboard(ctx: BrowserContext, baseUrl: string) {
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: originOf(baseUrl) }).catch(() => undefined);
}

/** Launch arguments that keep SSO providers from refusing an automated browser at login. */
export const LOGIN_ARGS = ["--disable-blink-features=AutomationControlled"];

export function launchChromium(o: BrowserOptions, headless = o.headless): Promise<Browser> {
  return chromium.launch({
    headless,
    ...(o.executablePath ? { executablePath: o.executablePath } : { channel: o.chromeChannel }),
    args: LOGIN_ARGS,
  });
}

/** Locally installed Chrome/Chromium, one browser process, one context per worker. */
export class ChromiumBackend implements BrowserBackend {
  readonly name = "chromium" as const;
  private browser?: Promise<Browser>;

  constructor(
    private readonly o: BrowserOptions,
    private readonly baseUrl: string,
    private readonly state: StorageState,
  ) {}

  async openWorker(): Promise<Worker> {
    this.browser ??= launchChromium(this.o);
    const b = await this.browser;
    const context = await b.newContext({ storageState: this.state, viewport: { width: 1600, height: 1000 } });
    await grantClipboard(context, this.baseUrl);
    const page = await context.newPage();
    return { page, context, close: () => context.close() };
  }

  async close() {
    if (this.browser) await (await this.browser).close().catch(() => undefined);
  }
}

/**
 * Lightpanda over CDP. Lightpanda allows one context and one page per
 * connection, so every worker gets its own connection (and, when we spawn the
 * binary ourselves, its own process — which also isolates the clipboard).
 */
export class LightpandaBackend implements BrowserBackend {
  readonly name = "lightpanda" as const;
  private readonly procs: ChildProcess[] = [];
  private nextPort: number;

  constructor(
    private readonly o: BrowserOptions,
    private readonly baseUrl: string,
    private readonly state: StorageState,
  ) {
    this.nextPort = o.lightpanda?.basePort ?? 9322;
  }

  private async endpoint(): Promise<string> {
    const lp = this.o.lightpanda ?? {};
    if (lp.endpoint) return lp.endpoint;
    if (!lp.binaryPath) throw new Error("lightpanda: set browser.lightpanda.endpoint or binaryPath");
    const port = this.nextPort++;
    const proc = spawn(lp.binaryPath, ["serve", "--host", "127.0.0.1", "--port", String(port)], { stdio: "ignore" });
    this.procs.push(proc);
    // Give the CDP server a moment to listen.
    for (let i = 0; i < 50; i++) {
      const ok = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok).catch(() => false);
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return `ws://127.0.0.1:${port}`;
  }

  async openWorker(): Promise<Worker> {
    const browser = await chromium.connectOverCDP(await this.endpoint());
    let context: BrowserContext;
    try {
      context = await browser.newContext({ storageState: this.state });
    } catch {
      // Some CDP servers expose only the default context.
      context = browser.contexts()[0] ?? (await browser.newContext());
      const cookies = (this.state as { cookies?: Parameters<BrowserContext["addCookies"]>[0] } | undefined)?.cookies ?? [];
      await context.addCookies(cookies);
    }
    await grantClipboard(context, this.baseUrl);
    const page = context.pages()[0] ?? (await context.newPage());
    return { page, context, close: () => browser.close().catch(() => undefined) };
  }

  async close() {
    for (const p of this.procs) p.kill();
  }
}

export interface ProbeResult {
  ok: boolean;
  reason?: string;
}

/**
 * Self-check that a backend can drive the database UI: the iframe loads, the
 * grid renders, and a paste event can be built (pasting needs no system clipboard).
 */
export async function probeBackend(backend: BrowserBackend, databaseUrl: string, timeoutMs = 45_000): Promise<ProbeResult> {
  let w: Worker | undefined;
  try {
    w = await backend.openWorker();
    await w.page.goto(databaseUrl, { timeout: timeoutMs });
    const frameEl = await w.page.waitForSelector(DB_IFRAME, { state: "attached", timeout: timeoutMs });
    const frame = await frameEl.contentFrame();
    if (!frame) return { ok: false, reason: "the database iframe did not load" };
    await frame.waitForSelector(GRID.grid, { timeout: timeoutMs }).catch(() => {
      throw new Error(`grid (${GRID.grid}) not found`);
    });
    const paste = await frame.evaluate(() => {
      try {
        const dt = new DataTransfer();
        dt.setData("text/html", "<table><tr><td>n2c-probe</td></tr></table>");
        return new ClipboardEvent("paste", { clipboardData: dt }).clipboardData?.getData("text/html") ? "ok" : "no clipboardData";
      } catch (e) {
        return String(e);
      }
    });
    if (paste !== "ok") return { ok: false, reason: `cannot build a paste event: ${paste}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  } finally {
    await w?.close().catch(() => undefined);
  }
}

/**
 * Pick a backend. With "auto", try Lightpanda when it is configured and fall
 * back to Chromium if the probe fails (logging why).
 */
export async function selectBackend(input: {
  options: BrowserOptions;
  baseUrl: string;
  state: StorageState;
  probeUrl?: string;
  log: (m: string) => void;
}): Promise<BrowserBackend> {
  const { options: o, baseUrl, state, probeUrl, log } = input;
  const chromiumBackend = () => new ChromiumBackend(o, baseUrl, state);
  if (o.backend === "chromium") return chromiumBackend();
  const lpConfigured = !!(o.lightpanda?.endpoint || o.lightpanda?.binaryPath);
  if (o.backend === "lightpanda" || (o.backend === "auto" && lpConfigured)) {
    const lp = new LightpandaBackend(o, baseUrl, state);
    if (!probeUrl) return lp;
    const r = await probeBackend(lp, probeUrl);
    if (r.ok) {
      log("browser: using lightpanda");
      return lp;
    }
    await lp.close();
    if (o.backend === "lightpanda") throw new Error(`lightpanda cannot drive the database UI: ${r.reason}`);
    log(`browser: lightpanda unusable, falling back to chromium (${r.reason})`);
  }
  return chromiumBackend();
}
