#!/usr/bin/env node
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import pLimit from "p-limit";
import { dirname, join, resolve } from "node:path";
import { Command, InvalidArgumentError } from "commander";
import { expandLinkStates } from "./link-states.js";
import { loadConfig, resolveBaseUrl, resolveSetting, SETTINGS, type Config, type SettingSpec } from "./config.js";
import { ttyPrompter } from "./util/prompt.js";
import { createNotionClient, createNotionNetworkGate } from "./notion/client.js";
import { NotionExporter, exportPaths } from "./notion/exporter.js";
import { readExtraRowIds, readRefreshIds, removeRefreshIds, writeExtraRowIds, writeRefreshIds } from "./notion/update.js";
import { connectTransaction, hasBot, integrationAccess, planConnections, readable, unreadableExported, userPermissionTransaction } from "./sharing/connect.js";
import { grantsPath, loadGrants, saveGrants, withGrant, withoutGrant } from "./sharing/grants.js";
import { MISSING_KIND_NOTES, type MissingPage, parentViaApi, planFromContentSearch, readContentSearchCsv, removedExportIds } from "./sharing/audit.js";
import { listRoots } from "./notion/roots.js";
import { resolveLinkedViews, saveResolvedViews } from "./notion/resolve-views.js";
import { applyLinkCheck, checkLinkTargets, type IntegrationCheck, linkTargetsPath, loadLinkTargets, saveLinkTargets } from "./notion/link-targets.js";
import writeFileAtomic from "write-file-atomic";
import { ExportStore } from "./export-store.js";
import { MigrationState } from "./state.js";
import { normalizeNotionId, notionIdLabel } from "./notion/ids.js";
import { UserDirectory, emailCandidates, findAccountIdByEmails } from "./users.js";
import { buildPlan } from "./plan.js";
import { describeLargeDatabase } from "./db/size.js";
import { ConfluenceClient, UserSearchUnavailable } from "./confluence/client.js";
import { ImpersonateStrategy, ServiceAccountStrategy, type AuthorStrategy } from "./authors.js";
import { PublicApiDatabaseWriter } from "./databases.js";
import { Importer } from "./importer.js";
import { SpaceRouter } from "./spaces.js";
import { verify } from "./verify.js";
import { resolveRestrictionGroups, restrictionGroupNames } from "./restriction-groups.js";
import { createCredentialStore } from "./auth/credential-store.js";
import { deleteSession } from "./auth/session-store.js";
import { assertLoggedIn, hostOf, interactiveLogin, requireSession } from "./browser/auth.js";
import { launchChromium, probeBackend, selectBackend, type BrowserOptions } from "./browser/backend.js";
import { DatabaseMigrator } from "./db/migrator.js";
import { DumpRecordSource, type RecordSource } from "./sharing/records.js";
import { loadSharingRecords, sharingOf } from "./sharing/sharing.js";
import { buildSharingRows, sharingCsv, sharingSummary } from "./sharing/report.js";
import { forgetNotionSession, openNotionSession } from "./sharing/notion-browser.js";

// Progress goes to stderr with the local time, so long steps visibly move.
const log = (msg: string) => console.error(`${new Date().toLocaleTimeString("en-GB", { hour12: false })} ${msg}`);

// Exports, reports and the state file hold names, emails and content: create everything
// readable by the current user only (files 0600, directories 0700).
process.umask(0o077);

const program = new Command()
  .name("n2c")
  .description("Notion → Confluence Cloud migration tool")
  .option("-c, --config <path>", "config file", "n2c.config.json")
  .option("--base-url <url>", "Confluence site URL, e.g. https://example.atlassian.net (or CONFLUENCE_BASE_URL / confluence.baseUrl)")
  .option("--insecure-file-store", "store the login session in a 0600 file instead of the OS keyring (for CI / Linux without Secret Service)");

function credentialStore() {
  return createCredentialStore({ insecureFileStore: program.opts<{ insecureFileStore?: boolean }>().insecureFileStore });
}

// Resolved once per process so the user is asked at most once for each value.
const resolved = new Map<string, Promise<string>>();
function setting(spec: SettingSpec): Promise<string> {
  if (!resolved.has(spec.envName)) resolved.set(spec.envName, resolveSetting(spec, process.env, ttyPrompter));
  return resolved.get(spec.envName)!;
}
function baseUrl(config?: Config): Promise<string> {
  if (!resolved.has("CONFLUENCE_BASE_URL")) {
    resolved.set("CONFLUENCE_BASE_URL", resolveBaseUrl(program.opts<{ baseUrl?: string }>().baseUrl, process.env, config, ttyPrompter));
  }
  return resolved.get("CONFLUENCE_BASE_URL")!;
}

function browserOptions(config: Config, o: { browser?: string; headed?: boolean } = {}): BrowserOptions {
  const b = config.browser;
  return {
    backend: (o.browser as BrowserOptions["backend"] | undefined) ?? b.backend,
    headless: o.headed ? false : b.headless,
    chromeChannel: b.chromeChannel,
    executablePath: b.executablePath,
    lightpanda: b.lightpanda,
  };
}

async function cfg(): Promise<Config> {
  const path = program.opts<{ config: string }>().config;
  const config = await loadConfig(path);
  // Paths are relative to the config file: say where they lead when that is not here.
  if (resolve(dirname(path)) !== process.cwd()) log(`config ${path}: export in ${config.outDir}, state in ${config.statePath}`);
  // Tighten what earlier versions created with default permissions.
  await chmod(config.outDir, 0o700).catch(() => undefined);
  await chmod(config.statePath, 0o600).catch(() => undefined);
  return config;
}

async function confluenceClient(config: Config): Promise<ConfluenceClient> {
  return new ConfluenceClient(
    await baseUrl(config),
    await setting(SETTINGS.confluenceEmail),
    await setting(SETTINGS.confluenceApiToken),
    { requestsPerSecond: config.confluence.requestsPerSecond, networkMaxWaitMs: config.network.maxWaitMinutes * 60_000, log },
  );
}

