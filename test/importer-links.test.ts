import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { ExportStore } from "../src/export-store.js";
import { Importer, bodyHash, linksKey } from "../src/importer.js";
import type { ExportedPage } from "../src/notion/model.js";
import { buildPlan } from "../src/plan.js";
import { MigrationState } from "../src/state.js";
import { UserDirectory } from "../src/users.js";
import { p, rt } from "./fixtures.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(1);
const B = id(2);
const X = id(3); // a page another space migrated

const page = (pid: string, title: string, blocks: ExportedPage["blocks"]): ExportedPage => ({
  kind: "page",
  id: pid,
  url: `https://www.example.com/${pid}`,
  title,
  parent: { type: "workspace" },
  createdTime: "2025-01-01T00:00:00.000Z",
  createdBy: "u",
  lastEditedTime: "2025-01-01T00:00:00.000Z",
  lastEditedBy: "u",
  properties: {},
  blocks,
  comments: [],
} as unknown as ExportedPage);

describe("page bodies written again for their links", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  const setup = async (opts: { linkTo?: string; linkedStates?: MigrationState[] } = {}) => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-links-"));
    dirs.push(dir);
    const a = page(A, "A", [p(rt("see B", {}, `https://app.notion.com/p/${(opts.linkTo ?? B).replaceAll("-", "")}`))]);
    const b = page(B, "B", []);
    const store = new ExportStore();
    store.addPage(a);
    store.addPage(b);
    const state = await MigrationState.load(join(dir, "state.json"));
    const written = { bodyWritten: true, commentsWritten: [], notionLastEditedTime: a.lastEditedTime, notionTitle: "A", bodyHash: bodyHash(a) };
    state.set(A, { kind: "page", confluenceId: "10", ...written });
    const logs: string[] = [];
    const client = { baseUrl: "https://example.atlassian.net", pageUrl: (cid: string) => `https://example.atlassian.net/wiki/pages/${cid}` };
    const imp = new Importer({
      config: ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }),
      store,
      state,
      client,
      spaces: { spaceIdFor: () => "1" },
      linkedStates: opts.linkedStates,
      log: (m: string) => logs.push(m),
    } as never);
    const toWrite = async () => {
      logs.length = 0;
      await imp.pass2({ dryRun: true });
      return Number(/(\d+) to write/.exec(logs.join("\n"))?.[1]);
    };
    // B is written and has no links of its own.
    const markB = () => state.set(B, { kind: "page", confluenceId: "20", ...written, notionTitle: "B", bodyHash: bodyHash(b) });
    return { state, toWrite, markB, dir, store };
  };

  it("leaves a body whose links still go nowhere new", async () => {
    const { toWrite } = await setup();
    expect(await toWrite()).toBe(0);
  });

  it("writes a body again once a page it links to is migrated, then not again", async () => {
    const { state, toWrite, markB } = await setup();
    markB();
    expect(await toWrite()).toBe(1);
    state.update(A, { linksResolved: linksKey(new Map([[B, "https://example.atlassian.net/wiki/pages/20"]])) });
    expect(await toWrite()).toBe(0);
  });

  it("writes a body again once a page it links to is found deleted in Notion, then not again", async () => {
    const { state, toWrite, store } = await setup({ linkTo: X });
    expect(await toWrite()).toBe(0);
    store.trashedTargets.set(X, {});
    expect(await toWrite()).toBe(1);
    state.update(A, { linksResolved: linksKey(new Map([[X, "deleted in Notion"]])) });
    expect(await toWrite()).toBe(0);
  });

  it("resolves a link to a page another space migrated (linkStates)", async () => {
    const plain = await setup({ linkTo: X });
    expect(await plain.toWrite()).toBe(0); // X is nowhere: nothing to rewrite

    const other = await MigrationState.load(join(plain.dir, "other-state.json"));
    other.set(X, { kind: "page", confluenceId: "30", webui: "/spaces/OTHER/pages/30" });
    const linked = await setup({ linkTo: X, linkedStates: [other] });
    expect(await linked.toWrite()).toBe(1);
    linked.state.update(A, { linksResolved: linksKey(new Map([[X, "https://example.atlassian.net/wiki/spaces/OTHER/pages/30"]])) });
    expect(await linked.toWrite()).toBe(0);
  });
});

