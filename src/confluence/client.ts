import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createV1Client,
  createV2Client,
  isApiError,
  isNotFoundError,
  isRateLimitError,
  isSchemaMismatchError,
  type V1Client,
  type V2Client,
} from "confluence.js";
import ky, { HTTPError, type KyInstance } from "ky";
import pRetry from "p-retry";
import { NetworkGate } from "../util/network-gate.js";
import { AdaptiveRate } from "../util/adaptive-rate.js";
import type { AdfDoc } from "../convert/adf.js";

export interface ConfluencePage {
  id: string;
  title: string;
  spaceId: string;
  parentId?: string;
  version: { number: number };
  _links?: { webui?: string; base?: string };
}

export interface ConfluenceAttachment {
  id: string;
  title: string;
  /** Media Services file id, needed for ADF `media` nodes. */
  fileId: string;
  downloadLink?: string;
}

export interface RestrictionSet {
  /** `users` are Atlassian accountIds, `groups` are group ids. */
  read?: { users: string[]; groups: string[] };
  update?: { users: string[]; groups: string[] };
}

export interface ConfluenceClientOptions {
  requestsPerSecond?: number;
  /** Longest pause for the site to answer again after a connection failure (see NetworkGate). */
  networkMaxWaitMs?: number;
  /** Replaces the reachability check of the network gate (tests). */
  networkProbe?: () => Promise<boolean>;
  /** Injected for tests. */
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

/** HTTP status of a failed request from either confluence.js or ky, if any. */
export function errorStatus(e: unknown): number | undefined {
  if (isApiError(e)) return e.status;
  if (e instanceof HTTPError) return e.response.status;
  return undefined;
}

/** Response body of a failed request as text (for matching error messages). */
export function errorBodyText(e: unknown): string {
  if (isApiError(e)) return typeof e.body === "string" ? e.body : JSON.stringify(e.body ?? "");
  return e instanceof Error ? e.message : String(e);
}

export const isNotFound = (e: unknown): boolean => isNotFoundError(e) || errorStatus(e) === 404;

const asNumber = (id: string): number => {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) throw new Error(`not a numeric Confluence id: ${id}`);
  return n;
};

function required<T>(v: T | null | undefined, what: string): T {
  if (v === undefined || v === null) throw new Error(`Confluence response is missing ${what}`);
  return v;
}

function toPage(p: {
  id?: string;
  title?: string;
  spaceId?: string;
  parentId?: string | null;
  version?: { number?: number } | null;
  _links?: { webui?: string; base?: string } | null;
}): ConfluencePage {
  return {
    id: required(p.id, "page id"),
    title: p.title ?? "",
    spaceId: p.spaceId ?? "",
    parentId: p.parentId ?? undefined,
    version: { number: required(p.version?.number, "page version") },
    _links: p._links ?? undefined,
  };
}

/**
 * Confluence Cloud REST client.
 *
 * - Endpoints covered by `confluence.js` (pages, properties, databases, attachments,
 *   restrictions, comments, spaces) go through it.
 * - Database fields / entries / permissions have no confluence.js wrapper and use `ky`.
 *
 * Every HTTP attempt passes through one shared `p-throttle` gate. 429s are retried
 * honoring Retry-After: by `p-retry` for confluence.js (which never retries 429 itself)
 * and by ky's built-in retry for the ky calls.
 */
export class ConfluenceClient {
  private readonly v1: V1Client;
  private readonly v2: V2Client;
  private readonly v2Once: V2Client;
  readonly rate: AdaptiveRate;
  private readonly http: KyInstance;
  private readonly log: (msg: string) => void;

