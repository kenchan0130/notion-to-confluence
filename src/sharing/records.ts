import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import pThrottle from "p-throttle";
import { normalizeNotionId } from "../notion/ids.js";

/**
 * Notion records read through the internal API the Notion web app itself uses. The public API
 * does not expose sharing, so this is the only source. Everything here runs in the user's own
 * logged-in browser page: requests are made by the page (same origin, its own cookies), and n2c
 * never reads cookies or tokens.
 *
 * TODO(verify) — none of this has been run against Notion yet. Check, with `--dump`:
 *  - the endpoint `POST /api/v3/syncRecordValues` and its body
 *    `{ requests: [{ pointer: { table, id }, version: -1 }] }`;
 *  - the response shape `{ recordMap: { <table>: { <id>: { value, role } } } }`, where newer
 *    responses nest the record once more (`value.value`); both are accepted below;
 *  - whether a header such as `notion-client-version` or `x-notion-active-user-header` is required
 *    (multiple accounts logged in);
 *  - the logged-in check `POST /api/v3/getSpaces` returning 200.
 */

export type RecordTable = "block" | "collection" | "collection_view" | "space" | "team" | "notion_user";

export interface RecordPointer {
  table: RecordTable;
  id: string;
}

export interface NotionRecord extends RecordPointer {
  value: Record<string, unknown>;
}

/** Fetches records by pointer. Missing or inaccessible records are simply absent. */
export interface RecordSource {
  fetch(pointers: RecordPointer[]): Promise<NotionRecord[]>;
}

/** The record values of a raw `recordMap` (both the flat and the nested shape). */
export function recordsFromResponse(raw: unknown): NotionRecord[] {
  const map = (raw as { recordMap?: Record<string, Record<string, unknown>> } | undefined)?.recordMap ?? {};
  const out: NotionRecord[] = [];
  for (const [table, byId] of Object.entries(map)) {
    if (!byId || typeof byId !== "object") continue;
    for (const [id, rec] of Object.entries(byId)) {
      const outer = (rec as { value?: unknown } | undefined)?.value as Record<string, unknown> | undefined;
      // Newer responses: { value: { value: {...}, role } }. Older: { value: {...}, role }.
      const value = (outer && typeof outer.value === "object" && outer.value !== null && !("id" in outer) ? outer.value : outer) as
        | Record<string, unknown>
        | undefined;
      if (value) out.push({ table: table as RecordTable, id: normalizeNotionId(id), value });
    }
  }
  return out;
}

const CHUNK = 100;

/**
 * Reads records through the page's own `fetch`, so the request carries the page's session.
 * `dumpDir`: every response is also written there as-is, to fix the parser from real samples.
 */
export class BrowserRecordSource implements RecordSource {
  private n = 0;
  private readonly throttled: (body: unknown) => Promise<unknown>;

