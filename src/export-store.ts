import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExportedBlock, ExportedDatabase, ExportedPage } from "./notion/model.js";
import { exportPaths } from "./notion/exporter.js";
import { compactNotionId, normalizeNotionId } from "./notion/ids.js";
import { type DatabaseSplit, splitDatabase } from "./split.js";
import { loadLinkTargets } from "./notion/link-targets.js";

/** Read-only view over a local Notion export, with parent resolution. */
export class ExportStore {
  readonly pages = new Map<string, ExportedPage>();
  /** Databases to migrate. Linked database views are kept apart, in `linkedViews`. */
  readonly databases = new Map<string, ExportedDatabase>();
  /**
   * Linked database views: view id -> the database it shows, or undefined when that database is
   * not in the export. A view is not migrated as a database of its own; pages that hold it show
   * the source database instead.
   */
  readonly linkedViews = new Map<string, { view: ExportedDatabase; sourceId: string | undefined }>();
  /** data source id -> database id (the database that owns it, not a view of it) */
  readonly dataSourceToDb = new Map<string, string>();
  /**
   * Data source id -> every database listing it, when more than one does. Only an export made
   * before linked views were told apart has these; `export --update` records which is which.
   */
  readonly contested = new Map<string, Set<string>>();
  /** block id -> page id containing it (for pages whose parent is a block) */
  readonly blockToPage = new Map<string, string>();
  /** Split databases (see `databaseSplits`): Notion database id -> its parts' ids, in config order. */
  readonly splits = new Map<string, string[]>();
  /** Row of a split database -> the part it belongs to. */
  private readonly rowPart = new Map<string, string>();
  /** Link targets found in the Notion trash by `check-links` (see link-targets.ts). */
  readonly trashedTargets = new Map<string, { title?: string }>();

  static async load(outDir: string, opts: { splits?: readonly DatabaseSplit[] } = {}): Promise<ExportStore> {
    const p = exportPaths(outDir);
    const s = new ExportStore();
    for (const f of await safeReaddir(p.pages)) {
      if (!f.endsWith(".json")) continue;
      s.addPage(JSON.parse(await readFile(join(p.pages, f), "utf8")));
    }
    for (const f of await safeReaddir(p.databases)) {
      if (!f.endsWith(".json")) continue;
      s.addDatabase(JSON.parse(await readFile(join(p.databases, f), "utf8")));
    }
    s.resolveLinkedViews();
    for (const split of opts.splits ?? []) s.applySplit(split);
    for (const [id, t] of Object.entries((await loadLinkTargets(outDir)).trashed)) s.trashedTargets.set(normalizeNotionId(id), t.title ? { title: t.title } : {});
    return s;
  }

  /**
   * Replaces a database by its parts (see `splitDatabase`). Its data sources stay mapped to the
   * first part, so links and relations to the database land there; rows go to their own part.
   */
  applySplit(split: DatabaseSplit) {
    const id = normalizeNotionId(split.notionId);
    const db = this.databases.get(id);
    if (!db) throw new Error(`databaseSplits: database ${split.notionId} is not in the export`);
    const dsIds = new Set(db.dataSources.map((ds) => normalizeNotionId(ds.id)));
    const listed = new Set(db.dataSources.flatMap((ds) => ds.rowIds.map(normalizeNotionId)));
    // A row page the database file does not list could not be placed in a part.
    const stray = [...this.pages.values()].filter((p) => p.parent.type === "data_source_id" && p.parent.id && dsIds.has(normalizeNotionId(p.parent.id)) && !listed.has(p.id));
    if (stray.length)
      throw new Error(`databaseSplits for "${db.title}" (${db.id}): ${stray.length} row pages are not listed by the database (${stray.slice(0, 5).map((p) => p.id).join(", ")}); run \`export --update\``);
    const { parts, rowPart } = splitDatabase(db, split, (rowId) => this.pages.get(rowId));
    this.databases.delete(id);
    for (const p of parts) this.databases.set(p.id, p);
    for (const ds of db.dataSources) this.dataSourceToDb.set(normalizeNotionId(ds.id), parts[0]!.id);
    for (const [row, part] of rowPart) this.rowPart.set(row, part);
    this.splits.set(id, parts.map((p) => p.id));
  }

