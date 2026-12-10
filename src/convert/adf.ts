/** Minimal ADF (Atlassian Document Format) types and builders. */

export interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface AdfNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  marks?: AdfMark[];
  text?: string;
}

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

export const doc = (content: AdfNode[]): AdfDoc => ({ type: "doc", version: 1, content });

export const text = (t: string, marks?: AdfMark[]): AdfNode =>
  marks && marks.length ? { type: "text", text: t, marks } : { type: "text", text: t };

export const paragraph = (content: AdfNode[] = []): AdfNode => ({ type: "paragraph", content });

export const link = (href: string): AdfMark => ({ type: "link", attrs: { href } });

/** Legacy Confluence macro in ADF. */
export function macro(key: string, params: Record<string, string> = {}, title?: string): AdfNode {
  const macroParams: Record<string, { value: string }> = {};
  for (const [k, v] of Object.entries(params)) macroParams[k] = { value: v };
  return {
    type: "extension",
    attrs: {
      extensionType: "com.atlassian.confluence.macro.core",
      extensionKey: key,
      parameters: {
        macroParams,
        macroMetadata: { schemaVersion: { value: "1" }, title: title ?? key },
      },
      layout: "default",
    },
  };
}

/**
 * Embedded Confluence database (what the editor's "/database" inserts).
 * Verified on a live site: writing this node through the v2 API renders the
 * database, both for a child database and for any existing one.
 */
export function databaseEmbed(url: string, id: () => string = () => crypto.randomUUID()): AdfNode {
  return {
    type: "extension",
    attrs: {
      layout: "default",
      extensionType: "com.atlassian.confluence.macro.core",
      extensionKey: "native-embed:database",
      parameters: {
        macroParams: {
          url: { value: url },
          alwaysShowTitle: { value: "true" },
          width: { value: "760" },
          height: { value: "375" },
        },
        macroMetadata: { macroId: { value: id() }, schemaVersion: { value: "1" }, title: "native-embed:database" },
      },
      localId: id(),
    },
  };
}

/**
 * Inline content nodes (allowed inside paragraph / heading / taskItem). Only
 * used to flatten a degraded block into a paragraph; deciding *whether* a
 * block must be degraded is left to the ADF validator (see schema.ts).
 */
export const INLINE_TYPES = new Set([
  "text",
  "mention",
  "emoji",
  "date",
  "inlineCard",
  "hardBreak",
  "status",
  "inlineExtension",
]);

/** Collect the plain text of a node tree (used when degrading). */
export function nodeText(n: AdfNode): string {
  if (n.type === "text") return n.text ?? "";
  if (n.type === "mention") return String(n.attrs?.text ?? "");
  if (n.type === "inlineCard" || n.type === "blockCard" || n.type === "embedCard") return String(n.attrs?.url ?? "");
  return (n.content ?? []).map(nodeText).join(n.content?.some((c) => !INLINE_TYPES.has(c.type)) ? "\n" : "");
}

/** Collect inline nodes from a block tree, keeping marks and mentions. */
export function inlineContent(n: AdfNode): AdfNode[] {
  if (INLINE_TYPES.has(n.type)) return [n];
  const out: AdfNode[] = [];
  for (const c of n.content ?? []) {
    const inl = inlineContent(c);
    if (inl.length && out.length && !INLINE_TYPES.has(c.type)) out.push({ type: "hardBreak" });
    out.push(...inl);
  }
  if (n.type === "blockCard" || n.type === "embedCard") {
    return [{ type: "inlineCard", attrs: { url: n.attrs?.url } }];
  }
  return out;
}

/**
 * The URL as Confluence takes it for a card: an http(s) URL with a host, normalised (trimmed,
 * encoded). Anything else, an empty URL included, is undefined: Confluence refuses a whole page
 * for a card without one ("Error converting ADF to storage format").
 */
export function webUrl(raw: unknown): string | undefined {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && u.host ? u.href : undefined;
  } catch {
    return undefined;
  }
}
