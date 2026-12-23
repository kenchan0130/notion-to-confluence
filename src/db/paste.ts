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
    // Line breaks become <br>: in a plain text node HTML treats them as spaces, and the grid
    // stored them so (seen 2026-12-12). The <br> is an element, never text, so it cannot show up
    // as the characters "<br>". The grid keeps it as a line break (verified 2026-12-12).
    case "text":
      return textWithBreaks(csvText(v));
    // The grid takes a pasted checkbox only from a cell marked as a checkbox value, and reads it
    // as checked when the cell's text is exactly "☑" (its own copy format, "☐" when unchecked).
    // Plain "true" was ignored: rows repaired by paste stayed unchecked (seen 2026-12-23). Read
    // from the grid's code (getShouldApplyPastedValue, checkbox parseFromHtml), 2026-12-23.
    case "checkbox":
      return [valueSpan("checkbox", [{ type: "text", value: v.value ? "☑" : "☐" }])];
    case "date":
    // TODO(verify): number and hyperlink paste formats; plain text like the CSV assumed.
    case "number":
    case "hyperlink": {
      const text = csvText(v);
      return text ? [{ type: "text", value: text }] : [];
    }
  }
}

/** Text as hast nodes, each line break a <br> element. */
function textWithBreaks(text: string): ElementContent[] {
  const out: ElementContent[] = [];
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      if (i) out.push(h("br"));
      if (line) out.push({ type: "text", value: line });
    });
  return out;
}

/** rows × columns of cell content → clipboard `text/html`. */
export function pasteTable(rows: ElementContent[][][]): string {
  const table = h("table", [h("tbody", rows.map((r) => h("tr", r.map((cell) => h("td", cell)))))]);
  return toHtml(table, {
    characterReferences: { useNamedReferences: true },
    // The grid's own clipboard writes <ri:user .../> self-closed. The only HTML void element
    // in a cell is the <br> of a line break in text.
    voids: ["ri:user", "br"],
    closeSelfClosing: true,
    tightSelfClosing: true,
  });
}
