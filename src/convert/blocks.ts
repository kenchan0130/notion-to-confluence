import type { ExportedBlock, RichText } from "../notion/model.js";
import { plainText } from "../notion/model.js";
import {
  type AdfDoc,
  type AdfNode,
  databaseEmbed,
  doc,
  inlineContent,
  link,
  macro,
  nodeText,
  paragraph,
  text,
  webUrl,
} from "./adf.js";
import type { ConvertContext } from "./context.js";
import { mapLanguage } from "./languages.js";
import { convertRichText, DELETED_MARKER } from "./richtext.js";
import { normalizeNotionId } from "../notion/ids.js";
import { type BlockContainer, disallowedChildren } from "./schema.js";

type Payload = { rich_text?: RichText[]; color?: string; [k: string]: unknown };

/** Where the converted nodes will be placed; drives schema-safe degrading. */
type Container = "doc" | BlockContainer;

export function convertPage(blocks: ExportedBlock[], ctx: ConvertContext, prefix: AdfNode[] = []): AdfDoc {
  const content = [...prefix, ...convertBlocks(blocks, ctx, "doc")];
  return doc(content.length ? content : [paragraph()]);
}

export function convertBlocks(blocks: ExportedBlock[], ctx: ConvertContext, container: Container): AdfNode[] {
  const out: AdfNode[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i]!;
    // Group consecutive list items of the same kind into one list node.
    if (b.type === "bulleted_list_item" || b.type === "numbered_list_item" || b.type === "to_do") {
      const group: ExportedBlock[] = [];
      while (i < blocks.length && blocks[i]!.type === b.type) group.push(blocks[i++]!);
      out.push(...convertList(b.type, group, ctx, container));
      continue;
    }
    out.push(...convertBlock(b, ctx, container));
    i++;
  }
  return fitInto(out, container, ctx);
}

function payload(b: ExportedBlock): Payload {
  return (b[b.type] ?? {}) as Payload;
}

function inline(b: ExportedBlock, ctx: ConvertContext): AdfNode[] {
  return convertRichText(payload(b).rich_text, ctx);
}

function children(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  return b._children?.length ? convertBlocks(b._children, ctx, container) : [];
}