/** Option parser: a positive integer, refused before anything is written. */
function positiveInt(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("expected a positive integer");
  return n;
}

const resolvedUsersPath = (config: Config) => join(config.outDir, "atlassian-users.json");

/** The state files of other spaces named in `linkStates` (read only; see `expandLinkStates`). */
async function loadLinkStates(config: Config): Promise<MigrationState[]> {
  const out: MigrationState[] = [];
  for (const p of await expandLinkStates(config.linkStates, config.statePath)) out.push(await MigrationState.load(p));
  if (out.length) log(`links: also resolving to ${out.length} other spaces (linkStates)`);
  return out;
}

async function loadUsers(config: Config) {
  return UserDirectory.load(join(exportPaths(config.outDir).root, "users.json"), config.userMapPath, resolvedUsersPath(config));
}

/** Looks up accountIds by email for Notion users not mapped yet; results are cached in out/. */
async function resolveUsers(config: Config, client: ConfluenceClient): Promise<{ resolved: number; unresolved: number }> {
  const dir = await loadUsers(config);
  const cachePath = resolvedUsersPath(config);
  const cache: Record<string, string> = JSON.parse(await readFile(cachePath, "utf8").catch(() => "{}"));
  let unresolved = 0;
  // A site without user search (no Jira) must not stop the import: those users fall back to
  // userMapPath and to plain names. Any other failure stops it, because a body written with a
  // plain name instead of a mention is not written again on later runs.
  let failure: unknown;
  const limit = pLimit(4);
  await Promise.all(
    dir.unresolvedWithEmail().map((u) =>
      limit(async () => {
        if (failure) return void unresolved++;
        try {
          const id = await findAccountIdByEmails(client, emailCandidates(u.email!, config.emailAliases, config.emailDomainAliases));
          if (id) cache[u.notionUserId] = id;
          else unresolved++;
        } catch (e) {
          if (!(e instanceof UserSearchUnavailable)) throw e;
          failure ??= e;
          unresolved++;
        }
      }),
    ),
  );
  if (failure) log(`${failure instanceof Error ? failure.message : String(failure)}; users not in userMapPath are shown by name`);
  await writeFile(cachePath, JSON.stringify(cache, null, 2), { mode: 0o600 });
  return { resolved: Object.keys(cache).length, unresolved };
}

program
  .command("export")
  .description("export Notion to local files (out/notion), downloading attachments")
  .option("--resume", "skip pages and databases already exported")
  .option("--update", "export again only what changed in Notion since the last export; gone objects are moved to notion/removed/")
  .option("--refresh <ids...>", "with --update: also read these pages again although unchanged (adds to notion/refresh.json, which `connect` fills)")
  .action(async (o: { resume?: boolean; update?: boolean; refresh?: string[] }) => {
    const config = await cfg();
    if (!config.notion.rootIds.length) throw new Error("notion.rootIds is empty: run `n2c roots --write` to fill it from what is shared with the integration");
    // Shared with file downloads, so that they wait for the network with the API requests.
    const networkGate = createNotionNetworkGate({ networkMaxWaitMs: config.network.maxWaitMinutes * 60_000, log });
    const notion = createNotionClient({
      token: await setting(SETTINGS.notionToken),
      apiVersion: config.notion.apiVersion,
      requestsPerSecond: config.notion.requestsPerSecond,
      networkGate,
      log,
    });
    if (o.refresh?.length && !o.update) throw new Error("--refresh needs --update");
    const paths = exportPaths(config.outDir);
    const refreshIds = o.update ? [...(await readRefreshIds(paths)), ...(o.refresh ?? []).map(normalizeNotionId)] : [];
    if (refreshIds.length) log(`update: reading ${refreshIds.length} pages again (notion/refresh.json, --refresh)`);
    const extraRowIds = await readExtraRowIds(paths);
    const exporter = new NotionExporter(notion, { networkGate, outDir: config.outDir, resume: o.resume, update: o.update, maxRowsPerDatabase: config.notion.maxRowsPerDatabase, blockComments: config.notion.blockComments, concurrency: config.notion.concurrency, refreshIds, extraRowIds, log });
    await exporter.run(config.notion.rootIds);
    // Only the pages read again leave the list; the others wait for the next --update.
    if (refreshIds.length) {
      const left = await removeRefreshIds(paths, exporter.refreshed);
      if (left.length) log(`update: ${left.length} pages to read again were not reached; they stay in notion/refresh.json`);
    }
    log("export done");
  });

program
  .command("roots")
  .description("list the roots of what is shared with the Notion integration (candidates for notion.rootIds)")
  .option("--write", "replace notion.rootIds in the config file with them")
  .action(async (o: { write?: boolean }) => {
    const configPath = program.opts<{ config: string }>().config;
    const config = await cfg();
    const notion = createNotionClient({
      token: await setting(SETTINGS.notionToken),
      apiVersion: config.notion.apiVersion,
      requestsPerSecond: config.notion.requestsPerSecond,
      networkMaxWaitMs: config.network.maxWaitMinutes * 60_000,
      log,
    });
    const { roots, warnings } = await listRoots(notion, { log });
    for (const w of warnings) log(`warning: ${w}`);
    for (const r of roots) console.log(`${normalizeNotionId(r.id).replaceAll("-", "")}  ${r.kind.padEnd(8)}  ${r.reason.padEnd(17)}  ${r.title}${r.url ? `  ${r.url}` : ""}`);
    const below = roots.filter((r) => r.reason === "parent-not-shared").length;
    log(`${roots.length} roots shared with the integration${below ? ` (${below} shared below a page it cannot see)` : ""}`);
    if (o.write) {
      if (!roots.length) throw new Error("nothing to write: share the top-level pages with the integration first");
      const raw = JSON.parse(await readFile(configPath, "utf8")) as { notion?: { rootIds?: string[] } };
      const before = (raw.notion?.rootIds ?? []).map(normalizeNotionId);
      const after = roots.map((r) => normalizeNotionId(r.id));
      raw.notion = { ...raw.notion, rootIds: after };
      await writeFileAtomic(configPath, JSON.stringify(raw, null, 2) + "\n");
      const added = after.filter((x) => !before.includes(x));
      const removed = before.filter((x) => !after.includes(x));
      log(`wrote ${after.length} ids to notion.rootIds in ${configPath} (${added.length} added, ${removed.length} removed)`);
      for (const x of removed) log(`  removed: ${x}`);
    }
  });

