import { validator } from "@atlaskit/adf-utils/dist/cjs/validator/validator.js";
import type { AdfNode } from "./adf.js";

/** Container nodes the converter places blocks into (besides the doc root). */
export type BlockContainer =
  | "listItem"
  | "blockquote"
  | "panel"
  | "expand"
  | "nestedExpand"
  | "tableCell"
  | "layoutColumn";

const validate = validator();

const filler: AdfNode = { type: "paragraph", content: [{ type: "text", text: "x" }] };
const cell = (content: AdfNode[]): AdfNode => ({
  type: "table",
  content: [{ type: "tableRow", content: [{ type: "tableCell", content }] }],
});

/** Smallest valid document that puts `content` inside `container`. */
const wrap: Record<BlockContainer, (content: AdfNode[]) => AdfNode> = {
  listItem: (content) => ({ type: "bulletList", content: [{ type: "listItem", content }] }),
  blockquote: (content) => ({ type: "blockquote", content }),
  panel: (content) => ({ type: "panel", attrs: { panelType: "info" }, content }),
  expand: (content) => ({ type: "expand", attrs: { title: "" }, content }),
  nestedExpand: (content) => cell([{ type: "nestedExpand", attrs: { title: "" }, content }]),
  tableCell: cell,
  layoutColumn: (content) => ({
    type: "layoutSection",
    content: [
      { type: "layoutColumn", attrs: { width: 50 }, content },
      { type: "layoutColumn", attrs: { width: 50 }, content: [filler] },
    ],
  }),
};

/**
 * Indexes of `children` that the ADF schema (via @atlaskit/adf-utils'
 * validator) does not allow directly inside `container`. Only content errors
 * of the children themselves count; problems deeper in a child's subtree are
 * handled when that subtree is converted.
 */
export function disallowedChildren(children: AdfNode[], container: BlockContainer): Set<number> {
  const bad = new Set<number>();
  if (!children.length) return bad;
  // The validator hands copies to the callback, so match children by value.
  const keys = children.map((c) => JSON.stringify(c));
  validate({ type: "doc", version: 1, content: [wrap[container](children)] } as never, (entity, error) => {
    if (error.code === "INVALID_CONTENT") {
      const key = JSON.stringify(entity);
      keys.forEach((k, i) => {
        if (k === key) bad.add(i);
      });
    }
    return undefined;
  });
  return bad;
}