function convertBlock(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  const p = payload(b);
  switch (b.type) {
    case "paragraph": {
      const para = paragraph(inline(b, ctx));
      // Notion allows children under a paragraph (indentation). Flatten them after it.
      return [para, ...children(b, ctx, container)];
    }
    case "heading_1":
    case "heading_2":
    case "heading_3":
    case "heading_4": {
      const level = Number(b.type.slice(-1));
      const heading: AdfNode = { type: "heading", attrs: { level }, content: inline(b, ctx) };
      if (p.is_toggleable && b._children?.length) {
        // Toggle heading -> expand titled with the heading text.
        return expandNode(plainText(p.rich_text), b, ctx, container);
      }
      return [heading];
    }
    case "quote":
      return [{ type: "blockquote", content: [paragraph(inline(b, ctx)), ...children(b, ctx, "blockquote")] }];
    case "callout":
      return calloutNodes(b, ctx, container);
    case "toggle":
      return expandNode(plainText(p.rich_text), b, ctx, container);
    case "divider":
      return [{ type: "rule" }];
    case "code":
      return [codeNode(b, ctx, container)];
    case "equation":
      ctx.warn({ blockId: b.id, kind: "other", message: "equation block migrated as a LaTeX code block" });
      return [{ type: "codeBlock", attrs: { language: "latex" }, content: [text(String(p.expression ?? ""))] }];
    case "table":
      return [tableNode(b, ctx)];
    case "column_list":
      return columnsNode(b, ctx, container);
    case "synced_block":
      return children(b, ctx, container);
    case "transcription":
      return transcriptionNodes(b, ctx, container);
    case "table_of_contents":
      return [macro("toc", {}, "Table of Contents")];
    case "breadcrumb":
      return [];
    case "bookmark":
    case "embed":
    case "link_preview":
      return linkCardNodes(b, ctx);
    case "image":
    case "file":
    case "pdf":
    case "video":
    case "audio": {
      const m = mediaNode(b, ctx);
      return m ? [m] : [];
    }
    case "child_database": {
      // Inline database → embed at this position (the database itself is a
      // child of this page). Full-page child database → link, as Notion shows it.
      const title = String(p.title ?? "");
      const db = ctx.resolveDatabase(b.id);
      const view = ctx.linkedView?.(b.id);
      if (db) {
        const shown = db.isInline ? databaseEmbed(db.url) : paragraph([{ type: "inlineCard", attrs: { url: db.url } }]);
        // A linked view shows its source database; say so, since its filters and sorts are gone.
        return view ? [linkedViewNote(view, container, { url: db.url, ...(db.title ? { title: db.title } : {}) }), shown] : [shown];
      }
      // A source that is part of the migration but has no Confluence database (yet): say so plainly.
      if (view && !view.sourceExported) {
        ctx.warn({ blockId: b.id, kind: "unresolved-link", message: `linked database view; its source database is not migrated: ${title || b.id}` });
        return [linkedViewNote(view, container)];
      }
      ctx.warn({ blockId: b.id, kind: "unresolved-link", message: `database not migrated: ${title || b.id}` });
      return [paragraph([text(`🗂 ${title || b.id}`)])];
    }
    case "child_page":
    case "link_to_page": {
      const lp = p as { type?: string; page_id?: string; database_id?: string };
      if (b.type === "link_to_page" && lp.database_id) {
        // Linked database view → embed the already migrated database.
        const db = ctx.resolveDatabase(lp.database_id);
        if (db) return [databaseEmbed(db.url)];
      }
      const targetId = b.type === "link_to_page" ? String(lp.page_id ?? lp.database_id) : b.id;
      const title = b.type === "link_to_page" ? undefined : String(p.title ?? "");
      const hit = ctx.resolvePage(targetId);
      if (hit) return [paragraph([{ type: "inlineCard", attrs: { url: hit.url } }])];
      const target = normalizeNotionId(targetId);
      const deleted = ctx.deletedTarget?.(target);
      if (deleted) {
        // A link_to_page block has no title of its own; check-links recorded the page's.
        const name = title || deleted.title || "Untitled";
        ctx.warn({ blockId: b.id, kind: "deleted-link", message: `link to a page deleted in Notion: ${name} (${target})`, targetId: target });
        return [paragraph([text(`📄 ${name}${DELETED_MARKER}`)])];
      }
      ctx.warn({ blockId: b.id, kind: "unresolved-link", message: `link target not migrated: ${title ?? targetId}`, targetId: target });
      return [paragraph([text(`📄 ${title || targetId}`)])];
    }
    case "unsupported": {
      // The API names the real type in `block_type` (button, form, …).
      const kind = String((p as { block_type?: unknown }).block_type ?? "");
      // Left behind by duplicating a page: no content, and Notion shows nothing for it (seen on a
      // live workspace, 2026-12-13).
      if (INVISIBLE_UNSUPPORTED.has(kind)) return [];
      return [unsupportedNote(b, kind || "unknown", ctx, container)];
    }
    default:
      return [unsupportedNote(b, b.type, ctx, container)];
  }
}

/** Types the API reports as `unsupported` that Notion itself does not show. */
const INVISIBLE_UNSUPPORTED = new Set(["copy_indicator"]);

/** A note where a block could not be migrated: its Notion type and a link to it in Notion. */
function unsupportedNote(b: ExportedBlock, kind: string, ctx: ConvertContext, container: Container): AdfNode {
  ctx.warn({ blockId: b.id, kind: "unsupported-block", message: `unsupported block: ${kind}` });
  const url = `https://www.notion.so/${ctx.pageId.replaceAll("-", "")}#${b.id.replaceAll("-", "")}`;
  const content = [text(`A Notion ${kind} block was here and could not be migrated. `), text("Open it in Notion", [link(url)])];
  if (!PANEL_CONTAINERS.has(container)) return paragraph([text("⚠️ "), ...content]);
  return { type: "panel", attrs: { panelType: "warning" }, content: [paragraph(content)] };
}

/** Containers a panel may go into; elsewhere (list items, quotes, callouts) a note is a plain paragraph. */
const PANEL_CONTAINERS = new Set<Container>(["doc", "layoutColumn", "expand", "nestedExpand", "tableCell"]);