describe("linked views of a database another space migrated", () => {
  const V = id(4); // a linked view in page A
  const F = id(5); // its source database, migrated by another space
  const view = { kind: "database", id: V, url: `https://www.example.com/${V}`, title: "View", parent: { type: "page_id", id: A }, isInline: true, createdTime: "", lastEditedTime: "", dataSources: [], linkedView: { sourceDatabaseId: F } };

  const setup = async (withOther: boolean) => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-views-"));
    const a = page(A, "A", [{ id: V, type: "child_database", has_children: false, child_database: { title: "" } } as never]);
    const store = new ExportStore();
    store.addPage(a);
    store.addDatabase(view as never);
    store.resolveLinkedViews();
    const state = await MigrationState.load(join(dir, "state.json"));
    const other = await MigrationState.load(join(dir, "other.json"));
    other.set(F, { kind: "database", confluenceId: "50", webui: "/spaces/OTHER/database/50" });
    return { dir, store, state, linkedStates: withOther ? [other] : [] };
  };

  it("embeds the other space's database and counts the view as resolved in plan", async () => {
    const { dir, store, state, linkedStates } = await setup(true);
    try {
      const config = ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } });
      const plan = buildPlan(store, state, UserDirectory.fromSources([], undefined, {}), config, linkedStates);
      expect(plan.counts.linkedViewsWithoutSource).toBe(0);
      expect(plan.warnings.filter((w) => w.kind === "unresolved-link")).toEqual([]);
      const imp = new Importer({ config, store, state, client: { baseUrl: "https://example.atlassian.net" }, spaces: { spaceIdFor: () => "1" }, linkedStates, log: () => {} } as never);
      const embed = (imp as unknown as { resolveDatabaseEmbed(id: string): unknown }).resolveDatabaseEmbed(V);
      expect(embed).toEqual({ url: "https://example.atlassian.net/wiki/spaces/OTHER/database/50", isInline: true });
      const link = (imp as unknown as { resolvePageUrl(id: string): unknown }).resolvePageUrl(V);
      expect(link).toEqual({ url: "https://example.atlassian.net/wiki/spaces/OTHER/database/50" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns about a link to a database there without its web link, as import leaves it unresolved", async () => {
    const { dir, store, state } = await setup(false);
    try {
      const D = id(6);
      const other = await MigrationState.load(join(dir, "other2.json"));
      other.set(D, { kind: "database", confluenceId: "60" });
      store.addPage(page(B, "B", [p(rt("db", {}, `https://app.notion.com/p/${D.replaceAll("-", "")}`))]));
      const config = ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } });
      const warned = (states: MigrationState[]) =>
        buildPlan(store, state, UserDirectory.fromSources([], undefined, {}), config, states).warnings.filter((w) => w.kind === "unresolved-link" && w.pageId === B);
      expect(warned([other])).toHaveLength(1);
      other.update(D, { webui: "/spaces/OTHER/database/60" });
      expect(warned([other])).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still warns when no space migrated the source", async () => {
    const { dir, store, state, linkedStates } = await setup(false);
    try {
      const plan = buildPlan(store, state, UserDirectory.fromSources([], undefined, {}), ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1" } }), linkedStates);
      expect(plan.counts.linkedViewsWithoutSource).toBe(1);
      expect(plan.warnings.filter((w) => w.kind === "unresolved-link")).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("page bodies whose connection broke", () => {
  it("are written again one at a time; other failures are reported at once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "n2c-broken-"));
    try {
      const store = new ExportStore();
      const pages = [page(A, "A", []), page(B, "B", []), page(X, "X", [])];
      for (const pg of pages) store.addPage(pg);
      const state = await MigrationState.load(join(dir, "state.json"));
      for (const [i, pg] of pages.entries()) state.set(pg.id, { kind: "page", confluenceId: String(10 + i) });
      const logs: string[] = [];
      const imp = new Importer({
        config: ConfigSchema.parse({ notion: {}, confluence: { spaceId: "1", concurrency: 3 } }),
        store,
        state,
        client: { baseUrl: "https://example.atlassian.net" },
        spaces: { spaceIdFor: () => "1" },
        log: (m: string) => logs.push(m),
      } as never);
      const broken = new TypeError("fetch failed", { cause: Object.assign(new Error("stream"), { code: "ERR_HTTP2_STREAM_ERROR" }) });
      const calls: string[] = [];
      let running = 0;
      let parallelInRetry = 0;
      let retrying = false;
      (imp as unknown as { writeBody(o: ExportedPage): Promise<void> }).writeBody = async (o) => {
        calls.push(o.title);
        const first = calls.filter((t) => t === o.title).length === 1;
        if (!first) retrying = true;
        running++;
        if (retrying && running > 1) parallelInRetry++;
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (o.title === "B") throw new Error("Request failed: 500");
        if (first) throw broken;
      };
      await imp.pass2({});
      const failures = (imp as unknown as { failures: Array<{ title: string }> }).failures;
      expect(failures.map((f) => f.title)).toEqual(["B"]);
      expect(calls.filter((t) => t === "A")).toHaveLength(2);
      expect(calls.filter((t) => t === "X")).toHaveLength(2);
      expect(calls.filter((t) => t === "B")).toHaveLength(1);
      expect(parallelInRetry).toBe(0);
      expect(logs).toContain("  writing 2 bodies again, one at a time (the connection broke while they were written)");
      expect(logs.some((l) => /page "A": the connection broke while writing it \(fetch failed\)/.test(l))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
