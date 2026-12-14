import { convertPage } from "./convert/blocks.js";
import { normalizeNotionId } from "./notion/ids.js";
import { rowPropertiesPrefix } from "./convert/properties.js";
import { createContext, type ConvertWarning } from "./convert/context.js";
import type { ExportStore } from "./export-store.js";
import type { MigrationState } from "./state.js";
import type { UserDirectory } from "./users.js";
import type { Config } from "./config.js";
import { objectBaseTitle, planTitles } from "./titles.js";
import { SpaceRouter } from "./spaces.js";
import { type DatabaseSizeEstimate, largeDatabases } from "./db/size.js";

export interface PlanReport {
  counts: {
    pages: number;
    databaseRows: number;
    databases: number;
    /** Linked database views: shown as their source database, not migrated as databases. */
    linkedViews: number;
    /** Of those, views whose source database is not in the export (left as a note in the page). */
    linkedViewsWithoutSource: number;
    alreadyMigrated: number;
  };
  unmappedUsers: Array<{ notionUserId: string; name?: string; email?: string }>;
  warningsByKind: Record<string, number>;
  warnings: ConvertWarning[];
  tree: string[];
  /** Databases estimated near or over the size Confluence can still read through the API. */
  largeDatabases: DatabaseSizeEstimate[];
  /** Objects whose Notion title is used more than once, with the Confluence title they get. */
  renamedTitles: Array<{ notionId: string; notionTitle: string; confluenceTitle: string }>;
}

/** Offline dry-run: converts every page with all links treated as resolvable and reports problems. */
export function buildPlan(store: ExportStore, state: MigrationState, users: UserDirectory, config: Config, linkedStates: MigrationState[] = []): PlanReport {
  const warnings: ConvertWarning[] = [];
  // Objects another space migrated (`linkStates`): links to them resolve at import.
  // Same rule as the importer: a database there needs its web link (the URL needs the space key).
  const elsewhere = (id: string | undefined) => {
    const m = id ? linkedStates.map((s) => s.get(normalizeNotionId(id))).find(Boolean) : undefined;
    return m && (m.kind !== "database" || m.webui) ? m : undefined;
  };
  const viewElsewhere = (id: string) => {
    const m = elsewhere(store.linkedViewSource(id));
    return m?.kind === "database" && m.webui ? m : undefined;
  };
  const referencedUsers = new Set<string>();
  for (const page of store.pages.values()) {
    referencedUsers.add(page.createdBy);
    referencedUsers.add(page.lastEditedBy);
    const ctx = createContext({
      pageId: page.id,
      codeBlockStyle: config.convert.codeBlockStyle,
      resolveUser: (id, name) => {
        referencedUsers.add(id);
        return users.resolve(id, name);
      },
      resolvePage: (id) => {
        if (store.has(id)) return { url: `planned:${id}` };
        // A link to a linked view goes to the database it shows.
        const target = store.databaseTarget(id);
        if (target.id) return { url: `planned:${target.id}` };
        const other = store.linkedViews.has(normalizeNotionId(id)) ? viewElsewhere(id) : elsewhere(id);
        return other ? { url: `planned:elsewhere:${id}` } : undefined;
      },
      resolveDatabase: (id) => {
        const target = store.databaseTarget(id);
        if (target.id === undefined) {
          const view = store.linkedViews.get(normalizeNotionId(id))?.view;
          return view && viewElsewhere(id) ? { url: `planned:elsewhere:${id}`, isInline: view.isInline } : undefined;
        }
        return { url: `planned:${target.id}`, isInline: target.isInline, title: store.databases.get(target.id)?.title };
      },
      deletedTarget: (notionId) => store.trashedTarget(notionId),
      linkedView: (notionId) => store.linkedViewLinks(notionId),
      resolveMedia: (b) => (b._localFile ? { fileId: "planned", collection: "planned", fileName: b._localFile } : undefined),
    });
    convertPage(page.blocks, ctx, rowPropertiesPrefix(page, store, ctx));
    warnings.push(...ctx.warnings);
  }

  const stale = store.staleExportProblem();
  if (stale) warnings.push({ pageId: "", kind: "other", message: stale });
  for (const [dsId, dbs] of store.contested)
    warnings.push({ pageId: [...dbs][0]!, kind: "other", message: `data source ${dsId} is listed by ${dbs.size} databases: ${[...dbs].join(", ")}` });

  // Like `import`: only databases still to be created; a created one that grew too large fails with a 413 that says so.
  const large = largeDatabases(store, (id) => !!state.get(id));

  const warningsByKind: Record<string, number> = {};
  for (const w of warnings) warningsByKind[w.kind] = (warningsByKind[w.kind] ?? 0) + 1;

  // Nested tree: each object listed directly under its nearest exported parent.
  const all = store.topologicalOrder();
  const childrenOf = new Map<string | undefined, typeof all>();
  for (const o of all) {
    const pid = store.ancestors(o.id).find((a) => store.has(a));
    childrenOf.set(pid, [...(childrenOf.get(pid) ?? []), o]);
  }
  // Offline: spaces given by key are told apart by key (see SpaceRouter.spaceIdFor).
  const router = new SpaceRouter(config, store);
  const titles = planTitles(store, (id) => router.spaceIdFor(id));
  const tree: string[] = [];
  const visit = (pid: string | undefined, depth: number) => {
    for (const o of childrenOf.get(pid) ?? []) {
      const mark = state.get(o.id) ? "✓" : " ";
      const label = o.kind === "database" ? `[DB${o.isInline ? " inline" : ""}] ` : o.parent.type === "data_source_id" ? "[row] " : "";
      tree.push(`${mark} ${"  ".repeat(depth)}${label}${titles.get(o.id) ?? o.title}  (${o.id})`);
      visit(o.id, depth + 1);
    }
  };
  visit(undefined, 0);

  const rows = [...store.pages.values()].filter((p) => p.parent.type === "data_source_id").length;
  return {
    counts: {
      pages: store.pages.size - rows,
      databaseRows: rows,
      databases: store.databases.size,
      linkedViews: store.linkedViews.size,
      linkedViewsWithoutSource: [...store.linkedViews.values()].filter((v) => !v.sourceId && !viewElsewhere(v.view.id)).length,
      alreadyMigrated: state.entries().length,
    },
    unmappedUsers: [...referencedUsers]
      .map((id) => users.get(id) ?? { notionUserId: id })
      .filter((u) => !u.accountId)
      .map((u) => ({ notionUserId: u.notionUserId, name: u.name, email: u.email })),
    warningsByKind,
    warnings,
    largeDatabases: large,
    tree,
    renamedTitles: all
      // Trimming and "Untitled" are not renames; only titles changed to stay unique are.
      .filter((o) => titles.get(o.id) !== objectBaseTitle(o))
      .map((o) => ({ notionId: o.id, notionTitle: o.title, confluenceTitle: titles.get(o.id)! })),
  };
}
