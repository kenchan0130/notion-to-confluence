import type { Element, ElementContent } from "hast";
import { h } from "hastscript";
import { toHtml } from "hast-util-to-html";
import { csvText, type CellValue } from "./values.js";

/**
 * Builds the HTML table that the Confluence database grid accepts on paste.
 * The formats were taken from what the grid itself puts on the clipboard when
 * copying cells (verified on a live site, 2026-12-07). Markup is built as a hast
 * tree and serialized by hast-util-to-html, which handles all escaping.
 */

export interface PasteUrls {
  /** e.g. https://confluence.example.com */
  baseUrl: string;
  /** Space key of a migrated page or database, by its Confluence id (objects may sit in different spaces). */
  spaceKeyOf: (confluenceId: string) => string;
}

export const pageUrl = (u: PasteUrls, pageId: string) =>
  `${u.baseUrl}/wiki/spaces/${encodeURIComponent(u.spaceKeyOf(pageId))}/pages/${pageId}`;

export const entryUrl = (u: PasteUrls, databaseId: string, entryId: string) =>
  `${u.baseUrl}/wiki/spaces/${encodeURIComponent(u.spaceKeyOf(databaseId))}/database/${databaseId}?entryId=${encodeURIComponent(entryId)}`;

const valueSpan = (kind: string, children: ElementContent[]): Element =>
  h("span", { dataIsEmpty: "false", className: ["nct-databases-value", `nct-databases-value-${kind}`] }, children);

/** The cell's content as hast nodes (empty array = empty cell). */
export function pasteCell(v: CellValue, u: PasteUrls, ctx: { entryDatabaseId?: string } = {}): ElementContent[] {
  switch (v.kind) {
    case "user":
      if (!v.accountIds.length) return [];
      // Confluence storage-format user link: <ac:link><ri:user ri:account-id="…"/></ac:link>
      return [valueSpan("user", v.accountIds.map((id) => h("ac:link", [h("ri:user", { "ri:account-id": id })])))];
    case "pageLink":
      return v.pages.map((p) => h("a", { href: pageUrl(u, p.id) }, p.title));
    case "entryLink": {
      if (!v.entries.length) return [];
      if (!ctx.entryDatabaseId) throw new Error("entryLink paste needs the target database id");
      const dbId = ctx.entryDatabaseId;
      return [valueSpan("databaseEntry", v.entries.map((e) => h("a", { href: entryUrl(u, dbId, e.entryId) }, e.title)))];
    }
    case "select": {
      if (!v.value.length) return [];
      // The grid's own copy format: one option span per tag, separated by spaces. A missing
      // option is created by the paste; names may contain commas (verified 2026-12-08).
      const tags = v.value.map((name) => h("span", { className: ["nct-databases-orderly-select-option-tag"] }, name));
      return [valueSpan("select", tags.flatMap((t, i) => (i ? [{ type: "text" as const, value: " " }, t] : [t])))];
    }
    // CSV columns are pasted only to repair rows that already exist (see Migrator.phaseA): as
    // plain text, the same text the CSV import gets. Text and date verified 2026-12-08.
    case "text":
    case "date":
    // TODO(verify): number, checkbox and hyperlink paste formats; plain text like the CSV assumed.
    // TODO(verify): line breaks in text cells (a plain text node may collapse them).
    case "number":
    case "checkbox":
    case "hyperlink": {
      const text = csvText(v);
      return text ? [{ type: "text", value: text }] : [];
    }
  }
}

/** rows × columns of cell content → clipboard `text/html`. */
export function pasteTable(rows: ElementContent[][][]): string {
  const table = h("table", [h("tbody", rows.map((r) => h("tr", r.map((cell) => h("td", cell)))))]);
  return toHtml(table, {
    characterReferences: { useNamedReferences: true },
    // The grid's own clipboard writes <ri:user .../> self-closed; cells never
    // hold HTML void elements (br, img, ...), so this list can be just ri:user.
    voids: ["ri:user"],
    closeSelfClosing: true,
    tightSelfClosing: true,
  });
}