program
  .command("plan")
  .description("convert the export offline and report unsupported blocks, unmapped users and the page tree")
  .action(async () => {
    const config = await cfg();
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const state = await MigrationState.load(config.statePath);
    const report = buildPlan(store, state, await loadUsers(config), config, await loadLinkStates(config));
    await mkdir(config.outDir, { recursive: true });
    await writeFile(join(config.outDir, "plan-report.json"), JSON.stringify(report, null, 2));
    console.log(report.tree.join("\n"));
    console.log(JSON.stringify({ counts: report.counts, warningsByKind: report.warningsByKind, unmappedUsers: report.unmappedUsers.length, renamedTitles: report.renamedTitles.length }, null, 2));
    for (const e of report.largeDatabases) log(`warning: ${describeLargeDatabase(e)}`);
    log(`details: ${join(config.outDir, "plan-report.json")}`);
  });

program
  .command("import")
  .description("import the local export into Confluence (multi-pass, resumable)")
  .option("--dry-run", "only print what would be created")
  .option("--force", "rewrite bodies even if Notion did not change")
  .option("--skip-db-content", "skip database fields and entries (browser automation)")
  .option("--browser <name>", "auto | chromium | lightpanda")
  .option("--concurrency <n>", "number of databases processed in parallel", positiveInt)
  .option("--headed", "show the browser (debugging)")
  .action(async (o: { dryRun?: boolean; force?: boolean; skipDbContent?: boolean; browser?: string; concurrency?: number; headed?: boolean }) => {
    const raw = await cfg();
    const store = await ExportStore.load(raw.outDir, { splits: raw.databaseSplits });
    const stale = store.staleExportProblem();
    if (stale) throw new Error(stale);
    const client = await confluenceClient(raw);
    // Group names in the restriction rules become ids before anything is written.
    const config = await resolveRestrictionGroups(
      raw,
      (name) => client.groupIdByName(name),
      // A dry run writes nothing: say which groups are missing and show the plan anyway.
      o.dryRun ? (missing) => log(`warning: no Confluence group named ${missing.map((n) => `"${n}"`).join(", ")}; the import will stop until they exist`) : undefined,
    );
    const state = await MigrationState.load(config.statePath);
    const linkedStates = await loadLinkStates(config);
    const spaces = new SpaceRouter(config, store);
    await spaces.resolve(client);
    const defaultSpaceKey = spaces.keyOf(config.confluence.spaceId)!;
    // Space key of a migrated object, from the space recorded when it was created
    // (index rebuilt lazily when state has grown, i.e. after objects were created).
    let spaceIndex = new Map<string, string | undefined>();
    let indexedAt = -1;
    const spaceKeyOf = (confluenceId: string) => {
      const entries = state.entries();
      if (indexedAt !== entries.length) {
        spaceIndex = new Map(entries.map(([, v]) => [v.confluenceId, v.spaceId]));
        indexedAt = entries.length;
      }
      const sid = spaceIndex.get(confluenceId);
      return (sid && spaces.keyOf(sid)) || defaultSpaceKey;
    };
    // Fail before writing anything if the browser session is missing.
    const session = o.skipDbContent || o.dryRun || store.databases.size === 0 ? undefined : await requireSession(credentialStore(), await baseUrl(config));
    if (!o.dryRun) {
      const r = await resolveUsers(config, client);
      log(`users: ${r.resolved} mapped to Atlassian accounts, ${r.unresolved} not found by email`);
    }
    const users = await loadUsers(config);
    const authors: AuthorStrategy =
      config.authorMode === "impersonate"
        ? new ImpersonateStrategy()
        : new ServiceAccountStrategy(client, users, { infoPanel: config.convert.sourceInfoPanel });
    const fillDatabases = session
      ? async (jobs: import("./db/migrator.js").DbJob[]) => {
          const firstDb = state.get(jobs[0]!.db.id);
          const probeUrl = firstDb?.webui ? `${client.baseUrl}/wiki${firstDb.webui}` : undefined;
          log("  starting the browser and checking the login…");
          const backend = await selectBackend({ options: browserOptions(config, o), baseUrl: client.baseUrl, state: session, probeUrl, log });
          try {
            const w = await backend.openWorker();
            const browserUser = await assertLoggedIn(w.context, client.baseUrl);
            await w.close();
            // Restrictions list the API account; a different browser login would be locked out.
            const apiUser = await client.currentAccountId();
            if (browserUser.accountId !== apiUser) {
              throw new Error("the browser login (n2c login) is a different Atlassian account than the API token; log in with the same account");
            }
            await new DatabaseMigrator({
              client,
              store,
              state,
              users,
              urls: { baseUrl: client.baseUrl, spaceKeyOf },
              backend,
              concurrency: o.concurrency ?? config.browser.concurrency,
              csvChunkRows: config.browser.csvChunkRows,
              pasteChunkRows: config.browser.pasteChunkRows,
              outDir: config.outDir,
              log,
            }).run(jobs);
          } finally {
            await backend.close();
          }
        }
      : undefined;
    const importer = new Importer({
      config,
      client,
      store,
      state,
      users,
      authors,
      databases: new PublicApiDatabaseWriter(client),
      spaces,
      fillDatabases,
      linkedStates,
      log,
    });
    await importer.run(o);
    log(`import done (warnings: ${importer.warnings.length}, see ${join(config.outDir, "import-report.json")})`);
  });

