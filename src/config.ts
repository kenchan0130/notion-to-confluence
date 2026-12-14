import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { Prompter } from "./util/prompt.js";

/** Restriction rule: applied to pages whose Notion id or ancestor id matches. */
const RestrictionRule = z.object({
  /** Notion page/database ids (dashed or undashed). The rule applies to them and their descendants. */
  notionIds: z.array(z.string()).min(1),
  /**
   * Only the Notion creator of each listed page/database (and the migration account, until
   * `n2c release-restrictions`) may view and edit it and everything under it. For private pages.
   */
  ownerOnly: z.boolean().default(false),
  read: z
    .object({ users: z.array(z.string()).default([]), groups: z.array(z.string()).default([]) /* group ids */ })
    .optional(),
  update: z
    .object({ users: z.array(z.string()).default([]), groups: z.array(z.string()).default([]) /* group ids */ })
    .optional(),
}).refine((r) => r.ownerOnly || r.read || r.update, { message: "a restriction rule needs read, update or ownerOnly" });
export type RestrictionRule = z.infer<typeof RestrictionRule>;

/** A date (midnight UTC) or a date-time with Z or an offset: the same instant on every machine. */
const isoInstant = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/, "use YYYY-MM-DD or a date-time with Z or an offset")
  .refine((v) => !Number.isNaN(Date.parse(v)), "not a valid date");