/**
 * What a reader needs where a Notion linked database view was: that it was a view, where its
 * data now is (the migrated database), and the view itself in Notion.
 */
function linkedViewNote(
  view: { notionUrl: string; sourceNotionUrl?: string; sourceExported?: boolean },
  container: Container,
  migrated?: { url: string; title?: string },
): AdfNode {
  const content: AdfNode[] = migrated
    ? [
        text("A Notion database view was here. It shows the database "),
        text(migrated.title || "the migrated database", [link(migrated.url)]),
        text(" without the view's filters and sorts. "),
        text("Open the view in Notion", [link(view.notionUrl)]),
      ]
    : [
        text("A Notion database view was here and could not be migrated: the database it shows is not part of the migration. "),
        text("Open the view in Notion", [link(view.notionUrl)]),
        ...(view.sourceNotionUrl ? [text(" · "), text("the database in Notion", [link(view.sourceNotionUrl)])] : []),
      ];
  if (!PANEL_CONTAINERS.has(container)) return paragraph([text(migrated ? "🗂 " : "⚠️ "), ...content]);
  return { type: "panel", attrs: { panelType: migrated ? "info" : "warning" }, content: [paragraph(content)] };
}

/**
 * Notion AI meeting notes: a title, then the summary, notes and transcript sections (each a
 * block whose children hold the text). Each section becomes a toggle; inside a container where
 * a toggle cannot go, `expandNode` shows it unfolded. An empty section is left out.
 * The payload (`title`, `children.summary_block_id` / `notes_block_id` / `transcript_block_id`)
 * was observed in a real export; a section it does not name is titled by its position.
 */
function transcriptionNodes(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  const p = payload(b) as Payload & { title?: RichText[]; children?: Record<string, string> };
  const names: Record<string, string> = {};
  for (const [key, id] of Object.entries(p.children ?? {})) {
    const label = key === "summary_block_id" ? "Summary" : key === "notes_block_id" ? "Notes" : key === "transcript_block_id" ? "Transcript" : undefined;
    if (label && typeof id === "string") names[id.replace(/-/g, "")] = label;
  }
  const title = plainText(p.title);
  const out: AdfNode[] = [paragraph([text(`🎙 ${title || "AI meeting notes"}`, [{ type: "strong" }])])];
  for (const [i, section] of (b._children ?? []).entries()) {
    const label = names[section.id.replace(/-/g, "")] || plainText(payload(section).rich_text) || `Section ${i + 1}`;
    // The section's own text is empty; its content is in its children.
    if (!section._children?.length) continue;
    out.push(...expandNode(label, section, ctx, container));
  }
  return out;
}

function convertList(type: string, items: ExportedBlock[], ctx: ConvertContext, container: Container): AdfNode[] {
  if (type === "to_do") return taskLists(items, ctx, container);
  const listType = type === "bulleted_list_item" ? "bulletList" : "orderedList";
  // A list item cannot hold a table. Where the list's container can, the list ends before a table
  // nested directly under an item, the table follows it as a table, the item's later blocks follow
  // that (their indentation is lost), and the next items start a new list (numbering carried on).
  const split = tableFits(container) && items.some((it) => it._children?.some((k) => k.type === "table"));
  const out: AdfNode[] = [];
  let listItems: AdfNode[] = [];
  let done = 0;
  const flush = () => {
    if (!listItems.length) return;
    const list: AdfNode = { type: listType, content: listItems };
    if (listType === "orderedList" && done > 0) list.attrs = { order: done + 1 };
    out.push(list);
    done += listItems.length;
    listItems = [];
  };
  for (const it of items) {
    const kids = it._children ?? [];
    const cut = split ? kids.findIndex((k) => k.type === "table") : -1;
    const first = paragraph(inline(it, ctx));
    if (cut < 0) {
      listItems.push({ type: "listItem", content: [first, ...children({ ...it, _children: kids }, ctx, "listItem")] });
      continue;
    }
    const before = kids.slice(0, cut);
    listItems.push({ type: "listItem", content: [first, ...(before.length ? convertBlocks(before, ctx, "listItem") : [])] });
    flush();
    ctx.warn({ blockId: it.id, kind: "degraded-nesting", message: "list split around a table nested under a list item (its indentation is lost)" });
    out.push(...convertBlocks(kids.slice(cut), ctx, container));
  }
  flush();
  return out;
}

