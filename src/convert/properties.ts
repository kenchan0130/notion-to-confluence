import { propertyText } from "../db/values.js";
import type { ExportStore } from "../export-store.js";
import type { ExportedPage, RichText } from "../notion/model.js";
import { link, paragraph, text, webUrl, type AdfNode } from "./adf.js";
import type { ConvertContext } from "./context.js";
import { convertRichText } from "./richtext.js";

type Prop = { type: string; [k: string]: unknown };

/**
 * The table for a row page whose database is not migrated (only the page is, e.g. listed in
 * rootIds): there is no database entry to hold its properties. Empty for any other page.
 */
export function rowPropertiesPrefix(page: ExportedPage, store: ExportStore, ctx: ConvertContext): AdfNode[] {
  if (!isRowWithoutDatabase(page, store)) return [];
  const table = propertiesTable(page, ctx);
  return table ? [table] : [];
}

export function isRowWithoutDatabase(page: ExportedPage, store: ExportStore): boolean {
  return page.parent.type === "data_source_id" && !store.parentOf(page);
}

/**
 * The properties of a database row as a two-column table (name, value), for a row page whose
 * database is not migrated: without it they would be lost. Empty values and the title are
 * left out; undefined when nothing is left.
 */
export function propertiesTable(page: ExportedPage, ctx: ConvertContext): AdfNode | undefined {
  const rows: AdfNode[] = [];
  for (const [name, prop] of Object.entries(page.properties ?? {}) as Array<[string, Prop]>) {
    if (prop.type === "title") continue;
    const value = propertyValue(prop, ctx);
    if (!value.length) continue;
    rows.push({
      type: "tableRow",
      content: [
        { type: "tableHeader", attrs: {}, content: [paragraph([text(name)])] },
        { type: "tableCell", attrs: {}, content: [paragraph(value)] },
      ],
    });
  }
  return rows.length ? { type: "table", attrs: { isNumberColumnEnabled: false, layout: "default" }, content: rows } : undefined;
}

function propertyValue(p: Prop, ctx: ConvertContext): AdfNode[] {
  switch (p.type) {
    case "rich_text":
      return convertRichText(p.rich_text as RichText[], ctx);
    case "people":
    case "created_by":
    case "last_edited_by": {
      const users = p.type === "people" ? ((p.people as Array<{ id: string; name?: string }>) ?? []) : [p[p.type] as { id: string; name?: string }].filter(Boolean);
      return joined(
        users.map((u) => {
          const r = ctx.resolveUser(u.id, u.name);
          return r.accountId ? { type: "mention", attrs: { id: r.accountId, text: `@${r.name}` } } : text(r.name);
        }),
      );
    }
    case "relation": {
      const ids = ((p.relation as Array<{ id: string }>) ?? []).map((r) => r.id);
      const cards: AdfNode[] = [];
      for (const id of ids) {
        const hit = ctx.resolvePage(id);
        if (hit) cards.push({ type: "inlineCard", attrs: { url: hit.url } });
      }
      const missing = ids.length - cards.length;
      return joined(missing ? [...cards, text(`${missing} related page(s) not in Confluence`)] : cards);
    }
    case "url": {
      const raw = String(p.url ?? "");
      const url = webUrl(raw);
      return raw ? [text(raw, url ? [link(url)] : undefined)] : [];
    }
    default: {
      const s = propertyText(p);
      return s ? [text(s)] : [];
    }
  }
}

function joined(nodes: AdfNode[]): AdfNode[] {
  return nodes.flatMap((n, i) => (i ? [text(", "), n] : [n]));
}
