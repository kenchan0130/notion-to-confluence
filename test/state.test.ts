import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiError } from "confluence.js";
import { MigrationState } from "../src/state.js";
import { SpaceRouter } from "../src/spaces.js";
import { ExportStore } from "../src/export-store.js";
import { Importer } from "../src/importer.js";
import { ConfigSchema } from "../src/config.js";
import { UserDirectory, parseCsv } from "../src/users.js";
import type { ExportedPage } from "../src/notion/model.js";
import type { ConfluenceClient } from "../src/confluence/client.js";
import type { AuthorStrategy } from "../src/authors.js";
import type { DatabaseWriter } from "../src/databases.js";

const page = (id: string, parent: ExportedPage["parent"], lastEdited = "2026-01-01T00:00:00.000Z"): ExportedPage => ({
  kind: "page",
  id,
  url: `https://notion.so/${id}`,
  title: `T-${id}`,
  parent,
  createdTime: lastEdited,
  createdBy: "u",
  lastEditedTime: lastEdited,
  lastEditedBy: "u",
  properties: {},
  blocks: [],
  comments: [],
});

/** In-memory fake of the Confluence client. */
function fakeClient() {
  const pages = new Map<string, { id: string; title: string; parentId?: string; version: { number: number }; spaceId: string }>();
  let seq = 100;
  const calls: string[] = [];
  /** The last restriction set on each page. */
  const restrictions = new Map<string, unknown>();
  const client = {
    baseUrl: "https://confluence.example.com",
    pageUrl: (id: string) => `https://confluence.example.com/wiki/pages/viewpage.action?pageId=${id}`,
    createPage: async (i: { spaceId: string; parentId?: string; title: string }) => {
      calls.push(`create:${i.title}`);
      const pg = { id: String(++seq), title: i.title, parentId: i.parentId, spaceId: i.spaceId, version: { number: 1 } };
      pages.set(pg.id, pg);
      return pg;
    },
    getPage: async (id: string) => pages.get(id)!,
    updatePage: async (i: { id: string; version: number; title?: string }) => {
      calls.push(`update:${i.id}@${i.version}`);
      const pg = pages.get(i.id)!;
      pg.version = { number: i.version };
      if (i.title) pg.title = i.title;
      return pg;
    },
    createFooterComment: async (id: string) => void calls.push(`comment:${id}`),
    uploadAttachment: async (id: string) => {
      calls.push(`upload:${id}`);
      return { id: `att-${seq}`, title: "x.png", fileId: `file-${++seq}` };
    },
    setRestrictions: async (id: string, r: unknown) => {
      calls.push(`restrict:${id}`);
      restrictions.set(id, r);
    },
    currentAccountId: async () => "acc-self",
    addLabels: async (id: string, names: string[]) => void calls.push(`label:${id}:${names.join(",")}`),
    request: async () => undefined,
  };
  return { client: client as unknown as ConfluenceClient, pages, calls, restrictions };
}

const authors: AuthorStrategy = {
  name: "test",
  clientFor: async () => {
    throw new Error("set per test");
  },
  prefixNodes: () => [],
  afterWrite: async () => {},
};

const dbWriter: DatabaseWriter = {
  create: async () => ({ id: "db-1" }),
  tagSource: async () => {},
  setPermissions: async () => {},
};

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "n2c-"));
  const config = ConfigSchema.parse({
    notion: { rootIds: ["a"] },
    confluence: { spaceId: "S", rootParentId: "root" },
    outDir: dir,
    statePath: join(dir, "state.json"),
    restrictions: [{ notionIds: ["aaaaaaaa-0000-0000-0000-000000000001"], read: { users: ["acc"], groups: [] } }],
  });
  const store = new ExportStore();
  const parentId = "aaaaaaaa-0000-0000-0000-000000000001";
  const childId = "aaaaaaaa-0000-0000-0000-000000000002";
  store.addPage(page(childId, { type: "page_id", id: parentId }));
  store.addPage(page(parentId, { type: "workspace" }));
  return { dir, config, store, parentId, childId };
}

