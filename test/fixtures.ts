import type { ExportedBlock, RichText } from "../src/notion/model.js";

let n = 0;
const id = () => `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`;

export function rt(content: string, ann: Partial<RichText["annotations"]> = {}, href: string | null = null): RichText {
  return {
    type: "text",
    plain_text: content,
    href,
    annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default", ...ann },
    text: { content, link: href ? { url: href } : null },
  };
}

export function userMention(userId: string, name: string): RichText {
  return {
    type: "mention",
    plain_text: `@${name}`,
    href: null,
    annotations: rt("").annotations,
    mention: { type: "user", user: { id: userId, name } },
  };
}

export function pageMention(pageId: string, title: string): RichText {
  return {
    type: "mention",
    plain_text: title,
    href: `https://www.notion.so/${pageId.replace(/-/g, "")}`,
    annotations: rt("").annotations,
    mention: { type: "page", page: { id: pageId } },
  };
}

export function block(type: string, data: Record<string, unknown>, children?: ExportedBlock[]): ExportedBlock {
  return { id: id(), type, has_children: !!children?.length, [type]: data, ...(children ? { _children: children } : {}) };
}

export const p = (...t: RichText[]) => block("paragraph", { rich_text: t });
export const bullet = (t: string, children?: ExportedBlock[]) => block("bulleted_list_item", { rich_text: [rt(t)] }, children);
export const todo = (t: string, checked: boolean, children?: ExportedBlock[]) =>
  block("to_do", { rich_text: [rt(t)], checked }, children);
export const code = (language: string, ...t: RichText[]) => block("code", { rich_text: t, language, caption: [] });