  private splitRefs?: string[];
  private readonly splitRefCache = new Map<string, boolean>();

  /**
   * Every row of a database, and of all parts when it is split: columns are planned from these,
   * so all parts of a split database get the same column types.
   */
  allRowsOf(db: ExportedDatabase): ExportedPage[] {
    const root = db.splitOf ?? db.id;
    if (!this.rowsByRoot) {
      // Built once: databases and splits are set up before anything plans columns.
      const byRoot = new Map<string, Set<string>>();
      for (const d of this.databases.values()) {
        const ids = byRoot.get(d.splitOf ?? d.id) ?? new Set<string>();
        for (const ds of d.dataSources) for (const id of ds.rowIds) ids.add(normalizeNotionId(id));
        byRoot.set(d.splitOf ?? d.id, ids);
      }
      this.rowsByRoot = new Map([...byRoot].map(([k, ids]) => [k, [...ids].map((id) => this.pages.get(id)).filter((p): p is ExportedPage => !!p)]));
    }
    return this.rowsByRoot.get(root) ?? [];
  }
  private rowsByRoot?: Map<string, ExportedPage[]>;

  /**
   * Whether a page's content names a split database or a linked view of one (as a link,
   * mention or embed), by id in dashed or compact form.
   */
  referencesSplit(page: ExportedPage): boolean {
    if (!this.splits.size) return false;
    this.splitRefs ??= [...this.splits.keys()]
      .flatMap((db) => [db, ...[...this.linkedViews].filter(([, v]) => v.sourceId === db).map(([viewId]) => viewId)])
      .flatMap((id) => [id, compactNotionId(id)]);
    let hit = this.splitRefCache.get(page.id);
    if (hit === undefined) {
      const text = JSON.stringify([page.blocks, page.properties]).toLowerCase();
      hit = this.splitRefs.some((id) => text.includes(id));
      this.splitRefCache.set(page.id, hit);
    }
    return hit;
  }

  /**
   * The id to use for a Notion id: for a split database its first part, else the id itself
   * (normalized). Links and mentions of a split database go there.
   */
  canonicalId(id: string): string {
    const nid = normalizeNotionId(id);
    return this.splits.get(nid)?.[0] ?? nid;
  }

  addPage(page: ExportedPage) {
    this.pages.set(page.id, page);
    const walk = (blocks: ExportedBlock[]) => {
      for (const b of blocks) {
        this.blockToPage.set(normalizeNotionId(b.id), page.id);
        if (b._children) walk(b._children);
      }
    };
    walk(page.blocks);
  }

  addDatabase(db: ExportedDatabase) {
    // No data source: a view of a database the integration cannot see (also in older exports).
    if (db.linkedView || db.dataSources.length === 0) {
      this.linkedViews.set(db.id, { view: db, sourceId: db.linkedView?.sourceDatabaseId });
      return;
    }
    this.databases.set(db.id, db);
    for (const ds of db.dataSources) {
      const dsId = normalizeNotionId(ds.id);
      const claimed = this.dataSourceToDb.get(dsId);
      if (claimed === undefined || claimed === db.id) {
        this.dataSourceToDb.set(dsId, db.id);
        continue;
      }
      // Keep the first claim, so that rows stay under one database whatever the load order.
      const all = this.contested.get(dsId) ?? new Set([claimed]);
      this.contested.set(dsId, all.add(db.id));
    }
  }

  /**
   * Why this export cannot be migrated as it is, or undefined. An export made before linked
   * views were told apart may hold views as databases (with copies of their source's rows);
   * `export --update` reads every database again and fixes it.
   */
  staleExportProblem(): string | undefined {
    const unknown = [...this.databases.values()].filter((db) => db.dataSources.some((ds) => !ds.databaseId)).length;
    if (!this.contested.size && !unknown) return undefined;
    const what = this.contested.size
      ? `${this.contested.size} data sources are listed by several databases`
      : `${unknown} databases were exported without the owner of their data sources`;
    return `${what}: the export predates linked-view detection, so linked views could be migrated as copies. Run \`export --update\` first.`;
  }