describe("state + two-pass import idempotency", () => {
  it("creates parents before children, then skips everything on re-run", async () => {
    const { config, store, parentId, childId } = await setup();
    const fake = fakeClient();
    const deps = {
      config,
      client: fake.client,
      store,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    };

    await new Importer({ ...deps, state: await MigrationState.load(config.statePath) }).run();
    const created = [...fake.pages.values()];
    expect(created.map((p) => p.title)).toEqual([`T-${parentId}`, `T-${childId}`]);
    expect(created[0]!.parentId).toBe("root");
    expect(created[1]!.parentId).toBe(created[0]!.id);
    // restriction rule on the parent applies to the child too
    expect(fake.calls.filter((c) => c.startsWith("restrict:"))).toHaveLength(2);

    const before = fake.calls.length;
    await new Importer({ ...deps, state: await MigrationState.load(config.statePath) }).run();
    expect(fake.calls.length).toBe(before);
  });

  it("restricts each page right after creating it, before the body is written", async () => {
    const { config, store } = await setup();
    const fake = fakeClient();
    const deps = {
      config,
      client: fake.client,
      store,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    };
    await new Importer({ ...deps, state: await MigrationState.load(config.statePath) }).run();
    const order = fake.calls.filter((c) => /^(create|restrict|update):/.test(c));
    // create P, restrict P, create C, restrict C, then bodies
    expect(order.slice(0, 4).map((c) => c.split(":")[0])).toEqual(["create", "restrict", "create", "restrict"]);
    expect(order.slice(4).every((c) => c.startsWith("update:"))).toBe(true);
    // A rule that restricts only viewing still lets the migration account edit while it writes.
    expect([...fake.restrictions.values()][0]).toEqual({ read: { users: ["acc", "acc-self"], groups: [] }, update: { users: ["acc-self"], groups: [] } });
  });

  it("adopts a page an interrupted run created instead of making a suffixed copy", async () => {
    const { config, store, parentId } = await setup();
    const fake = fakeClient();
    // A previous run created the parent, then died before saving state.
    const orphan = { id: "900", title: `T-${parentId}`, spaceId: "S", version: { number: 1 } };
    fake.pages.set(orphan.id, orphan);
    const c = fake.client as unknown as Record<string, unknown>;
    const create = c.createPage as (i: { title: string }) => Promise<unknown>;
    c.createPage = async (i: { title: string }) => {
      if (i.title === orphan.title) throw new ApiError("Request failed: 400", 400, "Bad Request", { message: "A page with this title already exists" });
      return create(i);
    };
    c.findPageByTitle = async (_s: string, t: string) => (t === orphan.title ? orphan.id : undefined);
    // It died before labelling too: only the stub text identifies it. Its labels may not even be
    // readable (the v1 endpoint answered 410).
    c.getLabelNames = async () => {
      throw new ApiError("Request failed with status code 410", 410, "Gone", {});
    };
    c.getPageStorage = async (id: string) => (id === orphan.id ? `<p>(migrating… n2c:${parentId.replaceAll("-", "")})</p>` : "");
    const state = await MigrationState.load(config.statePath);
    await new Importer({
      config,
      client: fake.client,
      store,
      state,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    }).run();
    expect(state.get(parentId)?.confluenceId).toBe("900");
    expect(fake.calls.filter((x) => x.startsWith("create:")).some((x) => x.includes("("))).toBe(false);
  });

  it("makes a suffixed copy when a same-titled page's labels and body cannot be read", async () => {
    const { config, store, parentId } = await setup();
    const fake = fakeClient();
    const other = { id: "901", title: `T-${parentId}`, spaceId: "S", version: { number: 1 } };
    fake.pages.set(other.id, other);
    const c = fake.client as unknown as Record<string, unknown>;
    const create = c.createPage as (i: { title: string }) => Promise<unknown>;
    c.createPage = async (i: { title: string }) => {
      if (i.title === other.title) throw new ApiError("Request failed: 400", 400, "Bad Request", { message: "A page with this title already exists" });
      return create(i);
    };
    c.findPageByTitle = async (_s: string, t: string) => (t === other.title ? other.id : undefined);
    c.getLabelNames = async () => {
      throw new ApiError("Request failed with status code 410", 410, "Gone", {});
    };
    c.getPageStorage = async () => {
      throw new ApiError("Request failed with status code 404", 404, "Not Found", {});
    };
    const state = await MigrationState.load(config.statePath);
    await new Importer({
      config,
      client: fake.client,
      store,
      state,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    }).run();
    expect(state.get(parentId)?.confluenceId).not.toBe("901");
    expect(state.get(parentId)?.confluenceId).toBeTruthy();
  });

  it.each([
    ["someone else's database with entries", { authorId: "someone", parentId: "elsewhere" }, false, "db-2"],
    ["an own blank database another Notion database is mapped to", { authorId: "acc-self", parentId: "SAME" }, true, "db-2"],
    ["an own blank database left by an interrupted run", { authorId: "acc-self", parentId: "SAME" }, false, "777"],
    ["a database that cannot be read (404)", { authorId: "acc-self", parentId: "SAME", status: 404 }, false, "db-2"],
    ["a database whose entries cannot be read (403)", { authorId: "acc-self", parentId: "SAME", entriesStatus: 403 }, false, "db-2"],
    ["a database that fails for a passing reason (500)", { authorId: "acc-self", parentId: "SAME", status: 500 }, false, undefined],
  ])("with a same-titled database whose labels answer 410: %s", async (_name, info: { authorId: string; parentId: string; status?: number; entriesStatus?: number }, mapped, expected) => {
    const { config, store, parentId } = await setup();
    const dbId = "aaaaaaaa-0000-0000-0000-000000000003";
    store.addDatabase({
      kind: "database",
      id: dbId,
      url: `https://notion.so/${dbId}`,
      title: "DB",
      parent: { type: "page_id", id: parentId },
      isInline: false,
      createdTime: "2026-01-01T00:00:00.000Z",
      lastEditedTime: "2026-01-01T00:00:00.000Z",
      dataSources: [{ id: "ds", name: "DB", properties: {}, rowIds: [] }],
    } as never);
    const fake = fakeClient();
    const c = fake.client as unknown as Record<string, unknown>;
    c.findDatabaseByTitle = async (_k: string, t: string) => (t === "DB" ? "777" : undefined);
    c.getLabelNames = async () => {
      throw new ApiError("Request failed with status code 410", 410, "Gone", {});
    };
    const state = await MigrationState.load(config.statePath);
    if (mapped) state.set("aaaaaaaa-0000-0000-0000-0000000000ff", { confluenceId: "777", kind: "database" } as never);
    // "SAME": under the Confluence page the parent was created as in this run.
    const fail = (st: number) => new ApiError(`Request failed with status code ${st}`, st, "x", {});
    c.getDatabase = async () => {
      if (info.status) throw fail(info.status);
      return { authorId: info.authorId, parentId: info.parentId === "SAME" ? state.get(parentId)?.confluenceId : info.parentId };
    };
    c.getAllDatabaseEntries = async () => {
      if (info.entriesStatus) throw fail(info.entriesStatus);
      // Someone else's (another migrated database) has entries; an own leftover is blank.
      return info.authorId === "someone" ? [{ id: "e1", values: { x: "v" } }] : [];
    };
    const titles: string[] = [];
    const databases = {
      ...dbWriter,
      create: async (db: { title: string }) => {
        titles.push(db.title);
        if (db.title === "DB") throw new ApiError("Request failed: 400", 400, "Bad Request", { message: "A database with this title already exists" });
        return { id: "db-2" };
      },
    } as unknown as DatabaseWriter;
    const spaces = new SpaceRouter(config, store);
    (spaces as unknown as { keyOf: () => string }).keyOf = () => "KEY";
    await new Importer({
      config,
      client: fake.client,
      store,
      state,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases,
      spaces,
      log: () => {},
    }).run();
    expect(state.get(dbId)?.confluenceId).toBe(expected);
    // A passing failure fails the object (retried next run) and makes no copy.
    expect(titles).toEqual(expected === "db-2" ? ["DB", "DB (00000003)"] : ["DB"]);
  });

  it.each(["labels", "body"])("fails, rather than copies, when a same-titled page's %s cannot be read for a passing reason", async (which) => {
    const { config, store, parentId } = await setup();
    const fake = fakeClient();
    const other = { id: "902", title: `T-${parentId}`, spaceId: "S", version: { number: 1 } };
    fake.pages.set(other.id, other);
    const c = fake.client as unknown as Record<string, unknown>;
    const create = c.createPage as (i: { title: string }) => Promise<unknown>;
    c.createPage = async (i: { title: string }) => {
      if (i.title === other.title) throw new ApiError("Request failed: 400", 400, "Bad Request", { message: "A page with this title already exists" });
      return create(i);
    };
    c.findPageByTitle = async (_s: string, t: string) => (t === other.title ? other.id : undefined);
    const fail = async () => {
      throw new ApiError("Request failed with status code 500", 500, "Internal Server Error", {});
    };
    c.getLabelNames = which === "labels" ? fail : async () => [];
    c.getPageStorage = which === "body" ? fail : async () => "";
    const state = await MigrationState.load(config.statePath);
    await new Importer({
      config,
      client: fake.client,
      store,
      state,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    }).run();
    expect(state.get(parentId)?.confluenceId).toBeUndefined();
    expect(fake.calls.filter((x) => x.startsWith("create:"))).toEqual([]);
  });

  it("rewrites the body with version+1 when Notion content changed", async () => {
    const { config, store, childId } = await setup();
    const fake = fakeClient();
    const deps = {
      config,
      client: fake.client,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(config, store),
      log: () => {},
    };
    await new Importer({ ...deps, store, state: await MigrationState.load(config.statePath) }).run();
    store.addPage({ ...store.pages.get(childId)!, lastEditedTime: "2026-02-01T00:00:00.000Z" });
    await new Importer({ ...deps, store, state: await MigrationState.load(config.statePath) }).run();
    const updates = fake.calls.filter((c) => c.startsWith("update:"));
    expect(updates.at(-1)).toMatch(/@3$/);
    expect(fake.calls.filter((c) => c.startsWith("create:"))).toHaveLength(2);
  });
});