  constructor(
    readonly baseUrl: string,
    email: string,
    apiToken: string,
    opts: ConfluenceClientOptions = {},
  ) {
    this.log = opts.log ?? ((m) => console.error(m));
    // Up to requestsPerSecond, slowed down while Confluence answers 429 (see AdaptiveRate).
    this.rate = new AdaptiveRate(opts.requestsPerSecond ?? 10);
    // While the site cannot be reached, every request waits for it instead of failing.
    const gate = new NetworkGate({
      probeUrl: `${baseUrl}/wiki/`,
      name: "Confluence",
      maxWaitMs: opts.networkMaxWaitMs ?? 30 * 60_000,
      log: this.log,
      ...(opts.networkProbe ? { probe: opts.networkProbe } : {}),
    });
    const rated = this.rate.wrap(opts.fetch ?? fetch);
    // confluence.js does not retry an HTTP/2 stream error (seen in outages of a few seconds); ky
    // (below) retries network errors itself.
    const throttledFetch = gate.wrap(rated, { resendBroken: true });
    const config = {
      host: baseUrl,
      auth: { type: "basic" as const, email, apiToken },
      fetch: throttledFetch as (url: string, init: RequestInit) => Promise<Response>,
      // Network errors and 502/503/504 only; 429 is handled by `call` below.
      retry: { maxAttempts: 4, initialDelayMs: 1000, backoffFactor: 2 },
      onSchemaMismatch: (report: { endpoint: string; issues: Array<{ path: string; expected: string; received: string }> }) =>
        this.log(
          `warning: Confluence response for ${report.endpoint} does not match the confluence.js schema ` +
            `(${report.issues.map((i) => `${i.path}: expected ${i.expected}, got ${i.received}`).join("; ")}). ` +
            "The API may have changed; results are used as returned.",
        ),
    };
    this.v1 = createV1Client(config);
    this.v2 = createV2Client(config);
    // Creating a comment or a database is not idempotent: a retry after a gateway error or a lost
    // response can make a second one. Those calls go through a client that does not retry.
    this.v2Once = createV2Client({ ...config, retry: { maxAttempts: 1 } });
    this.http = ky.create({
      baseUrl,
      // The per-attempt timeout starts at the request's slot: it runs neither while the gate waits
      // for the network nor while the request waits for its turn.
      fetch: gate.wrap(this.rate.wrap(opts.fetch ?? fetch, { attemptTimeoutMs: 60_000 })),
      headers: { Authorization: `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`, Accept: "application/json" },
      retry: {
        limit: 8,
        methods: ["get", "put", "post", "delete"],
        statusCodes: [429, 502, 503, 504],
        afterStatusCodes: [429, 503],
        maxRetryAfter: 120_000,
      },
      timeout: false,
    });
  }