program
  .command("users")
  .description("map Notion users to Atlassian accounts by email (cached in out/atlassian-users.json; import runs this too)")
  .action(async () => {
    const config = await cfg();
    const r = await resolveUsers(config, await confluenceClient(config));
    log(`users: ${r.resolved} mapped to Atlassian accounts, ${r.unresolved} not found by email (add them to userMapPath)`);
  });

program
  .command("login")
  .description("log in to Confluence in a browser and store the session in the OS keyring (used to write database fields and entries)")
  .action(async () => {
    const config = await cfg().catch(() => undefined);
    const store = credentialStore();
    const opts = config ? browserOptions(config) : ({ backend: "chromium", headless: false, chromeChannel: "chrome" } as BrowserOptions);
    const u = await interactiveLogin({
      baseUrl: await baseUrl(config),
      store,
      log,
      launch: async () => {
        const browser = await launchChromium(opts, false);
        const ctx = await browser.newContext();
        ctx.on("close", () => void browser.close().catch(() => undefined));
        return ctx;
      },
    });
    log(`logged in as ${u.displayName ?? u.accountId} (stored in: ${store.kind})`);
  });

program
  .command("logout")
  .description("delete the stored Confluence login session (with --notion, the Notion one)")
  .option("--notion", "delete the stored Notion login session (resolve-views, sharing-report) instead")
  .action(async (o: { notion?: boolean }) => {
    const config = await cfg().catch(() => undefined);
    if (o.notion) {
      const n = await forgetNotionSession(credentialStore(), config?.sharing.notionOrigin);
      log(n ? `deleted the Notion login session (${n} entries)` : "no stored Notion login session");
      return;
    }
    const n = await deleteSession(credentialStore(), hostOf(await baseUrl(config)));
    log(n ? `deleted the login session (${n} entries)` : "no stored login session");
  });

program
  .command("browser-check")
  .description("check that browser automation works (database iframe, grid, paste events)")
  .requiredOption("--database-url <url>", "URL of a Confluence database to check against")
  .option("--browser <name>", "auto | chromium | lightpanda")
  .option("--headed", "show the browser")
  .action(async (o: { databaseUrl: string; browser?: string; headed?: boolean }) => {
    const config = await cfg();
    const state = await requireSession(credentialStore(), await baseUrl(config));
    const backend = await selectBackend({ options: browserOptions(config, o), baseUrl: await baseUrl(config), state, log });
    try {
      const w = await backend.openWorker();
      const me = await assertLoggedIn(w.context, await baseUrl(config));
      await w.close();
      log(`session ok: ${me.displayName ?? me.accountId}`);
      const r = await probeBackend(backend, o.databaseUrl);
      console.log(JSON.stringify({ backend: backend.name, ...r }, null, 2));
      if (!r.ok) process.exitCode = 1;
    } finally {
      await backend.close();
    }
  });

program
  .command("release-restrictions")
  .description("after the migration: remove the migration account from the restrictions this tool applied")
  .action(async () => {
    const raw = await cfg();
    const client = await confluenceClient(raw);
    const config = await resolveRestrictionGroups(raw, (name) => client.groupIdByName(name));
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const state = await MigrationState.load(config.statePath);
    const spaces = new SpaceRouter(config, store);
    await spaces.resolve(client);
    const users = await loadUsers(config);
    const importer = new Importer({
      config,
      client,
      store,
      state,
      users,
      authors: new ServiceAccountStrategy(client, users, { infoPanel: false }),
      databases: new PublicApiDatabaseWriter(client),
      spaces,
      log,
    });
    const r = await importer.releaseRestrictions();
    log(`restrictions: migration account removed from ${r.released}, kept on ${r.skipped} (no one else listed)`);
    if (r.viewOnly)
      log(
        `restrictions: ${r.viewOnly} of them restrict viewing only, so no one listed can edit them (Confluence Cloud); give the rule \`update\` if they should`,
      );
  });

program
  .command("resolve-views")
  .description("find the source database of linked views the API does not name (asks you to log in to Notion in a browser)")
  .option("--dump", "also save the raw Notion responses to out/notion-views-raw (to check the parser)")
  .option("--no-store-session", "do not keep the Notion login in the OS keyring (log in every time)")
  .option("--from-dump <dir>", "read a saved dump instead of opening Notion")
  .action(async (o: { dump?: boolean; fromDump?: string; storeSession?: boolean }) => {
    const config = await cfg();
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    let source: RecordSource;
    let close = async () => undefined as void;
    if (o.fromDump) source = await DumpRecordSource.load(o.fromDump);
    else {
      const s = await openNotionSession({
        browser: browserOptions(config),
        origin: config.sharing.notionOrigin,
        store: o.storeSession === false ? undefined : credentialStore(),
        dumpDir: o.dump ? join(config.outDir, "notion-views-raw") : undefined,
        log,
      });
      source = s.source;
      close = s.close;
    }
    try {
      const r = await resolveLinkedViews(store, source, { log });
      await saveResolvedViews(store, config.outDir, r.resolved);
      const by: Record<string, number> = {};
      for (const x of r.resolved) by[x.by] = (by[x.by] ?? 0) + 1;
      log(`linked views: ${r.resolved.length} resolved (${Object.entries(by).map(([k, n]) => `${n} by ${k}`).join(", ") || "none"}), ${r.unresolved.length} not`);
      for (const u of r.unresolved.slice(0, 20)) log(`  not resolved: ${u.viewId}: ${u.reason}`);
      if (r.unresolved.length > 20) log(`  … and ${r.unresolved.length - 20} more`);
      if (r.unresolved.length) process.exitCode = 1;
    } finally {
      await close();
    }
  });