/** Whether a table may go directly into `container`. */
function tableFits(container: Container): boolean {
  return container === "doc" || !disallowedChildren([{ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [paragraph()] }] }] }], container).size;
}

let localIdCounter = 0;
const localId = () => `n2c-${++localIdCounter}`;

type TaskEntry = { kind: "item"; depth: number; node: AdfNode } | { kind: "blocks"; nodes: AdfNode[] };


/**
 * to_do blocks as taskLists. A taskItem holds inline content only and a taskList holds only
 * taskItems and taskLists, so the children of a to-do are placed as follows, keeping their
 * order: nested to-dos become a nested taskList; text without children, files and bookmarks
 * that come first are added to the item itself (after a line break); any other block ends the
 * taskList, follows it, and the next to-dos start a new taskList at the same depth.
 */
function taskLists(items: ExportedBlock[], ctx: ConvertContext, container: Container): AdfNode[] {
  const entries: TaskEntry[] = [];
  const walk = (todos: ExportedBlock[], depth: number) => {
    for (const it of todos) {
      const p = payload(it);
      const content = inline(it, ctx);
      entries.push({ kind: "item", depth, node: { type: "taskItem", attrs: { localId: localId(), state: p.checked ? "DONE" : "TODO" }, content } });
      const kids = it._children ?? [];
      let folding = true;
      for (let i = 0; i < kids.length; ) {
        const k = kids[i]!;
        if (k.type === "to_do") {
          const run: ExportedBlock[] = [];
          while (i < kids.length && kids[i]!.type === "to_do") run.push(kids[i++]!);
          walk(run, depth + 1);
          folding = false;
          continue;
        }
        const listMarker = k.type === "bulleted_list_item" ? "• " : k.type === "numbered_list_item" ? `${numberIn(kids, i)}. ` : "";
        const folded = folding ? inlineForm(k, ctx, listMarker) : undefined;
        if (folded) {
          // An empty paragraph adds nothing (not even a line break).
          if (folded.length) content.push(...(content.length ? [{ type: "hardBreak" }] : []), ...folded);
          i++;
          continue;
        }
        folding = false;
        const run: ExportedBlock[] = [];
        while (i < kids.length && kids[i]!.type !== "to_do") run.push(kids[i++]!);
        ctx.warn({ blockId: it.id, kind: "degraded-nesting", message: "to-do list split around blocks nested under a to-do item (their indentation is lost)" });
        entries.push({ kind: "blocks", nodes: convertBlocks(run, ctx, container) });
      }
    }
  };
  walk(items, 0);

  const nest = (run: Array<{ depth: number; node: AdfNode }>, base: number): AdfNode[] => {
    const out: AdfNode[] = [];
    for (let i = 0; i < run.length; ) {
      if (run[i]!.depth <= base) {
        out.push(run[i++]!.node);
        continue;
      }
      const start = i;
      while (i < run.length && run[i]!.depth > base) i++;
      out.push({ type: "taskList", attrs: { localId: localId() }, content: nest(run.slice(start, i), base + 1) });
    }
    return out;
  };
  const out: AdfNode[] = [];
  let run: Array<{ depth: number; node: AdfNode }> = [];
  const flush = () => {
    if (run.length) out.push({ type: "taskList", attrs: { localId: localId() }, content: nest(run, 0) });
    run = [];
  };
  for (const e of entries) {
    if (e.kind === "item") run.push(e);
    else {
      flush();
      out.push(...e.nodes);
    }
  }
  flush();
  return out;
}

/** 1-based position of a numbered list item among the numbered items right before it. */
function numberIn(siblings: ExportedBlock[], i: number): number {
  let n = 1;
  while (i - n >= 0 && siblings[i - n]!.type === "numbered_list_item") n++;
  return n;
}

/**
 * Inline nodes standing for a block, for places that take inline content only (a to-do item):
 * text without children, list items (as marked lines; `marker` is the line's prefix), a child
 * page, a non-image file, a bookmark or link. Undefined for anything else.
 */