  /** Runs a confluence.js call, retrying 429 responses after the advised delay. */
  private async call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await pRetry(fn, {
        retries: 8,
        minTimeout: 500,
        shouldRetry: ({ error }) => isRateLimitError(error),
        onFailedAttempt: async ({ error }) => {
          if (isRateLimitError(error)) await sleep(Math.min(error.retryAfterMs ?? 5000, 120_000));
        },
      });
    } catch (e) {
      if (isSchemaMismatchError(e)) {
        throw new Error(`${what}: the Confluence response did not match the expected schema (${(e as Error).message})`, { cause: e });
      }
      throw e;
    }
  }

  /** Web URL for a page id (stable form, independent of title). */
  pageUrl(pageId: string): string {
    return `${this.baseUrl}/wiki/pages/viewpage.action?pageId=${pageId}`;
  }

  // ---- pages (v2) ----

  async createPage(input: { spaceId: string; parentId?: string; title: string; adf: AdfDoc }): Promise<ConfluencePage> {
    const p = await this.call("create page", () =>
      this.v2.page.createPage({
        body: {
          spaceId: input.spaceId,
          status: "current",
          title: input.title,
          ...(input.parentId ? { parentId: input.parentId } : {}),
          body: { representation: "atlas_doc_format", value: JSON.stringify(input.adf) },
        },
      }),
    );
    return toPage(p);
  }

  async getPage(id: string): Promise<ConfluencePage> {
    return toPage(await this.call("get page", () => this.v2.page.getPageById({ id: asNumber(id) })));
  }

  /** `version` must be the current version + 1. */
  async updatePage(input: { id: string; title: string; adf: AdfDoc; version: number; message?: string }): Promise<ConfluencePage> {
    const p = await this.call("update page", () =>
      this.v2.page.updatePage({
        id: asNumber(input.id),
        body: {
          id: input.id,
          status: "current",
          title: input.title,
          body: { representation: "atlas_doc_format", value: JSON.stringify(input.adf) },
          version: { number: input.version, message: input.message ?? "notion-to-confluence" },
        },
      }),
    );
    return toPage(p);
  }

  async createFooterComment(pageId: string, adf: AdfDoc): Promise<void> {
    await this.call("create footer comment", () =>
      this.v2Once.comment.createFooterComment({ pageId, body: { representation: "atlas_doc_format", value: JSON.stringify(adf) } }),
    );
  }

  // ---- content properties (v2) ----

  async setPageProperty(pageId: string, key: string, value: unknown): Promise<void> {
    const id = asNumber(pageId);
    const existing = await this.call("get page property", () => this.v2.contentProperties.getPageContentProperties({ pageId: id, key }));
    const hit = existing.results?.[0];
    if (hit?.id) {
      const propertyId = asNumber(hit.id);
      const next = (hit.version?.number ?? 0) + 1;
      await this.call("update page property", () =>
        this.v2.contentProperties.updatePagePropertyById({ pageId: id, propertyId, key, value, version: { number: next } }),
      );
    } else {
      await this.call("create page property", () => this.v2.contentProperties.createPageProperty({ pageId: id, key, value }));
    }
  }

  async setDatabaseProperty(databaseId: string, key: string, value: unknown): Promise<void> {
    const id = asNumber(databaseId);
    const existing = await this.call("get database property", () => this.v2.contentProperties.getDatabaseContentProperties({ id, key }));
    const hit = existing.results?.[0];
    if (hit?.id) {
      const propertyId = asNumber(hit.id);
      const next = (hit.version?.number ?? 0) + 1;
      await this.call("update database property", () =>
        this.v2.contentProperties.updateDatabasePropertyById({ databaseId: id, propertyId, key, value, version: { number: next } }),
      );
    } else {
      await this.call("create database property", () => this.v2.contentProperties.createDatabaseProperty({ id, key, value }));
    }
  }

  // ---- attachments (v1: v2 has no upload endpoint) ----

  async uploadAttachment(pageId: string, filePath: string, fileName = basename(filePath)): Promise<ConfluenceAttachment> {
    const content = await readFile(filePath);
    // PUT = create, or add a new version of an attachment with the same file name.
    const res = await this.call("upload attachment", () =>
      this.v1.contentAttachments.createOrUpdateAttachments({ id: pageId, attachments: { filename: fileName, content, minorEdit: true } }),
    );
    const a = res.results?.[0] as
      | { id?: string; title?: string; extensions?: Record<string, unknown> | null; _links?: { download?: string } | null }
      | undefined;
    const fileId = a?.extensions?.["fileId"];
    if (!a?.id || typeof fileId !== "string") throw new Error(`attachment upload returned no fileId: ${fileName}`);
    return { id: a.id, title: a.title ?? fileName, fileId, downloadLink: a._links?.download ?? undefined };
  }

  private selfId?: Promise<string>;

  /** accountId of the account the API token belongs to. */
  currentAccountId(): Promise<string> {
    this.selfId ??= this.http
      .get("wiki/rest/api/user/current")
      .json<{ accountId?: string }>()
      .then((u) => {
        if (!u.accountId) throw new Error("could not determine the migration account's accountId");
        return u.accountId;
      });
    return this.selfId;
  }

  /**
   * Id of the Confluence group with this name (names compare without regard to case), or
   * undefined when there is none. Searched with the group picker, which matches parts of names,
   * so only an exact match counts; `/group/by-name` found no group at all on a live site, while
   * the picker answered `{ results: [{ id, name }] }` (2026-12-14). A name the picker rejects
   * (400) counts as no such group, so that every missing name is reported together.
   */
  async groupIdByName(name: string): Promise<string | undefined> {
    const want = name.toLowerCase();
    const seen = new Set<string>();
    for (let start = 0; ; ) {
      let page: { results?: Array<{ id?: string; name?: string }> };
      try {
        page = await this.call(`look up group "${name}"`, () =>
          this.http.get("wiki/rest/api/group/picker", { searchParams: { query: name, start, limit: 200 } }).json<{ results?: Array<{ id?: string; name?: string }> }>(),
        );
      } catch (e) {
        const status = errorStatus(e);
        if (status === 400 || status === 404) return undefined;
        throw new Error(`could not look up the Confluence group "${name}"${status ? ` (HTTP ${status})` : ""}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, { cause: e });
      }
      const results = page.results ?? [];
      const hit = results.find((g) => g.name?.toLowerCase() === want);
      if (hit?.id) return hit.id;
      if (hit) throw new Error(`the Confluence group "${name}" was found without an id`);
      // The server may cap pages below the limit asked for: read on until a page brings nothing
      // new (empty, or the same entries again when it ignores `start`).
      const fresh = results.filter((g) => g.id && !seen.has(g.id));
      if (!fresh.length) return undefined;
      for (const g of fresh) seen.add(g.id!);
      start += results.length;
    }
  }

  /** Current page in a space with exactly this title (the v2 title filter is exact and not index-based). */
  async findPageByTitle(spaceId: string, title: string): Promise<string | undefined> {
    const r = await this.call("find page by title", () =>
      this.v2.page.getPages({ spaceId: [asNumber(spaceId)], title, status: ["current"], limit: 5 }),
    );
    return r.results?.find((p) => p.title === title)?.id ?? undefined;
  }

  /** Database in a space with exactly this title (CQL; the search index can lag a little). */
  async findDatabaseByTitle(spaceKey: string, title: string): Promise<string | undefined> {
    const q = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const r = await this.http
      .get("wiki/rest/api/search", { searchParams: { cql: `type = database and space = ${q(spaceKey)} and title = ${q(title)}`, limit: 10 } })
      .json<{ results?: Array<{ content?: { id?: string; title?: string } }> }>();
    return r.results?.find((x) => x.content?.title === title)?.content?.id;
  }

  /**
   * Moves a page (with its children) under `parentId`, as the last child. v1 API: v2 has no
   * move. The target may be a database: the UI allows pages under one (seen 2026-12-11).
   * The API takes a database as the target too (about 2,700 row pages moved on 2026-12-24).
   *
   * Moving many pages under the same database at once makes some moves answer 409 Conflict
   * (90 of about 2,700 on 2026-12-24); the same moves went through when sent again later. So a
   * 409 is sent again up to 5 times, after jittered pauses of 2-4 s, then 4-8 s and so on
   * (about 1-2 minutes in all). Sending a move again is harmless: the page ends under the same
   * parent. A 409 does not slow the request pace down (AdaptiveRate reacts to 429 only).
   */
  async movePage(pageId: string, parentId: string): Promise<void> {
    await pRetry(
      () => this.call("move page", () => this.http.put(`wiki/rest/api/content/${asNumber(pageId)}/move/append/${asNumber(parentId)}`).json()),
      {
        retries: 5,
        minTimeout: this.moveConflictDelayMs,
        factor: 2,
        randomize: true,
        shouldRetry: ({ error }) => errorStatus(error) === 409,
        onFailedAttempt: ({ error, retriesLeft }) => {
          if (errorStatus(error) === 409 && retriesLeft > 0) this.log(`  move of page ${pageId} answered 409 (conflict); sending it again shortly`);
        },
      },
    );
  }

  /** First pause before a move that answered 409 is sent again (see movePage); doubles each time. */
  moveConflictDelayMs = 2000;

  /** Storage-format body of a page (used to recognise our own stubs). */
  async getPageStorage(pageId: string): Promise<string> {
    const r = await this.http.get(`wiki/api/v2/pages/${asNumber(pageId)}`, { searchParams: { "body-format": "storage" } }).json<{ body?: { storage?: { value?: string } } }>();
    return r.body?.storage?.value ?? "";
  }

  /**
   * Label names of a page or database. Pages are read through v2: the v1 content label endpoint
   * answers 410 Gone for pages (seen 2026-12-23).
   */
  async getLabelNames(contentId: string, kind: "page" | "database"): Promise<string[]> {
    if (kind === "page") return (await this.paginate<{ name: string }>(`wiki/api/v2/pages/${asNumber(contentId)}/labels?limit=250`)).map((l) => l.name);
    // v1 answers 410 for some live databases too (seen 2026-12-23); the caller treats that as no labels.
    const r = await this.http.get(`wiki/rest/api/content/${asNumber(contentId)}/label`, { searchParams: { limit: 200 } }).json<{ results?: Array<{ name: string }> }>();
    return (r.results ?? []).map((l) => l.name);
  }

  /** Adds labels to a page or database (v1 content labels; adding an existing label is a no-op). */
  async addLabels(contentId: string, names: string[]): Promise<void> {
    await this.http.post(`wiki/rest/api/content/${asNumber(contentId)}/label`, {
      json: names.map((name) => ({ prefix: "global", name })),
      headers: { "X-Atlassian-Token": "no-check" },
    });
  }

  // ---- restrictions (v1) ----

  async setRestrictions(pageId: string, r: RestrictionSet): Promise<void> {
    const toEntry = (operation: "read" | "update", s: { users: string[]; groups: string[] }) => ({
      operation,
      restrictions: {
        user: s.users.map((accountId) => ({ type: "known", accountId })),
        group: s.groups.map((id) => ({ type: "group", id })),
      },
    });
    const results = [...(r.read ? [toEntry("read", r.read)] : []), ...(r.update ? [toEntry("update", r.update)] : [])];
    if (!results.length) return;
    await this.call("set page restrictions", () => this.v1.contentRestrictions.updateRestrictions({ id: pageId, body: { results } }));
  }

  // ---- databases ----

  async createDatabase(input: { spaceId: string; parentId?: string; title: string }): Promise<{ id: string; title: string; _links?: { webui?: string; base?: string } }> {
    const d = await this.call("create database", () => this.v2Once.database.createDatabase({ body: input }));
    return { id: required(d.id, "database id"), title: d.title ?? input.title, _links: (d as { _links?: { webui?: string; base?: string } })._links };
  }

  async getDatabase(id: string): Promise<{ id: string; title: string; authorId?: string; parentId?: string; status?: string }> {
    const d = await this.call("get database", () => this.v2.database.getDatabaseById({ id: asNumber(id) }));
    return {
      id: required(d.id, "database id"),
      title: d.title ?? "",
      authorId: d.authorId ?? undefined,
      parentId: d.parentId ?? undefined,
      status: d.status ?? undefined,
    };
  }

  /**
   * Replace database permissions (no confluence.js wrapper). Principals: user
   * accountIds and group ids.
   */
  async setDatabasePermissions(id: string, r: RestrictionSet): Promise<void> {
    const perm = (operation: "read" | "update", s: { users: string[]; groups: string[] }) => ({
      operation,
      principals: [
        ...s.users.map((principalId) => ({ principalType: "user", principalId })),
        ...s.groups.map((principalId) => ({ principalType: "group", principalId })),
      ],
    });
    const permissions = [...(r.read ? [perm("read", r.read)] : []), ...(r.update ? [perm("update", r.update)] : [])];
    if (permissions.length) await this.http.put(`wiki/api/v2/databases/${id}/permissions`, { json: { permissions } });
  }

  /** Every entry, following `_links.next` cursors. */
  getAllDatabaseEntries<T = unknown>(id: string, pageSize = 250): Promise<T[]> {
    return this.paginate<T>(`wiki/api/v2/databases/${id}/entries?limit=${pageSize}`);
  }

  /** Every field, following `_links.next` cursors. */
  getAllDatabaseFields<T = unknown>(id: string): Promise<T[]> {
    return this.paginate<T>(`wiki/api/v2/databases/${id}/fields`);
  }

  private async paginate<T>(first: string): Promise<T[]> {
    const out: T[] = [];
    let path: string | undefined = first;
    while (path) {
      const res: { results: T[]; _links?: { next?: string } } = await this.http.get(path).json();
      out.push(...res.results);
      const next = res._links?.next;
      // `next` is relative to /wiki (e.g. /api/v2/...); normalize to a path under the site root.
      path = next ? (next.startsWith("/wiki") ? next : `/wiki${next}`).replace(/^\//, "") : undefined;
    }
    return out;
  }

  /**
   * Finds the Atlassian accountId for an email via the site's user search
   * (`/rest/api/3/user/search`, available on sites with Jira). The query matches email
   * addresses even when they are hidden by profile visibility. Returns undefined unless
   * exactly one human account matches (or one result shows the same email).
   */
  async findAccountIdByEmail(email: string): Promise<string | undefined> {
    let users: Array<{ accountId: string; accountType?: string; emailAddress?: string; active?: boolean }>;
    try {
      users = await this.http.get("rest/api/3/user/search", { searchParams: { query: email, maxResults: 10 } }).json();
    } catch (e) {
      if (e instanceof HTTPError && (e.response.status === 404 || e.response.status === 403)) {
        throw new UserSearchUnavailable();
      }
      // The request URL carries the email address: do not let it reach logs through the message or cause.
      const status = e instanceof HTTPError ? `HTTP ${e.response.status}` : e instanceof Error ? e.name : "error";
      throw new Error(`user search failed (${status})`);
    }
    const humans = users.filter((u) => (u.accountType ?? "atlassian") === "atlassian");
    const exact = humans.filter((u) => u.emailAddress?.toLowerCase() === email.toLowerCase());
    if (exact.length === 1) return exact[0]!.accountId;
    return humans.length === 1 && !humans[0]!.emailAddress ? humans[0]!.accountId : undefined;
  }

  async getSpaceByKey(key: string): Promise<{ id: string; key: string; homepageId?: string }> {
    const r = await this.call("get space by key", () => this.v2.space.getSpaces({ keys: [key] }));
    const s = r.results?.[0];
    if (!s) throw new Error(`Confluence space not found: ${key}`);
    return { id: required(s.id, "space id"), key: required(s.key, "space key"), homepageId: s.homepageId ?? undefined };
  }

  async getSpace(id: string): Promise<{ id: string; key: string; homepageId?: string }> {
    const s = await this.call("get space", () => this.v2.space.getSpaceById({ id: asNumber(id) }));
    return { id: required(s.id, "space id"), key: required(s.key, "space key"), homepageId: s.homepageId ?? undefined };
  }
}

/** The site has no user search (it comes with Jira): a lasting condition, not a failed request. */
export class UserSearchUnavailable extends Error {
  constructor() {
    super("user search is not available on this site (it needs Jira); provide userMapPath instead");
    this.name = "UserSearchUnavailable";
  }
}