program
  .command("check-links")
  .description("find links to Notion pages that are deleted (in the trash), so they are marked instead of left as Notion links (asks you to log in to Notion in a browser; targets the login cannot read are checked with NOTION_TOKEN)")
  .option("--no-store-session", "do not keep the Notion login in the OS keyring (log in every time)")
  .action(async (o: { storeSession?: boolean }) => {
    const config = await cfg();
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const state = await MigrationState.load(config.statePath);
    // The links plan cannot resolve, and those already found deleted (one may be restored).
    const report = buildPlan(store, state, await loadUsers(config), config, await loadLinkStates(config));
    const ids = [...new Set(report.warnings.filter((w) => (w.kind === "unresolved-link" || w.kind === "deleted-link") && w.targetId).map((w) => w.targetId!))];
    if (!ids.length) {
      log("check-links: every Notion link resolves; nothing to check");
      return;
    }
    // The integration may see pages the login may not (connected with `connect --admin`). Asked
    // for before the browser login; without it, only what the login reads is checked.
    let integration: IntegrationCheck | undefined;
    try {
      const notion = createNotionClient({
        token: await setting(SETTINGS.notionToken),
        apiVersion: config.notion.apiVersion,
        requestsPerSecond: config.notion.requestsPerSecond,
        networkMaxWaitMs: config.network.maxWaitMinutes * 60_000,
        log,
        quietNotShared: true,
      });
      integration = async (id) => {
        try {
          return await integrationAccess(notion, id);
        } catch (e) {
          // One target the API cannot answer for stays undecided; the rest are still recorded.
          log(`  could not check ${id} with the integration: ${e instanceof Error ? e.message : String(e)}`);
          return "none";
        }
      };
    } catch (e) {
      log(`check-links: no integration token (${e instanceof Error ? e.message : String(e)}); checking with the login only`);
    }
    const s = await openNotionSession({
      browser: browserOptions(config),
      origin: config.sharing.notionOrigin,
      store: o.storeSession === false ? undefined : credentialStore(),
      log,
    });
    try {
      log(`check-links: reading ${ids.length} link targets in Notion`);
      const check = await checkLinkTargets(s.source, ids, integration);
      await saveLinkTargets(config.outDir, applyLinkCheck(await loadLinkTargets(config.outDir), check, new Date().toISOString()));
      for (const t of check.trashed) log(`  in the trash: ${t.title ?? "Untitled"} (${t.id})`);
      log(
        `check-links: ${check.trashed.length} in the trash, ${check.live.length} not deleted, ${check.unreadable.length} readable neither with this login nor by the integration (left as Notion links); written to ${linkTargetsPath(config.outDir)}`,
      );
      if (check.trashed.length) log("run `plan` to see them as deleted-link, and `import` to write the pages that link to them again");
    } finally {
      await s.close();
    }
  });