function inlineForm(b: ExportedBlock, ctx: ConvertContext, marker = ""): AdfNode[] | undefined {
  const p = payload(b) as Payload & { url?: string; type?: string; external?: { url: string } };
  // List items: one line each, marked and indented ("• a", "  • a1"), sub-items included.
  if (b.type === "bulleted_list_item" || b.type === "numbered_list_item") {
    const lines: AdfNode[] = [text(marker), ...inline(b, ctx)];
    const kids = b._children ?? [];
    for (const [i, k] of kids.entries()) {
      const sub = k.type === "bulleted_list_item" || k.type === "numbered_list_item" ? `${"\u00a0".repeat(marker.length)}${k.type === "bulleted_list_item" ? "• " : `${numberIn(kids, i)}. `}` : undefined;
      const folded = sub ? inlineForm(k, ctx, sub) : undefined;
      if (!folded) return undefined;
      lines.push({ type: "hardBreak" }, ...folded);
    }
    return lines;
  }
  if (b._children?.length) return undefined;
  if (b.type === "paragraph") return inline(b, ctx);
  // A caption has no place in an inline node: keep such blocks as blocks.
  if ((p.caption as RichText[] | undefined)?.length) return undefined;
  if (b.type === "child_page") {
    const hit = ctx.resolvePage(b.id);
    return hit ? [{ type: "inlineCard", attrs: { url: hit.url } }] : undefined;
  }
  if (b.type === "bookmark" || b.type === "link_preview" || b.type === "embed") {
    // Caption-less here (see above). An empty one adds nothing; a non-web URL stays as text.
    const raw = String(p.url ?? "").trim();
    const url = webUrl(raw);
    return url ? [{ type: "inlineCard", attrs: { url } }] : raw ? [text(raw)] : [];
  }
  if ((b.type === "file" || b.type === "pdf" || b.type === "audio" || b.type === "video") && p.type !== "external") {
    const m = ctx.resolveMedia(b);
    if (m) return [{ type: "mediaInline", attrs: { type: "file", id: m.fileId, collection: m.collection } }];
  }
  return undefined;
}