export const ConfigSchema = z.object({
  notion: z.object({
    /** Root page or database ids to export. Empty until set by hand or by `n2c roots --write`; export needs at least one. */
    rootIds: z.array(z.string()).default([]),
    /** Pinned Notion-Version header. 2025-09-03 introduced data sources. */
    apiVersion: z.string().default("2025-09-03"),
    requestsPerSecond: z.number().positive().default(3),
    /** Pages and databases exported at once (requests stay within requestsPerSecond). */
    concurrency: z.number().int().positive().default(6),
    /** For trial runs: export at most this many rows per data source. Relations to rows left out are dropped and reported. */
    maxRowsPerDatabase: z.number().int().positive().optional(),
    /** Read comments on blocks too (one request per block); off makes exports faster. */
    blockComments: z.boolean().default(true),
  }),
  confluence: z.object({
    /** Site URL, e.g. https://example.atlassian.net. Overridden by --base-url or CONFLUENCE_BASE_URL. */
    baseUrl: z.string().url().optional(),
    /** Numeric space id (v2 API). */
    spaceId: z.string(),
    /** Parent page id under which roots are created. Defaults to the space homepage. */
    rootParentId: z.string().optional(),
    /** Upper bound; the pace halves on every 429 and recovers gradually. */
    requestsPerSecond: z.number().positive().default(10),
    /** Pages created or written at once (requests are still limited by requestsPerSecond). */
    concurrency: z.number().int().positive().default(8),
    /**
     * Largest attachment the site accepts, in MB (Confluence Cloud: 100 unless an admin changed
     * it). Larger files are not uploaded: the upload fails with 500 and drops the connection.
     */
    maxAttachmentMB: z.number().positive().default(100),
  }),
  convert: z
    .object({
      /** "adf": native ADF codeBlock. "macro": legacy `code` macro (extension node). */
      codeBlockStyle: z.enum(["adf", "macro"]).default("adf"),
      /** Show an info panel with original author/dates at the top of each page. */
      sourceInfoPanel: z.boolean().default(true),
      /** Label pages and databases with "from-notion" and "notion-<id>" (found with CQL `label = ...`). */
      labels: z.boolean().default(true),
    })
    .default({ codeBlockStyle: "adf", sourceInfoPanel: true, labels: true }),
  authorMode: z.enum(["service-account", "impersonate"]).default("service-account"),
  /** CSV with header: notion_user_id,email,atlassian_account_id */
  userMapPath: z.string().optional(),
  /**
   * Other addresses of the same person, keyed by the Notion email (case ignored). When the
   * Notion email finds no Atlassian account, these are looked up in order.
   */
  emailAliases: z.record(z.string(), z.array(z.string()).min(1)).default({}),
  /**
   * Domains people may also have on the Atlassian side, keyed by the Notion email's domain,
   * e.g. {"example.com": ["example.org"]}: alice@example.com is also tried as alice@example.org.
   * Tried after emailAliases.
   */
  emailDomainAliases: z.record(z.string(), z.array(z.string()).min(1)).default({}),
  restrictions: z.array(RestrictionRule).default([]),
  network: z
    .object({
      /**
       * When Notion or Confluence cannot be reached, requests pause and wait up to this long for
       * it to answer again before failing.
       */
      maxWaitMinutes: z.number().positive().default(30),
    })
    .default({ maxWaitMinutes: 30 }),
  /**
   * Route parts of the Notion tree to other Confluence spaces (nearest rule wins, like
   * `restrictions`); everything else goes to confluence.spaceId. Give spaceId or spaceKey
   * (a personal space key looks like "~accountId"). parentId: page to put the listed roots under.
   */
  spaces: z
    .array(
      z
        .object({ notionIds: z.array(z.string()).min(1), spaceId: z.string().optional(), spaceKey: z.string().optional(), parentId: z.string().optional() })
        .refine((r) => !!r.spaceId !== !!r.spaceKey, { message: "give exactly one of spaceId or spaceKey" }),
    )
    .default([]),
  /**
   * Notion databases to migrate as several Confluence databases. A Confluence database holding
   * more than about 1 MB can no longer be read through the API (413 DATABASE_TOO_LARGE), which
   * n2c needs. Each part gets the same fields and the rows that match its `where`; every row
   * must match exactly one part. Links to the Notion database go to the first part.
   */
  databaseSplits: z
    .array(
      z.object({
        notionId: z.string(),
        /** Status property that `statusGroups` refers to; may be left out when there is only one. */
        statusProperty: z.string().optional(),
        parts: z
          .array(
            z.object({
              /** Stable key of the part (its identity across runs); keep it when changing the suffix. */
              key: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and hyphens"),
              /** Appended to the database title, e.g. " (2025 H1)". */
              titleSuffix: z.string().min(1),
              where: z
                .object({
                  /** Status groups as Notion names them (e.g. "To-do", "In progress", "Complete"). */
                  statusGroups: z.array(z.string()).min(1).optional(),
                  /** Row creation time, ISO date (UTC) or date-time with offset: from (inclusive) and before (exclusive). */
                  createdFrom: isoInstant.optional(),
                  createdBefore: isoInstant.optional(),
                })
                .default({}),
            }),
          )
          .min(2),
      }),
    )
    .refine((a) => new Set(a.map((x) => x.notionId.replace(/-/g, "").toLowerCase())).size === a.length, {
      message: "a database is listed more than once",
    })
    .default([]),
  browser: z
    .object({
      /** auto: try Lightpanda when configured, fall back to Chromium. */
      backend: z.enum(["auto", "chromium", "lightpanda"]).default("auto"),
      headless: z.boolean().default(true),
      /** Playwright channel of the locally installed browser (nothing is downloaded). */
      chromeChannel: z.string().default("chrome"),
      executablePath: z.string().optional(),
      lightpanda: z
        .object({ endpoint: z.string().optional(), binaryPath: z.string().optional(), basePort: z.number().int().optional() })
        .optional(),
      /** Databases processed in parallel. */
      concurrency: z.number().int().positive().default(4),
      /** Rows per CSV import. */
      csvChunkRows: z.number().int().positive().default(200),
      /** Rows per paste. */
      pasteChunkRows: z.number().int().positive().default(50),
    })
    .default({ backend: "auto", headless: true, chromeChannel: "chrome", concurrency: 4, csvChunkRows: 200, pasteChunkRows: 50 }),
  /** `n2c sharing-report`: compares Notion sharing with the restrictions n2c sets. */
  sharing: z
    .object({
      /** Origin of the Notion web app the user logs in to. */
      notionOrigin: z.string().url().default("https://app.notion.com"),
      /**
       * Confluence group id for Notion groups and teamspaces (keyed by Notion id or name) and for
       * "workspace" (everyone in the Notion workspace). Used to check that access carries over.
       */
      principalMap: z.record(z.string(), z.string()).default({}),
    })
    .default({ notionOrigin: "https://app.notion.com", principalMap: {} }),
  outDir: z.string().default("out"),
  statePath: z.string().default("n2c.state.json"),
  /**
   * State files of other spaces migrated with n2c (relative to this config). Links and mentions
   * to their pages resolve to those Confluence pages; the next `import` rewrites the bodies whose
   * links now go there. Read only. Glob patterns match the spaces migrated so far
   * (`expandLinkStates`).
   */
  linkStates: z.array(z.string()).default([]),
});
export type Config = z.infer<typeof ConfigSchema>;

/**
 * Reads and checks a config file. Relative paths in it (outDir, statePath, linkStates, userMapPath, browser.executablePath, and
 * lightpanda.binaryPath unless a bare command name) are relative to the file, so a directory per space can hold its config,
 * export, state and user map side by side and be run from anywhere with `-c`.
 */