  constructor(
    private readonly page: Page,
    private origin: string,
    private readonly dumpDir?: string,
    requestsPerSecond = 3,
  ) {
    this.throttled = pThrottle({ limit: requestsPerSecond, interval: 1000 })((body: unknown) => this.post("/api/v3/syncRecordValues", body));
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    // Right after the login the Notion app still navigates (to the workspace, between hosts),
    // which destroys the page's context under a running evaluate: wait for it and try again.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.postOnce(path, body);
      } catch (e) {
        if (attempt >= 5 || !isNavigationError(e)) throw e;
        await this.page.waitForLoadState("load").catch(() => undefined);
        await this.page.waitForTimeout(1000 * attempt);
        this.origin = notionOrigin(this.page.url()) ?? this.origin;
      }
    }
  }

  private async postOnce(path: string, body: unknown): Promise<unknown> {
    const r = await this.page.evaluate(
      async ({ url, body }) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          credentials: "include",
        });
        return { status: res.status, json: (await res.json().catch(() => null)) as unknown };
      },
      { url: `${this.origin}${path}`, body },
    );
    if (r.status !== 200) throw new Error(`Notion ${path} answered ${r.status}`);
    return r.json;
  }

  /**
   * Sends a transaction the way the web app does (`n2c connect`), as the logged-in user.
   * The endpoint and body were recorded from the app (2026-12-12).
   */
  async saveTransactions(body: unknown): Promise<void> {
    await this.post("/api/v3/saveTransactionsFanout", body);
  }

  /** The logged-in Notion user's id (the one `notion_user` record `loadUserContent` returns). */
  async currentUserId(): Promise<string> {
    const json = (await this.post("/api/v3/loadUserContent", {})) as { recordMap?: { notion_user?: Record<string, unknown> } } | null;
    const ids = Object.keys(json?.recordMap?.notion_user ?? {});
    if (ids.length !== 1) throw new Error(`cannot tell the logged-in Notion user (${ids.length} users in the answer)`);
    return normalizeNotionId(ids[0]!);
  }

  async fetch(pointers: RecordPointer[]): Promise<NotionRecord[]> {
    const out: NotionRecord[] = [];
    for (let i = 0; i < pointers.length; i += CHUNK) {
      const body = { requests: pointers.slice(i, i + CHUNK).map((pointer) => ({ pointer, version: -1 })) };
      const json = await this.throttled(body);
      if (this.dumpDir) {
        await mkdir(this.dumpDir, { recursive: true });
        await writeFile(join(this.dumpDir, `${String(++this.n).padStart(4, "0")}.json`), JSON.stringify({ request: body, response: json }, null, 2));
      }
      out.push(...recordsFromResponse(json));
    }
    return out;
  }

  /**
   * Whether the page is logged in to Notion, and if not, why it looks so (for the waiting log).
   * Two session endpoints are tried, as either may be retired.
   */
  async loginState(): Promise<{ ok: boolean; detail: string }> {
    const where = (() => {
      try {
        const u = new URL(this.page.url());
        return `${u.host}${u.pathname}`;
      } catch {
        return "(no page)";
      }
    })();
    // Notion serves the app from more than one host (www.notion.so, app.notion.com); the
    // requests go to whichever one the window ended up on, as the app's own requests do.
    const here = notionOrigin(this.page.url());
    if (!here) return { ok: false, detail: `the window is on ${where}, not on Notion` };
    this.origin = here;
    const answers: string[] = [];
    for (const path of ["/api/v3/getSpaces", "/api/v3/loadUserContent"]) {
      // A logged-out session might still get a 200 with nothing in it: data is required.
      const ok = await this.post(path, {}).then(
        (json) => {
          if (json && typeof json === "object" && Object.keys(json).length) return true;
          answers.push(`${path.split("/").pop()}: empty answer`);
          return false;
        },
        (e: Error) => (answers.push(`${path.split("/").pop()}: ${e.message.replace(/^Notion \S+ /, "")}`), false),
      );
      if (ok) return { ok: true, detail: "" };
    }
    return { ok: false, detail: `the window is on ${where}; ${answers.join(", ")}` };
  }
}

/** Serves records from a directory written by `--dump`, without contacting Notion. */
export class DumpRecordSource implements RecordSource {
  private constructor(private readonly records: Map<string, NotionRecord>) {}

  static async load(dir: string): Promise<DumpRecordSource> {
    const records = new Map<string, NotionRecord>();
    for (const f of (await readdir(dir)).filter((x) => x.endsWith(".json")).sort()) {
      const { response } = JSON.parse(await readFile(join(dir, f), "utf8")) as { response: unknown };
      for (const r of recordsFromResponse(response)) records.set(`${r.table}:${r.id}`, r);
    }
    return new DumpRecordSource(records);
  }

  async fetch(pointers: RecordPointer[]): Promise<NotionRecord[]> {
    return pointers.map((p) => this.records.get(`${p.table}:${normalizeNotionId(p.id)}`)).filter((r): r is NotionRecord => !!r);
  }
}

/** Playwright's errors for an evaluate cut off by a navigation of the page. */
export function isNavigationError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /Execution context was destroyed|Cannot find context with specified id|because of a navigation/i.test(m);
}

/** The origin of a Notion app URL (a host under notion.so or notion.com), or undefined. */
export function notionOrigin(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /(^|\.)notion\.(so|com)$/.test(u.hostname) ? u.origin : undefined;
  } catch {
    return undefined;
  }
}