function codeNode(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode {
  const p = payload(b);
  // codeBlock accepts plain text only: drop all annotations / links / mentions.
  const code = plainText(p.rich_text);
  const caption = plainText(p.caption as RichText[] | undefined);
  const language = p.language as string | undefined;
  if (ctx.codeBlockStyle === "macro" && (container === "doc" || container === "layoutColumn" || container === "expand")) {
    // Legacy `code` macro: plain-text-body macro. EXPERIMENTAL: verify rendering on a live site.
    const node = macro("code", { language: mapLanguage(language, "macro"), ...(caption ? { title: caption } : {}) }, "Code Block");
    (node.attrs!.parameters as Record<string, unknown>).macroParams = {
      ...((node.attrs!.parameters as { macroParams: object }).macroParams),
      __bodyContent: { value: code },
    };
    node.attrs!.text = code;
    return node;
  }
  const node: AdfNode = { type: "codeBlock", attrs: { language: mapLanguage(language, "adf") } };
  if (code) node.content = [text(code)];
  return node;
}

/**
 * A callout becomes a panel. A panel cannot hold a table, so where the panel's own container can,
 * the callout is split around each table (and, at the top of a page, each column layout holding
 * one): it follows the panel as it is, and the blocks after it continue in a panel of the same look.
 */
function calloutNodes(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  const kids = b._children ?? [];
  // Tables, and (at the top of a page) column layouts holding tables, go between the panels.
  const hasTable = (bs: ExportedBlock[] = []): boolean => bs.some((x) => x.type === "table" || hasTable(x._children));
  const outside = (k: ExportedBlock) => k.type === "table" || (container === "doc" && k.type === "column_list" && hasTable(k._children));
  if (!tableFits(container) || !kids.some(outside)) return [calloutNode(b, ctx)];
  const panel = calloutNode({ ...b, _children: [] }, ctx);
  const out: AdfNode[] = [panel];
  let current = panel;
  let run: ExportedBlock[] = [];
  const flush = () => {
    if (!run.length) return;
    const nodes = convertBlocks(run, ctx, "panel");
    run = [];
    if (!nodes.length) return;
    if (current.content) current.content.push(...nodes);
    else {
      current = { ...panel, content: nodes };
      out.push(current);
    }
  };
  for (const k of kids) {
    if (!outside(k)) {
      run.push(k);
      continue;
    }
    flush();
    out.push(...convertBlocks([k], ctx, container));
    current = { ...panel, content: undefined };
  }
  flush();
  return out;
}

function calloutNode(b: ExportedBlock, ctx: ConvertContext): AdfNode {
  const p = payload(b);
  const color = String(p.color ?? "default").replace(/_background$/, "");
  const panelType =
    color === "red" ? "error" : color === "yellow" || color === "orange" ? "warning" : color === "green" ? "success" : color === "blue" ? "info" : "note";
  const icon = p.icon as { type?: string; emoji?: string } | undefined;
  const attrs: Record<string, unknown> = { panelType };
  if (icon?.type === "emoji" && icon.emoji) {
    attrs.panelType = "custom";
    attrs.panelIconText = icon.emoji;
    attrs.panelColor = { error: "#ffebe6", warning: "#fffae6", success: "#e3fcef", info: "#deebff", note: "#f4f5f7" }[panelType];
  }
  return { type: "panel", attrs, content: [paragraph(inline(b, ctx)), ...children(b, ctx, "panel")] };
}

/** Blocks that cannot go into a nestedExpand (table, toggles, link cards). */
const NOT_IN_NESTED_EXPAND = new Set(["table", "toggle", "bookmark", "embed", "link_preview"]);

function expandNode(title: string, b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  const nested = container !== "doc" && container !== "layoutColumn";
  const type = nested ? "nestedExpand" : "expand";
  // A nestedExpand fits only in an expand or a table cell, and cannot hold tables, toggles or
  // link cards. Rather than lose them, drop the folding: a bold title, then the body in place.
  const kids = b._children ?? [];
  const tooDeep = nested && !(container === "expand" || container === "tableCell");
  const misfit = nested && kids.some((k) => NOT_IN_NESTED_EXPAND.has(k.type) || (k.type.startsWith("heading_") && !!payload(k).is_toggleable));
  if (tooDeep || misfit) {
    ctx.warn({ blockId: b.id, kind: "degraded-nesting", message: `toggle "${title}" inside ${container} shown unfolded (a bold title and its content)` });
    return [paragraph(title ? [text(title, [{ type: "strong" }])] : []), ...children(b, ctx, container)];
  }
  const body = children(b, ctx, type);
  return [{ type, attrs: { title }, content: body.length ? body : [paragraph()] }];
}

function tableNode(b: ExportedBlock, ctx: ConvertContext): AdfNode {
  const p = payload(b);
  const rows = (b._children ?? []).filter((r) => r.type === "table_row");
  return {
    type: "table",
    attrs: { isNumberColumnEnabled: false, layout: "default" },
    content: rows.map((r, ri) => ({
      type: "tableRow",
      content: (((r.table_row as { cells?: RichText[][] })?.cells) ?? []).map((cell, ci) => {
        const header = (ri === 0 && p.has_column_header) || (ci === 0 && p.has_row_header);
        return { type: header ? "tableHeader" : "tableCell", attrs: {}, content: [paragraph(convertRichText(cell, ctx))] };
      }),
    })),
  };
}

function columnsNode(b: ExportedBlock, ctx: ConvertContext, container: Container): AdfNode[] {
  const cols = (b._children ?? []).filter((c) => c.type === "column");
  if (container !== "doc" || cols.length < 2 || cols.length > 3) {
    if (cols.length > 3) ctx.warn({ blockId: b.id, kind: "degraded-nesting", message: `${cols.length}-column layout stacked vertically` });
    return cols.flatMap((c) => children(c, ctx, container));
  }
  const width = cols.length === 2 ? 50 : 33.33;
  return [
    {
      type: "layoutSection",
      content: cols.map((c) => {
        const body = children(c, ctx, "layoutColumn");
        return { type: "layoutColumn", attrs: { width }, content: body.length ? body : [paragraph()] };
      }),
    },
  ];
}

/**
 * A bookmark, embed or link preview as a card, its caption after it. A block without a web URL
 * (Notion leaves an embed or bookmark nobody filled in empty) cannot be a card: an empty one
 * keeps only its caption, and any other URL is shown as text.
 */
function linkCardNodes(b: ExportedBlock, ctx: ConvertContext): AdfNode[] {
  const p = payload(b);
  const raw = String(p.url ?? "").trim();
  const url = webUrl(raw);
  const caption = convertRichText(p.caption as RichText[] | undefined, ctx);
  const captionNodes = caption.length ? [paragraph(caption)] : [];
  if (url) return [{ type: "blockCard", attrs: { url } }, ...captionNodes];
  if (!raw) return captionNodes;
  return [paragraph([text(raw), ...(caption.length ? [text(" "), ...caption] : [])])];
}

function mediaNode(b: ExportedBlock, ctx: ConvertContext): AdfNode | undefined {
  const p = payload(b) as Payload & { type?: string; external?: { url: string }; name?: string };
  if (p.type === "external") {
    const raw = String(p.external?.url ?? "").trim();
    const url = webUrl(raw);
    if (url) return b.type === "video" ? { type: "embedCard", attrs: { url, layout: "center" } } : { type: "blockCard", attrs: { url } };
    // Not a web URL: no card can show it, so keep it as text rather than lose it.
    if (raw) return paragraph([text(raw)]);
    // An empty file block (nothing uploaded or embedded): there is nothing to migrate.
    if (b.type === "file" && !String(p.name ?? "").trim() && !(p.caption as RichText[] | undefined)?.length) return undefined;
  }
  const m = ctx.resolveMedia(b);
  if (!m) {
    ctx.warn({ blockId: b.id, kind: "unresolved-file", message: `could not resolve attachment (${b.type})` });
    return paragraph([text(`[file: ${p.name ?? b.id}]`)]);
  }
  const caption = convertRichText(p.caption as RichText[] | undefined, ctx);
  if (b.type === "image") {
    const content: AdfNode[] = [{ type: "media", attrs: { type: "file", id: m.fileId, collection: m.collection } }];
    if (caption.length) content.push({ type: "caption", content: caption });
    return { type: "mediaSingle", attrs: { layout: "center" }, content };
  }
  return {
    type: "mediaGroup",
    content: [{ type: "media", attrs: { type: "file", id: m.fileId, collection: m.collection } }],
  };
}

/**
 * Ensure every node is allowed in `container`, as decided by the ADF
 * validator. Nodes that are not are degraded: a code macro becomes a plain
 * code block, headings become bold paragraphs, everything else keeps its
 * inline content in a paragraph. Each degrade emits a warning.
 */
function fitInto(nodes: AdfNode[], container: Container, ctx: ConvertContext, recheck = true): AdfNode[] {
  if (container === "doc") return nodes;
  const bad = disallowedChildren(nodes, container);
  if (!bad.size) return nodes;
  const out: AdfNode[] = [];
  for (const [i, n] of nodes.entries()) {
    if (!bad.has(i)) {
      out.push(n);
      continue;
    }
    if (n.type === "extension" && n.attrs?.extensionKey === "code" && recheck) {
      out.push({ type: "codeBlock", attrs: { language: "text" }, content: [text(String(n.attrs.text ?? ""))] });
      continue;
    }
    // Files and link cards have inline forms that fit wherever a paragraph does.
    if (n.type === "mediaGroup") {
      out.push(paragraph((n.content ?? []).map((m) => ({ type: "mediaInline", attrs: { type: "file", id: m.attrs?.id, collection: m.attrs?.collection } }))));
      continue;
    }
    if ((n.type === "blockCard" || n.type === "embedCard") && n.attrs?.url) {
      out.push(paragraph([{ type: "inlineCard", attrs: { url: n.attrs.url } }]));
      continue;
    }
    ctx.warn({ kind: "degraded-nesting", message: `${n.type} is not allowed inside ${container}; converted to text` });
    if (n.type === "heading") {
      out.push(
        paragraph(
          (n.content ?? []).map((c) =>
            c.type !== "text" || c.marks?.some((m) => m.type === "code" || m.type === "strong")
              ? c
              : { ...c, marks: [...(c.marks ?? []), { type: "strong" }] },
          ),
        ),
      );
      continue;
    }
    const inl = inlineContent(n);
    if (inl.length) out.push(paragraph(inl));
    else if (nodeText(n)) out.push(paragraph([text(nodeText(n))]));
  }
  // A code macro swapped for a code block may still not fit; check once more.
  return recheck ? fitInto(out, container, ctx, false) : out;
}