export async function loadConfig(path: string): Promise<Config> {
  const parsed = ConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const config = resolveConfigPaths(parsed, dirname(path));
  // Before, these were relative to the working directory. Stop rather than start an empty state
  // next to the config while the old one sits here: the import would create duplicates.
  for (const key of ["statePath", "outDir"] as const) {
    const before = parsed[key];
    if (isAbsolute(before) || resolve(before) === resolve(config[key])) continue;
    if (existsSync(before) && !existsSync(config[key]))
      throw new Error(
        `${key} "${before}" is now read relative to the config file, as ${config[key]}, which does not exist, while ${before} does here. ` +
          `Move it next to the config, or give an absolute path.`,
      );
  }
  return config;
}

/** Makes the paths of a parsed config relative to `baseDir` (kept short: relative to the working directory). */
export function resolveConfigPaths(config: Config, baseDir: string): Config {
  const at = (p: string) => (isAbsolute(p) ? p : relative(process.cwd(), resolve(baseDir, p)) || ".");
  // A bare command name ("lightpanda") is looked up on PATH, not a file next to the config.
  // Playwright's executablePath is not looked up on PATH, so it is always a path.
  const program = (p: string) => (/[\\/]/.test(p) ? at(p) : p);
  const lightpanda = config.browser.lightpanda;
  return {
    ...config,
    outDir: at(config.outDir),
    statePath: at(config.statePath),
    linkStates: config.linkStates.map(at),
    ...(config.userMapPath !== undefined ? { userMapPath: at(config.userMapPath) } : {}),
    browser: {
      ...config.browser,
      ...(config.browser.executablePath !== undefined ? { executablePath: at(config.browser.executablePath) } : {}),
      ...(lightpanda ? { lightpanda: { ...lightpanda, ...(lightpanda.binaryPath !== undefined ? { binaryPath: program(lightpanda.binaryPath) } : {}) } } : {}),
    },
  };
}

/** A value the CLI needs: read from an environment variable, otherwise asked on the terminal. */
export interface SettingSpec {
  envName: string;
  /** Question shown on the terminal. */
  label: string;
  /** Hide typed characters (tokens). URLs and emails are shown. */
  secret: boolean;
  /** Used after the env var and before prompting (e.g. --base-url or the config file). */
  fallback?: string;
}

export const SETTINGS = {
  notionToken: { envName: "NOTION_TOKEN", label: "Notion integration token", secret: true },
  confluenceEmail: { envName: "CONFLUENCE_EMAIL", label: "Atlassian account email", secret: false },
  confluenceApiToken: { envName: "CONFLUENCE_API_TOKEN", label: "Atlassian API token", secret: true },
} as const satisfies Record<string, SettingSpec>;

/**
 * Resolution order: environment variable, then `fallback`, then a prompt on the terminal.
 * Without a terminal (CI) a missing value is an error that names the env var.
 */
export async function resolveSetting(spec: SettingSpec, env: NodeJS.ProcessEnv, prompt: Prompter): Promise<string> {
  const v = env[spec.envName]?.trim() || spec.fallback?.trim() || (await prompt(`${spec.label}: `, { secret: spec.secret }));
  if (!v) throw new Error(`${spec.label} is not set: set ${spec.envName} or run in a terminal to be prompted`);
  // Checked without echoing the value: a secret must not reach the terminal or logs.
  if (spec.secret) {
    const problem = secretProblem(v);
    if (problem) throw new Error(`${spec.label} ${problem}; give the token alone (no "Bearer ", quotes or extra lines)`);
  }
  return v;
}

/** Site URL: --base-url, then CONFLUENCE_BASE_URL, then confluence.baseUrl, then a prompt. Normalized to the origin. */
export async function resolveBaseUrl(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
  config: { confluence?: { baseUrl?: string } } | undefined,
  prompt: Prompter,
): Promise<string> {
  const v = flag ?? (await resolveSetting(
    {
      envName: "CONFLUENCE_BASE_URL",
      label: "Confluence site (e.g. your-site.atlassian.net)",
      secret: false,
      fallback: config?.confluence?.baseUrl,
    },
    env,
    prompt,
  ));
  const u = new URL(/^https?:\/\//.test(v) ? v : `https://${v}`);
  return `${u.protocol}//${u.host}`;
}

/**
 * Why a token cannot be sent as is, described without its value (it must not reach the
 * terminal or logs). Tokens are printable ASCII without spaces.
 */
export function secretProblem(v: string): string | undefined {
  if (/\s/.test(v)) return "contains spaces or line breaks";
  const odd = [...v].filter((c) => c < "!" || c > "~");
  if (odd.length) {
    const kinds = [...new Set(odd.map((c) => (c < " " || c === "\x7f" ? "control characters (e.g. from pasting)" : "non-ASCII characters (e.g. full-width)")))];
    return `contains ${odd.length} ${kinds.join(" and ")} (${v.length} characters in all)`;
  }
  return undefined;
}
