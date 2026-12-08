import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExportedBlock, ExportedDatabase, ExportedPage } from "./notion/model.js";
import { exportPaths } from "./notion/exporter.js";
import { normalizeNotionId } from "./notion/ids.js";

/** Read-only view over a local Notion export, with parent resolution. */
export class ExportStore {
  readonly pages = new Map<string, ExportedPage>();
  readonly databases = new Map<string, ExportedDatabase>();
  /** data source id -> database id */
  readonly dataSourceToDb = new Map<string, string>();
  /** block id -> page id containing it (for pages whose parent is a block) */
  readonly blockToPage = new Map<string, string>();

  static async load(outDir: string): Promise<ExportStore> {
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
    return s;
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
    this.databases.set(db.id, db);
    for (const ds of db.dataSources) this.dataSourceToDb.set(normalizeNotionId(ds.id), db.id);
  }

  /** The Notion object (page or database) that should be the Confluence parent. */
  parentOf(obj: ExportedPage | ExportedDatabase): string | undefined {
    const { type, id } = obj.parent;
    if (!id) return undefined;
    if (type === "page_id" || type === "database_id") return id;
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