describe("per-object failures", () => {
  const deps = (config: ReturnType<typeof ConfigSchema.parse>, store: ExportStore, client: ConfluenceClient) => ({
    config,
    client,
    store,
    users: UserDirectory.fromSources([]),
    authors: { ...authors, clientFor: async () => client },
    databases: dbWriter,
    spaces: new SpaceRouter(config, store),
    log: () => {},
  });

  it("keeps going when one page fails, skips its children, reports and exits non-zero", async () => {
    const { config, store, parentId, childId } = await setup();
    const siblingId = "aaaaaaaa-0000-0000-0000-000000000003";
    store.addPage(page(siblingId, { type: "workspace" }));
    const fake = fakeClient();
    const c = fake.client as unknown as Record<string, unknown>;
    const create = c.createPage as (i: { title: string }) => Promise<unknown>;
    c.createPage = async (i: { title: string }) => {
      if (i.title === `T-${parentId}`) throw new Error("boom");
      return create(i);
    };
    const prev = process.exitCode;
    try {
      const imp = new Importer({ ...deps(config, store, fake.client), state: await MigrationState.load(config.statePath) });
      await imp.run();
      expect(imp.failures.map((f) => [f.notionId, f.step])).toEqual([
        [parentId, "create"],
        [childId, "create"],
      ]);
      expect(imp.failures[1]!.error).toMatch(/parent .* was not created/);
      // The sibling was created and its body written.
      expect(fake.calls).toContain(`create:T-${siblingId}`);
      expect(fake.calls.some((x) => x.startsWith("update:"))).toBe(true);
      expect(process.exitCode).toBe(1);
      const { readFile } = await import("node:fs/promises");
      const report = JSON.parse(await readFile(join(config.outDir, "import-report.json"), "utf8"));
      expect(report.failures).toHaveLength(2);
    } finally {
      process.exitCode = prev;
    }
  });

  it("posts each comment once across an interrupted run", async () => {
    const { config, store, childId } = await setup();
    const comment = (id: string) => ({ id, createdTime: "2026-01-01T00:00:00.000Z", createdBy: "u", richText: [], discussionId: "d" });
    store.addPage({ ...store.pages.get(childId)!, comments: [comment("c1"), comment("c2")] });
    const fake = fakeClient();
    const posted: number[] = [];
    let failOnce = true;
    (fake.client as unknown as Record<string, unknown>).createFooterComment = async () => {
      if (posted.length === 1 && failOnce) {
        failOnce = false;
        throw new Error("network");
      }
      posted.push(posted.length);
    };
    const prev = process.exitCode;
    try {
      const first = new Importer({ ...deps(config, store, fake.client), state: await MigrationState.load(config.statePath) });
      await first.run();
      expect(first.failures.map((f) => f.step)).toEqual(["body"]);
      expect(posted).toHaveLength(1);
      await new Importer({ ...deps(config, store, fake.client), state: await MigrationState.load(config.statePath) }).run();
      expect(posted).toHaveLength(2);
    } finally {
      process.exitCode = prev;
    }
  });
});