program
  .command("connect")
  .description("find pages and databases under the roots that the integration cannot see, and add it to them (asks you to log in to Notion in a browser)")
  .option("--apply", "add the integration to the listed pages and databases (without it, only lists them)")
  .option("--admin", "also add it to pages your login cannot read, as a Workspace Owner (admin content search); checked with NOTION_TOKEN")
  .option("--self", "instead: give your own account read access to exported pages your login cannot read (admin mode), so that sharing-report can show who they are shared with")
  .option("--revert", "remove the connections n2c added (out/connect-grants.json) instead, or with --self the read access it gave you; changes them with --apply only")
  .option("--bot <id>", "the integration's bot id, when the roots are shared with several")
  .option("--content-search <csv>", "instead of looking under the roots: compare the export with the admin content search's CSV (Settings → Content search → download, unzipped) and list every page of --teamspace it lacks")
  .option("--teamspace <names...>", "with --content-search: the Notion teamspaces this config migrates, as named in the CSV")
  .option("--no-store-session", "do not keep the Notion login in the OS keyring (log in every time)")
  .action(async (o: { apply?: boolean; admin?: boolean; self?: boolean; revert?: boolean; bot?: string; contentSearch?: string; teamspace?: string[]; storeSession?: boolean }) => {
    const config = await cfg();
    if (o.contentSearch && !o.teamspace?.length) throw new InvalidArgumentError("--content-search needs --teamspace: the teamspaces this config migrates");
    if (o.contentSearch && (o.self || o.revert)) throw new InvalidArgumentError("--content-search cannot be combined with --self or --revert");
    // Read only when something is added or removed: a plain listing does not need it.
    let grants = o.apply ? await loadGrants(config.outDir) : { grants: [] };
    // The public API with the integration's own token: the check for pages the login cannot read.
    let notion: ReturnType<typeof createNotionClient> | undefined;
    const api = async () =>
      (notion ??= createNotionClient({
        token: await setting(SETTINGS.notionToken),
        apiVersion: config.notion.apiVersion,
        requestsPerSecond: config.notion.requestsPerSecond,
        networkMaxWaitMs: config.network.maxWaitMinutes * 60_000,
        log,
        // Used only to ask whether the integration sees an id: "not shared" is an answer.
        quietNotShared: true,
      }));
    const settle = async (check: () => Promise<boolean>) => {
      // The records and the API can lag the write for a moment: ask a few times.
      for (let i = 0; i < 4; i++) {
        if (i) await new Promise((r) => setTimeout(r, 1500 * i));
        if (await check()) return true;
      }
      return false;
    };
    const failed = (e: unknown) => `failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;

    if (o.revert) {
      if (!o.apply) grants = await loadGrants(config.outDir);
      // The integration's connections, or with --self the read access given to you: each is
      // taken away on its own (sharing-report may still need your access after the import).
      const todo = grants.grants.filter((g) => (o.self ? g.kind === "user" : g.kind === "bot" && (!o.bot || normalizeNotionId(g.botId) === normalizeNotionId(o.bot))));
      if (!todo.length) return log(`connect --revert: nothing recorded in ${grantsPath(config.outDir)}`);
      for (const g of todo) log(`  ${o.apply ? "removing" : "would remove"}: ${g.kind === "user" ? "your read access to" : "the integration from"} "${g.title}" (${g.id})${g.admin ? ", admin mode" : ""}`);
      if (!o.apply) return log(`connect --revert: ${todo.length} connections n2c added; run with --apply to remove them`);
      const s = await openNotionSession({ browser: browserOptions(config), origin: config.sharing.notionOrigin, store: o.storeSession === false ? undefined : credentialStore(), log });
      try {
        const revertOne = async (g: (typeof todo)[number]): Promise<string> => {
          if (g.kind === "user") {
            await s.source.saveTransactions(userPermissionTransaction(g, g.botId, "none", () => crypto.randomUUID()));
            // It could not be read before n2c gave access: it should not be readable again.
            const gone = await settle(async () => !readable((await s.source.fetch([{ table: "block", id: g.id }]))[0]));
            return gone ? "removed" : "failed: sent, but your login still reads it (check it in Notion)";
          }
          await s.source.saveTransactions(connectTransaction(g, g.botId, "none", () => crypto.randomUUID(), g.admin));
          const client = await api();
          const last: { seen: Awaited<ReturnType<typeof integrationAccess>> } = { seen: "readable" };
          await settle(async () => (last.seen = await integrationAccess(client, g.id)) !== "readable");
          return last.seen === "none"
            ? "removed"
            : last.seen === "trashed"
              ? "failed: sent, but the integration still reads it, and it is in the Notion trash (restore it and run again, or leave it to be deleted from the trash)"
              : "failed: sent, but the integration still reads it (NOTION_TOKEN of another integration, inherited from a parent, or the request did not apply; check it in Notion)";
        };
        for (const g of todo) {
          const status = await revertOne(g).catch(failed);
          if (status.startsWith("removed")) {
            grants = withoutGrant(grants, g);
            await saveGrants(config.outDir, grants);
          } else process.exitCode = 1;
          log(`  ${status}: "${g.title}" (${g.id})`);
        }
      } finally {
        await s.close();
      }
      return log(`connect --revert: done; ${grants.grants.length} still recorded`);
    }

    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const s = await openNotionSession({
      browser: browserOptions(config),
      origin: config.sharing.notionOrigin,
      store: o.storeSession === false ? undefined : credentialStore(),
      log,
    });
    if (o.self) {
      try {
        log("connect --self: reading the exported pages and databases in Notion…");
        const [roots, targets] = [await s.source.fetch(config.notion.rootIds.map((id) => ({ table: "block" as const, id: normalizeNotionId(id) }))), await unreadableExported(store, s.source)];
        const spaceId = roots.map((r) => r.value.space_id).find((x): x is string => typeof x === "string");
        if (!targets.length) return log("connect --self: your login reads every exported page and database");
        if (!o.apply) {
          for (const t of targets) log(`  would give you read access: ${t.kind} "${t.title}" (${t.id})`);
          return log(`connect --self: ${targets.length} found; run with --apply to give your account read access to them (admin mode; \`connect --revert --self --apply\` takes it away)`);
        }
        if (!spaceId) throw new Error("cannot tell the workspace id from the roots");
        const userId = await s.source.currentUserId();
        for (const t of targets) {
          let status: string;
          try {
            grants = withGrant(grants, { id: t.id, kind: "user", botId: userId, spaceId, admin: true, title: t.title, exportedParent: t.id, grantedAt: new Date().toISOString() });
            await saveGrants(config.outDir, grants);
            await s.source.saveTransactions(userPermissionTransaction({ id: t.id, spaceId }, userId, "reader", () => crypto.randomUUID()));
            const ok = await settle(async () => readable((await s.source.fetch([{ table: "block", id: t.id }]))[0]));
            // Not seen yet stays recorded: it may land later, and `--revert --self` then covers it.
            status = ok ? "you can read it now" : "failed: your login cannot read it yet after the request (a deleted page, or a slow update; run again to check)";
          } catch (e) {
            status = failed(e);
          }
          if (status.startsWith("failed")) process.exitCode = 1;
          log(`  ${status}: ${t.kind} "${t.title}" (${t.id})`);
        }
        return log("connect --self: done; run `sharing-report` to see who they are shared with, then `connect --revert --self --apply` when you no longer need the access");
      } finally {
        await s.close();
      }
    }
    try {
      let missing: MissingPage[] | undefined;
      let plan: Awaited<ReturnType<typeof planConnections>>;
      if (o.contentSearch) {
        const csvRows = await readContentSearchCsv(o.contentSearch, o.teamspace!);
        const unknownTeams = o.teamspace!.filter((t) => !csvRows.some((r) => r.teamspace.toLowerCase() === t.trim().toLowerCase()));
        if (unknownTeams.length) throw new Error(`${o.contentSearch}: no active page of ${unknownTeams.join(", ")} (check the names against the CSV's Teamspace column)`);
        log(`connect: ${csvRows.length} active pages of ${o.teamspace!.join(", ")} in the content search; reading those the export lacks in Notion…`);
        ({ plan, missing } = await planFromContentSearch({
          store,
          source: s.source,
          rootIds: config.notion.rootIds,
          rows: csvRows,
          removed: await removedExportIds(exportPaths(config.outDir).root),
          botId: o.bot,
        }));
        await mkdir(config.outDir, { recursive: true });
        await writeFile(join(config.outDir, "content-search-report.json"), JSON.stringify({ csv: o.contentSearch, teamspaces: o.teamspace, pages: csvRows.length, missing }, null, 2));
        const counts = new Map<string, number>();
        for (const m of missing) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
        log(`connect: ${csvRows.length - missing.length} of ${csvRows.length} are in the export; ${missing.length} are not (${join(config.outDir, "content-search-report.json")}):`);
        for (const [kind, n] of [...counts].sort()) log(`  ${kind}: ${n} — ${MISSING_KIND_NOTES[kind] ?? ""}`);
      } else {
        plan = await planConnections({ store, source: s.source, rootIds: config.notion.rootIds, botId: o.bot, log });
      }
      const rows = plan.targets.map((t) => ({
        ...t,
        status:
          t.reason === "not-exported"
            ? "sees it already (new since the export)"
            : t.connected
              ? "already connected"
              : t.reason === "unreadable" && !o.admin
                ? "needs --admin (your login cannot read it)"
                : o.apply
                  ? "pending"
                  : "would connect",
      }));
      for (const row of rows) {
        if (row.status !== "pending") continue;
        const admin = row.reason === "unreadable";
        try {
          if (!row.spaceId) throw new Error("the record has no space id");
          const t = { id: row.id, spaceId: row.spaceId };
          const client = admin ? await api() : undefined;
          // A page the login cannot read may have the integration already (added by hand): that
          // one is not n2c's to record, or to take away later.
          const before = client ? await integrationAccess(client, row.id) : "none";
          if (before !== "none") {
            row.status = before === "trashed" ? "in the Notion trash (not exported; left as it is)" : "already connected";
            continue;
          }
          // Recorded first, so that an interrupted run still knows what it may have added.
          grants = withGrant(grants, { ...t, kind: "bot", botId: plan.botId, admin, title: row.title, exportedParent: row.exportedParent, grantedAt: new Date().toISOString() });
          await saveGrants(config.outDir, grants);
          await s.source.saveTransactions(connectTransaction(t, plan.botId, plan.role, () => crypto.randomUUID(), admin));
          const ok = await settle(async () =>
            client ? (await integrationAccess(client, row.id)) === "readable" : hasBot((await s.source.fetch([{ table: "block", id: row.id }]))[0], plan.botId),
          );
          // Not seen yet is not proof it did not apply (it may land later): the grant stays
          // recorded, so that `--revert` still covers it.
          row.status = ok
            ? "connected"
            : admin
              ? "failed: the integration does not see it yet after the request (a deleted block, a slow update, or NOTION_TOKEN of another integration; run again to check)"
              : "failed: the integration is not on it yet after the request (run again to check)";
        } catch (e) {
          row.status = failed(e);
        }
        if (row.status.startsWith("failed")) process.exitCode = 1;
      }
      await mkdir(config.outDir, { recursive: true });
      await writeFile(join(config.outDir, "connect-report.json"), JSON.stringify({ botId: plan.botId, targets: rows }, null, 2));
      for (const r of rows) log(`  ${r.status}: ${r.type} "${r.title}" (${r.id})${r.exportedParent ? ` under ${r.exportedParent}` : r.reason === "top-level" ? ", top of a teamspace" : ""}${r.reason === "restricted-inside" ? ", own sharing inside another hidden page" : ""}`);
      // Their parents' stored bodies do not list them: the next export --update reads those again.
      const shared = rows.filter((r) => r.status === "connected" || r.status === "already connected" || r.reason === "not-exported");
      // Only pages: databases are re-read for their rows on every export --update anyway.
      const refresh = shared.map((r) => r.exportedParent).filter((x) => store.pages.has(x));
      // --content-search: pages that inherit the connection but came after the export (or were
      // moved in) are read once their exported ancestor is read again.
      // Only pages: databases are re-read for their rows on every export --update anyway.
      for (const m of missing ?? []) if (m.kind === "inherits" && m.exportedAncestor && store.pages.has(m.exportedAncestor)) refresh.push(m.exportedAncestor);
      // Where a page the login could not read, or one at the top of a teamspace, sits: read its
      // parent again, or add it to the roots.
      const newRoots: string[] = [];
      const extraRows: string[] = [];
      // Rows connected here (sharing of their own, in an exported database) may be missing from the
      // data source query as well.
      // (Pages only: exportedParent is the nearest exported object above, so a page with sharing of
      // its own under a row that is not exported is recorded too, which is harmless.)
      for (const r of shared)
        if (r.reason !== "unreadable" && r.type === "page" && r.exportedParent && (store.databases.has(r.exportedParent) || store.splits.has(r.exportedParent))) extraRows.push(r.id);
      for (const r of shared) {
        if (r.reason === "top-level") newRoots.push(r.id);
        if (r.reason !== "unreadable") continue;
        try {
          const parent = await parentViaApi(await api(), r.id);
          if (parent?.type === "workspace") newRoots.push(r.id);
          else if (parent && (parent.type === "page" || parent.type === "block")) {
            const page = store.pages.has(parent.id) ? parent.id : store.blockToPage.get(parent.id);
            if (page) refresh.push(page);
            else log(`  ${r.id} sits under ${parent.id}, which the export does not have; run connect --content-search again after export --update`);
          }
          // A row: the data source query may leave it out (seen for rows connected later), so the
          // export reads it directly. One of a database the export lacks is read once that is in.
          else if (parent?.type === "database") {
            extraRows.push(r.id);
            if (!store.databases.has(parent.id) && !store.splits.has(parent.id) && !store.dataSourceToDb.has(parent.id))
              log(`  ${r.id} is a row of database ${parent.id}, which the export does not have; run connect --content-search again after export --update`);
          }
        } catch (e) {
          log(`  cannot tell where ${r.id} sits through the API (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); run connect --content-search again after export --update`);
        }
      }
      if (refresh.length) await writeRefreshIds(exportPaths(config.outDir), refresh);
      if (extraRows.length) {
        await writeExtraRowIds(exportPaths(config.outDir), extraRows);
        log(`connect: ${extraRows.length} database rows recorded in notion/extra-rows.json; export reads them directly (the database query may not list them)`);
      }
      if (newRoots.length) {
        log(`connect: ${newRoots.length} at the top of a teamspace and not in notion.rootIds; add them there before export --update:`);
        for (const id of newRoots) log(`  ${id}`);
      }
      if (!rows.length && missing) log(`connect: nothing to add the integration to${refresh.length ? "; run `export --update` (it reads the pages above the new ones again) and then `import`" : ""}`);
      else if (!rows.length) log("connect: the integration sees every page and database under the roots");
      else if (!o.apply && rows.some((r) => r.status === "would connect"))
        log(`connect: ${rows.length} found (details in ${join(config.outDir, "connect-report.json")}); run with --apply to add the integration to them`);
      else if (!o.apply) log(`connect: ${rows.length} found, none to change; run \`export --update\` (it reads their parents again) and then \`import\``);
      else log(`connect: done; run \`export --update\` (it reads their parents again) and then \`import\`; \`connect --revert\` removes what was added (${grantsPath(config.outDir)})`);
      if (rows.some((r) => r.status.startsWith("needs --admin"))) log("connect: some cannot be read with your login; a Workspace Owner can add the integration to them with --admin");
    } finally {
      await s.close();
    }
  });

