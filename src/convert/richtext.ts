import type { RichText } from "../notion/model.js";
import { type AdfMark, type AdfNode, link, text, webUrl } from "./adf.js";
import type { ConvertContext } from "./context.js";
import { extractNotionId } from "@notionhq/client";
import { normalizeNotionId } from "../notion/ids.js";

/** Notion color name -> ADF textColor (Confluence palette). */
const TEXT_COLORS: Record<string, string> = {
  gray: "#97a0af",
  brown: "#7a5d1a",
  orange: "#ff7452",
  yellow: "#ff991f",
  green: "#36b37e",
  blue: "#4c9aff",
  purple: "#6554c0",
  pink: "#e774bb",
  red: "#ff5630",
};
const BG_COLORS: Record<string, string> = {
  gray: "#f4f5f7",
  brown: "#fff7d6",
  orange: "#ffebe6",
  yellow: "#fffae6",
  green: "#e3fcef",
  blue: "#deebff",
  purple: "#eae6ff",
  pink: "#ffecf8",
  red: "#ffebe6",
};

/** Extract a Notion page id from a notion.so / notion.com / notion.site URL or a "/<id>" path. */
export function notionIdFromUrl(href: string): string | undefined {
  // Only links into Notion itself (or workspace-relative paths) refer to Notion pages.
  const isNotionLink = href.startsWith("/") || /^https?:\/\/([^/]+\.)?notion\.(so|com|site)\//i.test(href);
  return isNotionLink ? (extractNotionId(href) ?? undefined) : undefined;
}

/** Marks of a text run; `target` is where its link goes (see resolveHref), if it has one. */
function marksFor(rt: RichText, target: string | undefined): AdfMark[] {
  const a = rt.annotations;
  const marks: AdfMark[] = [];
  if (a.code) {
    // ADF: `code` may only be combined with `link`.
    marks.push({ type: "code" });
  } else {
    if (a.bold) marks.push({ type: "strong" });
    if (a.italic) marks.push({ type: "em" });
    if (a.strikethrough) marks.push({ type: "strike" });
    if (a.underline) marks.push({ type: "underline" });
    if (a.color && a.color !== "default") {
      if (a.color.endsWith("_background")) {
        const c = BG_COLORS[a.color.replace(/_background$/, "")];
        if (c) marks.push({ type: "backgroundColor", attrs: { color: c } });
      } else {
        const c = TEXT_COLORS[a.color];
        if (c) marks.push({ type: "textColor", attrs: { color: c } });
      }
    }
  }
  if (target) marks.push(link(target));
  return marks;
}

/** Marker after the text of a link whose Notion target was deleted. */
export const DELETED_MARKER = " (deleted in Notion)";

/**
 * Where a text link goes: the migrated page, or the original URL. `undefined` for a link to a
 * page deleted in Notion: the text stays, without the link.
 */
function resolveHref(href: string, ctx: ConvertContext): string | undefined {
  const id = notionIdFromUrl(href);
  if (!id) return href;
  const hit = ctx.resolvePage(id);
  if (hit) return hit.url;
  if (ctx.deletedTarget?.(normalizeNotionId(id))) {
    ctx.warn({ kind: "deleted-link", message: `link to a page deleted in Notion: ${href}`, targetId: normalizeNotionId(id) });
    return undefined;
  }
  ctx.warn({ kind: "unresolved-link", message: `could not resolve Notion link: ${href}`, targetId: normalizeNotionId(id) });
  return href;
}

/** Convert Notion rich text to ADF inline nodes. */
export function convertRichText(rts: RichText[] | undefined, ctx: ConvertContext): AdfNode[] {
  const out: AdfNode[] = [];
  const list = rts ?? [];
  const hrefOf = (rt: RichText | undefined) => (rt && rt.type === "text" ? (rt.text?.link?.url ?? rt.href ?? null) : null);
  // A link to a deleted page whose text Notion split into runs (formatting changed inside it):
  // the marker goes once, after the last run of it that has text.
  let deletedText = false;
  for (const [index, rt] of list.entries()) {
    if (rt.type === "mention" && rt.mention) {
      out.push(...convertMention(rt, ctx));
      continue;
    }
    if (rt.type === "equation" && rt.equation) {
      out.push(text(rt.equation.expression, [{ type: "code" }]));
      continue;
    }
    const href = hrefOf(rt);
    const target = href ? resolveHref(href, ctx) : undefined;
    const marks = marksFor(rt, target);
    // Split on newlines -> hardBreak (ADF text must not contain \n inside paragraphs).
    const parts = rt.plain_text.split("\n");
    parts.forEach((p, i) => {
      if (i > 0) out.push({ type: "hardBreak" });
      if (p) out.push(text(p, marks));
    });
    if (href && target === undefined) {
      deletedText ||= rt.plain_text.trim() !== "";
      if (hrefOf(list[index + 1]) !== href && deletedText) out.push(text(DELETED_MARKER));
      if (hrefOf(list[index + 1]) !== href) deletedText = false;
    }
  }
  return out;
}

function convertMention(rt: RichText, ctx: ConvertContext): AdfNode[] {
  const m = rt.mention!;
  switch (m.type) {
    case "user": {
      const u = m.user!;
      const r = ctx.resolveUser(u.id, u.name ?? rt.plain_text.replace(/^@/, ""));
      if (r.accountId) return [{ type: "mention", attrs: { id: r.accountId, text: `@${r.name}` } }];
      ctx.warn({ kind: "unmapped-user", message: `no Confluence user mapped for: ${r.name} (${u.id})` });
      return [text(`@${r.name}`)];
    }
    case "page":
    case "database": {
      const id = normalizeNotionId((m.page ?? m.database)!.id);
      const hit = ctx.resolvePage(id);
      if (hit) return [{ type: "inlineCard", attrs: { url: hit.url } }];
      if (ctx.deletedTarget?.(id)) {
        ctx.warn({ kind: "deleted-link", message: `mention of a page deleted in Notion: ${rt.plain_text} (${id})`, targetId: id });
        return [text(rt.plain_text), text(DELETED_MARKER)];
      }
      ctx.warn({ kind: "unresolved-link", message: `mention of a page outside the migration: ${rt.plain_text} (${id})`, targetId: id });
      return [text(rt.plain_text, rt.href ? [link(rt.href)] : undefined)];
    }
    case "date": {
      const start = m.date!.start;
      const ts = Date.parse(start);
      // ADF date node is day-precision; keep datetime/ranges as text.
      if (!Number.isNaN(ts) && /^\d{4}-\d{2}-\d{2}$/.test(start) && !m.date!.end) {
        return [{ type: "date", attrs: { timestamp: String(ts) } }];
      }
      return [text(rt.plain_text)];
    }
    case "link_preview":
    case "link_mention":
    {
      const url = webUrl(m.link_preview?.url ?? rt.href ?? rt.plain_text);
      // A card needs a web URL (Confluence refuses the page otherwise): keep anything else as text.
      return url ? [{ type: "inlineCard", attrs: { url } }] : [text(rt.plain_text)];
    }
    default:
      return [text(rt.plain_text, rt.href ? [link(rt.href)] : undefined)];
  }
}