describe("user directory", () => {
  it("maps by notion id or by email", () => {
    const csv = "notion_user_id,email,atlassian_account_id\nu1,,acc-1\n,bob@example.com,acc-2\n";
    const dir = UserDirectory.fromSources(
      [
        { id: "u1", name: "Alice" },
        { id: "u2", name: "Bob", person: { email: "Bob@example.com" } },
        { id: "u3", name: "Carol" },
      ],
      csv,
    );
    expect(dir.resolve("u1")).toEqual({ accountId: "acc-1", name: "Alice" });
    expect(dir.resolve("u2")).toEqual({ accountId: "acc-2", name: "Bob" });
    expect(dir.resolve("u3").accountId).toBeUndefined();
  });

  it("parses quoted csv", () => {
    expect(parseCsv('a,b\n"x,1","y ""q"""\n')).toEqual([{ a: "x,1", b: 'y "q"' }]);
  });
});

describe("withUniqueTitle", () => {
  it("appends the tail of the Notion id, then the whole id, on title conflicts", async () => {
    const { withUniqueTitle } = await import("../src/importer.js");
    const tried: string[] = [];
    const taken = new Set(["Untitled", "Untitled (89abcdef)"]);
    const create = async (t: string) => {
      tried.push(t);
      if (taken.has(t)) {
        const body = { errors: [{ status: 400, code: "BAD_REQUEST", title: "A database exists with the same title in this space" }] };
        throw new ApiError("Request failed: 400", 400, "Bad Request", body);
      }
      return t;
    };
    expect(await withUniqueTitle("Untitled", "01234567-0000-0000-0000-000089abcdef", create)).toBe("Untitled (01234567000000000000000089abcdef)");
    expect(tried).toEqual(["Untitled", "Untitled (89abcdef)", "Untitled (01234567000000000000000089abcdef)"]);
  });

  it("rethrows other errors at once", async () => {
    const { withUniqueTitle } = await import("../src/importer.js");
    let calls = 0;
    await expect(withUniqueTitle("A", "01234567-0000-0000-0000-000089abcdef", async () => { calls++; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});

describe("titleCandidates", () => {
  it("lists the title and its suffixed forms, so a page created with a suffix is not renamed", async () => {
    const { titleCandidates } = await import("../src/importer.js");
    expect(titleCandidates("Untitled", "01234567-0000-0000-0000-000089abcdef")).toEqual([
      "Untitled",
      "Untitled (89abcdef)",
      "Untitled (01234567000000000000000089abcdef)",
    ]);
  });
});

describe("re-runs after review fixes", () => {
  async function harness() {
    const env = await setup();
    const fake = fakeClient();
    const deps = {
      config: env.config,
      client: fake.client,
      store: env.store,
      users: UserDirectory.fromSources([]),
      authors: { ...authors, clientFor: async () => fake.client },
      databases: dbWriter,
      spaces: new SpaceRouter(env.config, env.store),
      log: () => {},
    };
    const run = async () => {
      const state = await MigrationState.load(env.config.statePath);
      const importer = new Importer({ ...deps, state });
      await importer.run();
      return { state, importer };
    };
    return { ...env, fake, deps, run };
  }

  it("posts a comment added later to a page that had none at first", async () => {
    const h = await harness();
    await h.run();
    const child = h.store.pages.get(h.childId)!;
    h.store.addPage({ ...child, comments: [{ id: "c1", createdTime: child.createdTime, createdBy: "u", richText: [], discussionId: "d1" }] });
    const { state } = await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("comment:"))).toHaveLength(1);
    expect(state.get(h.childId)?.commentsWritten).toEqual(["c1"]);
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("comment:"))).toHaveLength(1);
  });

  it("keeps released restrictions on a re-run and re-grants only what it writes", async () => {
    const h = await harness();
    const first = await h.run();
    await first.importer.releaseRestrictions();
    // Released: the rule as written, and "no edit restriction" said outright.
    expect([...h.fake.restrictions.values()][0]).toEqual({ read: { users: ["acc"], groups: [] }, update: { users: [], groups: [] } });
    const before = h.fake.calls.filter((c) => c.startsWith("restrict:")).length;
    await h.run(); // nothing changed in Notion
    expect(h.fake.calls.filter((c) => c.startsWith("restrict:")).length).toBe(before);
    h.store.addPage({ ...h.store.pages.get(h.childId)!, lastEditedTime: "2026-03-01T00:00:00.000Z" });
    const { state } = await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("restrict:")).length).toBe(before + 1);
    expect(state.get(h.childId)?.restrictionsReleased).toBe(false);
    expect(state.get(h.parentId)?.restrictionsReleased).toBe(true);
  });

  it("uploads an attachment again when the file was replaced in Notion", async () => {
    const h = await harness();
    await mkdir(join(h.dir, "notion", "files"), { recursive: true });
    const file = join(h.dir, "notion", "files", "b1.png");
    await writeFile(file, "one");
    const child = h.store.pages.get(h.childId)!;
    const block = { object: "block", id: "b1", type: "image", has_children: false, image: { type: "file", file: { url: "https://files.example.com/b1.png" } }, _localFile: "files/b1.png" };
    h.store.addPage({ ...child, blocks: [block as never] });
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("upload:"))).toHaveLength(1);
    // Same content, page edited: no upload. Replaced content: a new version.
    h.store.addPage({ ...h.store.pages.get(h.childId)!, lastEditedTime: "2026-03-01T00:00:00.000Z" });
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("upload:"))).toHaveLength(1);
    await writeFile(file, "two");
    h.store.addPage({ ...h.store.pages.get(h.childId)!, lastEditedTime: "2026-04-01T00:00:00.000Z" });
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith("upload:"))).toHaveLength(2);
  });

  it("rewrites a body edited again within the same minute", async () => {
    const h = await harness();
    await h.run();
    const child = h.store.pages.get(h.childId)!;
    const para = { object: "block", id: "p1", type: "paragraph", has_children: false, paragraph: { rich_text: [{ type: "text", plain_text: "v2", text: { content: "v2" }, annotations: {} }] } };
    // Same last_edited_time (minute precision), different content.
    h.store.addPage({ ...child, blocks: [para as never] });
    const before = h.fake.calls.filter((c) => c.startsWith(`update:`)).length;
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith(`update:`)).length).toBe(before + 1);
    await h.run();
    expect(h.fake.calls.filter((c) => c.startsWith(`update:`)).length).toBe(before + 1);
  });

  it("re-grants a released page before posting a comment on it", async () => {
    const h = await harness();
    const first = await h.run();
    await first.importer.releaseRestrictions();
    const child = h.store.pages.get(h.childId)!;
    h.store.addPage({ ...child, comments: [{ id: "c9", createdTime: child.createdTime, createdBy: "u", richText: [], discussionId: "d9" }] });
    const restrictsBefore = h.fake.calls.filter((c) => c.startsWith("restrict:")).length;
    await h.run();
    const calls = h.fake.calls.slice(-5);
    expect(h.fake.calls.filter((c) => c.startsWith("restrict:")).length).toBe(restrictsBefore + 1);
    expect(calls.findIndex((c) => c.startsWith("restrict:"))).toBeLessThan(calls.findIndex((c) => c.startsWith("comment:")));
  });

  it("renames a page only when its Notion title changed", async () => {
    const h = await harness();
    const { state } = await h.run();
    const id = state.get(h.childId)!.confluenceId;
    // Another export change alters the planned title, not the Notion title: no rename.
    h.fake.pages.get(id)!.title = "Kept by hand";
    h.store.addPage({ ...h.store.pages.get(h.childId)!, lastEditedTime: "2026-03-01T00:00:00.000Z" });
    await h.run();
    expect(h.fake.pages.get(id)!.title).toBe("Kept by hand");
    h.store.addPage({ ...h.store.pages.get(h.childId)!, title: "New name", lastEditedTime: "2026-04-01T00:00:00.000Z" });
    await h.run();
    expect(h.fake.pages.get(id)!.title).toBe("New name");
  });
});

describe("verify and plan reports", () => {
  it("counts a page whose body is not written as pending, not ok", async () => {
    const { verify } = await import("../src/verify.js");
    const { config, store, parentId, childId } = await setup();
    const state = await MigrationState.load(config.statePath);
    state.set(parentId, { kind: "page", confluenceId: "1", bodyWritten: true });
    state.set(childId, { kind: "page", confluenceId: "2" });
    const client = { getPage: async (id: string) => ({ id }) } as unknown as ConfluenceClient;
    const r = await verify(store, state, client);
    expect(r.bodyPending).toEqual([childId]);
    expect(r.ok).toBe(1);
  });

  it("does not list a trimmed or empty title as renamed", async () => {
    const { buildPlan } = await import("../src/plan.js");
    const { config, store, parentId, childId } = await setup();
    store.addPage({ ...store.pages.get(parentId)!, title: "Report " });
    store.addPage({ ...store.pages.get(childId)!, title: "" });
    const r = buildPlan(store, await MigrationState.load(config.statePath), UserDirectory.fromSources([]), config);
    expect(r.renamedTitles).toEqual([]);
  });
});