program
  .command("sharing-report")
  .description("compare Notion sharing with the restrictions n2c sets (asks you to log in to Notion in a browser)")
  .option("--dump", "also save the raw Notion responses to out/notion-sharing-raw (to check the parser)")
  .option("--no-store-session", "do not keep the Notion login in the OS keyring (log in every time)")
  .option("--from-dump <dir>", "read a saved dump instead of opening Notion")
  .action(async (o: { dump?: boolean; fromDump?: string; storeSession?: boolean }) => {
    const raw = await cfg();
    // Groups named in the restriction rules are compared by id, like the mapped Notion groups:
    // that needs Confluence, asked only when a rule names a group. A missing one stays a name.
    let client: Promise<ConfluenceClient> | undefined;
    const config = restrictionGroupNames(raw).length
      ? await resolveRestrictionGroups(raw, async (name) => (await (client ??= confluenceClient(raw))).groupIdByName(name), (missing) =>
          log(`warning: no Confluence group named ${missing.map((n) => `"${n}"`).join(", ")} yet; rules naming it are compared by name`),
        )
      : raw;
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const users = await loadUsers(config);
    const spaces = new SpaceRouter(config, store); // offline: spaces given by key show as "key:<KEY>"
    // Only restrictionsFor is used, which reads config, store, spaces and users (no API calls).
    const importer = new Importer({ config, store, spaces, users, log } as unknown as ConstructorParameters<typeof Importer>[0]);
    const ids = [...store.databases.keys(), ...store.pages.keys()];
    let source: RecordSource;
    let close = async () => undefined as void;
    if (o.fromDump) source = await DumpRecordSource.load(o.fromDump);
    else {
      const s = await openNotionSession({
        browser: browserOptions(config),
        origin: config.sharing.notionOrigin,
        store: o.storeSession === false ? undefined : credentialStore(),
        dumpDir: o.dump ? join(config.outDir, "notion-sharing-raw") : undefined,
        log,
      });
      source = s.source;
      close = s.close;
    }
    try {
      const cache = await loadSharingRecords(source, ids);
      const rows = buildSharingRows({
        store,
        sharingOf: (id) => sharingOf(cache, id),
        users,
        principalMap: config.sharing.principalMap,
        spaceOf: (id) => spaces.spaceIdFor(id),
        restrictionsFor: (id) => importer.restrictionsFor(id),
      });
      const summary = sharingSummary(rows);
      await mkdir(config.outDir, { recursive: true });
      await writeFile(join(config.outDir, "sharing-report.csv"), sharingCsv(rows));
      await writeFile(join(config.outDir, "sharing-summary.json"), JSON.stringify(summary, null, 2));
      console.log(JSON.stringify(summary, null, 2));
      log(`details: ${join(config.outDir, "sharing-report.csv")} (${rows.filter((r) => r.concerns.length).length} of ${rows.length} objects have concerns)`);
    } finally {
      await close();
    }
  });