  /** Drops views whose source database is not in the export to "source not migrated"; call after adding everything. */
  resolveLinkedViews() {
    for (const v of this.linkedViews.values()) if (v.sourceId && !this.databases.has(v.sourceId) && !this.splits.has(v.sourceId)) v.sourceId = undefined;
  }

  /** A link target that `check-links` found in the Notion trash and that is not in the export. */
  trashedTarget(id: string): { title?: string } | undefined {
    const nid = normalizeNotionId(id);
    return this.has(nid) ? undefined : this.trashedTargets.get(nid);
  }

  /**
   * The database a linked view shows, as the export recorded it, also when that database is not
   * in this export (another space may have migrated it). `undefined` for anything else.
   */
  linkedViewSource(id: string): string | undefined {
    const source = this.linkedViews.get(normalizeNotionId(id))?.view.linkedView?.sourceDatabaseId;
    return source ? normalizeNotionId(source) : undefined;
  }

  /**
   * Notion URLs of a linked view and of the database it shows (when known), for notes in pages.
   * `sourceExported`: that database is in the export, so it is being migrated.
   */
  linkedViewLinks(id: string): { notionUrl: string; sourceNotionUrl?: string; sourceExported: boolean } | undefined {
    const v = this.linkedViews.get(normalizeNotionId(id));
    if (!v) return undefined;
    const source = v.view.linkedView?.sourceDatabaseId;
    const exported = source ? this.databases.get(this.canonicalId(source)) : undefined;
    // Notion opens any object by its bare id; the exported database has its own URL.
    const sourceNotionUrl = exported?.url || (source ? `https://www.notion.so/${source.replace(/-/g, "")}` : undefined);
    return { notionUrl: v.view.url, ...(sourceNotionUrl ? { sourceNotionUrl } : {}), sourceExported: !!exported };
  }

  /**
   * The database to show for a database id in a page body: the database itself, or for a linked
   * view the database it shows (with the view's own inline flag). `undefined` when neither is
   * in the export; `linkedView` then says whether it was a view.
   */
  databaseTarget(id: string): { id: string; isInline: boolean } | { id: undefined; linkedView: boolean } {
    const nid = this.canonicalId(id);
    const db = this.databases.get(nid);
    if (db) return { id: nid, isInline: db.isInline };
    const v = this.linkedViews.get(nid);
    if (v?.sourceId) return { id: this.canonicalId(v.sourceId), isInline: v.view.isInline };
    return { id: undefined, linkedView: !!v };
  }

  /** The Notion object (page or database) that should be the Confluence parent. */
  parentOf(obj: ExportedPage | ExportedDatabase): string | undefined {
    const part = this.rowPart.get(obj.id);
    if (part) return part;
    const { type, id } = obj.parent;
    if (!id) return undefined;
    if (type === "page_id" || type === "database_id") return this.canonicalId(id);
    if (type === "data_source_id") return this.dataSourceToDb.get(id);
    if (type === "block_id") return this.blockToPage.get(id);
    return undefined;
  }

  /** Ancestors from nearest to root (Notion ids). */
  ancestors(id: string): string[] {
    const out: string[] = [];
    let cur = this.pages.get(id) ?? this.databases.get(id);
    const seen = new Set<string>();
    while (cur) {
      const pid = this.parentOf(cur);
      if (!pid || seen.has(pid)) break;
      seen.add(pid);
      out.push(pid);
      cur = this.pages.get(pid) ?? this.databases.get(pid);
    }
    return out;
  }

  /** Objects ordered so that parents come before children. */
  topologicalOrder(): Array<ExportedPage | ExportedDatabase> {
    const all = [...this.databases.values(), ...this.pages.values()];
    const depth = (o: ExportedPage | ExportedDatabase) => this.ancestors(o.id).filter((a) => this.has(a)).length;
    return all
      .map((o) => ({ o, d: depth(o) }))
      .sort((a, b) => a.d - b.d || a.o.id.localeCompare(b.o.id))
      .map((x) => x.o);
  }

  has(id: string) {
    return this.pages.has(id) || this.databases.has(id);
  }
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