program
  .command("lookup <id>")
  .description("find a migrated object by Notion id/URL or Confluence id, using the local state file")
  .action(async (id: string) => {
    const config = await cfg();
    const state = await MigrationState.load(config.statePath);
    const notionId = normalizeNotionId(id);
    const hits = state.entries().filter(([n, m]) => n === notionId || m.confluenceId === id || m.entryId === id);
    if (!hits.length) {
      log(`not found in ${config.statePath}: ${id}`);
      process.exitCode = 1;
      return;
    }
    const base = await baseUrl(config);
    for (const [n, m] of hits) {
      const url = m.webui ? `${base}/wiki${m.webui}` : `${base}/wiki/pages/viewpage.action?pageId=${m.confluenceId}`;
      console.log(JSON.stringify({ notionId: n, kind: m.kind, confluenceId: m.confluenceId, url, label: notionIdLabel(n) }, null, 2));
    }
  });

program
  .command("verify")
  .description("cross-check the export, the state file and Confluence")
  .action(async () => {
    const config = await cfg();
    const store = await ExportStore.load(config.outDir, { splits: config.databaseSplits });
    const stale = store.staleExportProblem();
    if (stale) log(`warning: ${stale}`);
    const report = await verify(
      store,
      await MigrationState.load(config.statePath),
      await confluenceClient(config),
    );
    console.log(JSON.stringify(report, null, 2));
    if (report.notMigrated.length || report.missingInConfluence.length || report.bodyPending.length) process.exitCode = 1;
  });

program.parseAsync().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
