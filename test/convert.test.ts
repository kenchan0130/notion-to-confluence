import { describe, expect, it } from "vitest";
import { validator } from "@atlaskit/adf-utils/dist/cjs/validator/validator.js";
import { convertPage } from "../src/convert/blocks.js";
import { createContext } from "../src/convert/context.js";
import { mapLanguage } from "../src/convert/languages.js";
import { notionIdFromUrl } from "../src/convert/richtext.js";
import type { AdfNode } from "../src/convert/adf.js";
import { block, bullet, code, p, pageMention, rt, todo, userMention } from "./fixtures.js";

const validate = validator();
const ctx = (extra: Parameters<typeof createContext>[0] = { pageId: "page" }) => createContext(extra);

function walk(n: AdfNode, f: (n: AdfNode) => void) {
  f(n);
  for (const c of n.content ?? []) walk(c, f);
}

describe("code blocks", () => {
  it("strips annotations and links inside code (codeBlock takes plain text only)", () => {
    const c = ctx();
    const d = convertPage([code("typescript", rt("const "), rt("x", { bold: true, color: "red" }), rt(" = 1", {}, "https://example.com"))], c);
    expect(d.content).toEqual([
      { type: "codeBlock", attrs: { language: "typescript" }, content: [{ type: "text", text: "const x = 1" }] },
    ]);
  });

  it("maps Notion language names", () => {
    expect(mapLanguage("C#", "adf")).toBe("csharp");
    expect(mapLanguage("JavaScript", "macro")).toBe("js");
    expect(mapLanguage("Plain Text", "adf")).toBe("text");
    expect(mapLanguage("some-new-lang", "macro")).toBe("text");
    expect(mapLanguage(undefined, "adf")).toBe("text");
  });

  it("emits the code macro when codeBlockStyle=macro", () => {
    const d = convertPage([code("python", rt("print(1)"))], ctx({ pageId: "p", codeBlockStyle: "macro" }));
    const n = d.content[0]!;
    expect(n.type).toBe("extension");
    expect(n.attrs?.extensionKey).toBe("code");
    expect((n.attrs?.parameters as any).macroParams.language.value).toBe("py");
  });

  it("falls back to codeBlock for the macro style inside list items", () => {
    const d = convertPage([bullet("item", [code("python", rt("x"))])], ctx({ pageId: "p", codeBlockStyle: "macro" }));
    const item = d.content[0]!.content![0]!;
    expect(item.content!.map((c) => c.type)).toEqual(["paragraph", "codeBlock"]);
  });

  it("keeps empty code blocks valid (no empty text nodes)", () => {
    const d = convertPage([code("go")], ctx());
    expect(d.content[0]).toEqual({ type: "codeBlock", attrs: { language: "go" } });
  });
});

describe("lists", () => {
  it("groups consecutive items and nests children", () => {
    const d = convertPage([bullet("a", [bullet("a1")]), bullet("b")], ctx());
    expect(d.content).toHaveLength(1);
    const list = d.content[0]!;
    expect(list.type).toBe("bulletList");
    expect(list.content).toHaveLength(2);
    expect(list.content![0]!.content![1]!.type).toBe("bulletList");
  });

  it("degrades blocks that ADF forbids inside list items", () => {
    const c = ctx();
    const heading = block("heading_2", { rich_text: [rt("Title")] });
    const callout = block("callout", { rich_text: [rt("note")], color: "blue_background" });
    const d = convertPage([bullet("a", [heading, callout])], c);
    const item = d.content[0]!.content![0]!;
    expect(item.content!.map((x) => x.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(item.content![1]!.content![0]!.marks).toEqual([{ type: "strong" }]);
    expect(c.warnings.filter((w) => w.kind === "degraded-nesting")).toHaveLength(2);
  });

  it("turns to_do into taskList and hoists non-todo children", () => {
    const c = ctx();
    const d = convertPage([todo("done", true, [todo("sub", false), p(rt("detail"))])], c);
    expect(d.content.map((n) => n.type)).toEqual(["taskList", "paragraph"]);
    const tl = d.content[0]!;
    expect(tl.content!.map((n) => n.type)).toEqual(["taskItem", "taskList"]);
    expect(tl.content![0]!.attrs!.state).toBe("DONE");
  });
});

describe("mentions and links", () => {
  it("creates a mention when the user is mapped", () => {
    const d = convertPage([p(userMention("u1", "Alice"))], ctx({ pageId: "p", resolveUser: () => ({ accountId: "acc-1", name: "Alice" }) }));
    expect(d.content[0]!.content).toEqual([{ type: "mention", attrs: { id: "acc-1", text: "@Alice" } }]);
  });

  it("falls back to text and warns when the user is unmapped", () => {
    const c = ctx();
    const d = convertPage([p(userMention("u2", "Bob"))], c);
    expect(d.content[0]!.content).toEqual([{ type: "text", text: "@Bob" }]);
    expect(c.warnings[0]!.kind).toBe("unmapped-user");
  });

  it("resolves page mentions and notion links to Confluence URLs", () => {
    const target = "11111111-2222-3333-4444-555555555555";
    const c = ctx({ pageId: "p", resolvePage: (id) => (id === target ? { url: "https://confluence.example.com/wiki/p/1" } : undefined) });
    const d = convertPage(
      [p(pageMention(target, "Spec"), rt(" see ", {}, null), rt("here", {}, `https://www.notion.so/ws/Spec-${target.replace(/-/g, "")}`))],
      c,
    );
    const inl = d.content[0]!.content!;
    expect(inl[0]).toEqual({ type: "inlineCard", attrs: { url: "https://confluence.example.com/wiki/p/1" } });
    expect(inl[2]!.marks).toEqual([{ type: "link", attrs: { href: "https://confluence.example.com/wiki/p/1" } }]);
    expect(c.warnings).toHaveLength(0);
  });

  it("extracts notion ids from urls", () => {
    expect(notionIdFromUrl("https://www.notion.so/acme/Page-0123456789abcdef0123456789abcdef?pvs=4")).toBe(
      "01234567-89ab-cdef-0123-456789abcdef",
    );
    expect(notionIdFromUrl("https://example.com/0123456789abcdef0123456789abcdef")).toBeUndefined();
    for (const host of ["app.notion.com/p", "www.notion.com/acme", "acme.notion.site"])
      expect(notionIdFromUrl(`https://${host}/0123456789abcdef0123456789abcdef`)).toBe("01234567-89ab-cdef-0123-456789abcdef");
    expect(notionIdFromUrl("https://www.notion.com/help/guides")).toBeUndefined();
  });
});

describe("rich text", () => {
  it("only combines code with link marks", () => {
    const d = convertPage([p(rt("x", { code: true, bold: true, italic: true }, "https://example.com"))], ctx());
    expect(d.content[0]!.content![0]!.marks).toEqual([{ type: "code" }, { type: "link", attrs: { href: "https://example.com" } }]);
  });

  it("splits newlines into hardBreaks", () => {
    const d = convertPage([p(rt("a\nb"))], ctx());
    expect(d.content[0]!.content!.map((n) => n.type)).toEqual(["text", "hardBreak", "text"]);
  });
});

describe("schema safety", () => {
  it("never puts block nodes inside paragraphs or text with newlines", () => {
    const blocks = [
      block("toggle", { rich_text: [rt("t")] }, [block("toggle", { rich_text: [rt("inner")] }, [p(rt("x"))])]),
      block("quote", { rich_text: [rt("q")] }, [block("table", { has_column_header: true }, [])]),
      block("unknown_future_type", {}),
    ];
    const c = ctx();
    const d = convertPage(blocks, c);
    walk({ type: "doc", content: d.content }, (n) => {
      if (n.type === "paragraph") for (const ch of n.content ?? []) expect(["text", "mention", "inlineCard", "hardBreak", "date", "emoji"]).toContain(ch.type);
      if (n.type === "text") expect(n.text).not.toContain("\n");
    });
    expect(d.content[0]!.content![0]!.type).toBe("nestedExpand");
    expect(c.warnings.some((w) => w.kind === "unsupported-block")).toBe(true);
  });
});

describe("blocks the API reports as unsupported", () => {
  const PAGE = "00000000-0000-4000-8000-000000000001";
  const BLOCK = "00000000-0000-4000-8000-000000000002";
  const unsupported = (blockType: string) => ({ ...block("unsupported", { block_type: blockType }), id: BLOCK });

  it("leaves out copy indicators, which Notion does not show", () => {
    const c = ctx({ pageId: PAGE });
    expect(convertPage([p(rt("before")), unsupported("copy_indicator"), p(rt("after"))], c).content.map((n) => n.type)).toEqual(["paragraph", "paragraph"]);
    expect(c.warnings).toEqual([]);
  });

  it("puts a note with the real type and a link to the block in Notion", () => {
    const c = ctx({ pageId: PAGE });
    const d = convertPage([unsupported("button")], c);
    expect(d.content[0]).toMatchObject({ type: "panel", attrs: { panelType: "warning" } });
    const texts = JSON.stringify(d.content[0]);
    expect(texts).toContain("A Notion button block was here");
    expect(texts).toContain("https://www.notion.so/00000000000040008000000000000001#00000000000040008000000000000002");
    expect(c.warnings).toMatchObject([{ kind: "unsupported-block", message: "unsupported block: button", blockId: BLOCK }]);
  });

  it("uses a paragraph where a panel cannot go", () => {
    const c = ctx({ pageId: PAGE });
    const d = convertPage([block("bulleted_list_item", { rich_text: [] }, [unsupported("form")])], c);
    expect(JSON.stringify(d)).not.toContain('"panel"');
    expect(JSON.stringify(d)).toContain("A Notion form block was here");
  });
});

describe("nesting that ADF does not allow directly", () => {
  const media = (pageId = "page") =>
    ctx({ pageId, resolveMedia: (b) => ({ fileId: `f-${b.id}`, collection: "contentId-1", fileName: "a.pdf" }) });
  const valid = (d: AdfNode) => {
    const errors: string[] = [];
    validate(d as never, (entity, error) => {
      errors.push(`${(entity as { type?: string }).type}: ${error.code} ${error.message}`);
      return undefined;
    });
    return errors;
  };
  const file = () => block("file", { type: "file", file: { url: "https://files.example.com/a.pdf" }, caption: [] });
  const bookmark = () => block("bookmark", { url: "https://example.com/doc", caption: [] });

  it("adds text, files and links under a to-do to the item itself", () => {
    const c = media();
    const d = convertPage([todo("task", false, [p(rt("note")), file(), bookmark()])], c);
    expect(d.content.map((n) => n.type)).toEqual(["taskList"]);
    const item = d.content[0]!.content![0]!;
    expect(item.content!.map((n) => n.type)).toEqual(["text", "hardBreak", "text", "hardBreak", "mediaInline", "hardBreak", "inlineCard"]);
    expect(c.warnings).toEqual([]);
    expect(valid(d)).toEqual([]);
  });

  it("adds bulleted and numbered lists under a to-do to the item as marked lines", () => {
    const c = media();
    const num = (t: string) => block("numbered_list_item", { rich_text: [rt(t)] });
    const d = convertPage([todo("task", false, [bullet("b1", [bullet("b1a")]), num("n1"), num("n2"), p()])], c);
    expect(d.content.map((n) => n.type)).toEqual(["taskList"]);
    const texts = d.content[0]!.content![0]!.content!.filter((n) => n.type === "text").map((n) => n.text);
    expect(texts).toEqual(["task", "• ", "b1", "\u00a0\u00a0• ", "b1a", "1. ", "n1", "2. ", "n2"]);
    expect(c.warnings).toEqual([]);
    expect(valid(d)).toEqual([]);
  });

  it("splits a to-do list around other blocks, keeping order and depth", () => {
    const c = media();
    const quote = block("quote", { rich_text: [rt("q")] });
    const d = convertPage([todo("a", false, [todo("a1", false, [quote]), todo("a2", true)]), todo("b", false)], c);
    expect(d.content.map((n) => n.type)).toEqual(["taskList", "blockquote", "taskList"]);
    // The list resumes at a2's depth, then b at the top.
    expect(d.content[2]!.content!.map((n) => n.type)).toEqual(["taskList", "taskItem"]);
    expect(c.warnings.map((w) => w.kind)).toEqual(["degraded-nesting"]);
    expect(valid(d)).toEqual([]);
  });

  it("shows files and link cards in list items inline", () => {
    const c = media();
    const d = convertPage([bullet("a", [file(), bookmark()])], c);
    const item = d.content[0]!.content![0]!;
    expect(item.content!.map((n) => n.content![0]!.type)).toEqual(["text", "mediaInline", "inlineCard"]);
    expect(c.warnings).toEqual([]);
    expect(valid(d)).toEqual([]);
  });

  it("unfolds toggles where a nested toggle cannot go, keeping their content", () => {
    const c = ctx();
    const table = block("table", { table_width: 1, has_column_header: false, has_row_header: false }, [block("table_row", { cells: [[rt("cell")]] })]);
    const inner = block("toggle", { rich_text: [rt("inner")] }, [p(rt("deep"))]);
    const d = convertPage(
      [
        bullet("a", [block("toggle", { rich_text: [rt("in list")] }, [p(rt("x"))])]),
        block("toggle", { rich_text: [rt("outer")] }, [block("toggle", { rich_text: [rt("middle")] }, [inner, table])]),
      ],
      c,
    );
    const text = JSON.stringify(d);
    for (const t of ["in list", "x", "middle", "inner", "deep", "cell"]) expect(text).toContain(t);
    expect(d.content[1]!.type).toBe("expand");
    expect(d.content[1]!.content!.some((n) => n.type === "table")).toBe(true);
    expect(valid(d)).toEqual([]);
  });
});

describe("Notion AI meeting notes (transcription)", () => {
  it("keeps the title and each section as a toggle", () => {
    const c = ctx();
    const summary = block("paragraph", { rich_text: [] }, [p(rt("decided X"))]);
    const notes = block("paragraph", { rich_text: [] });
    const transcript = block("paragraph", { rich_text: [] }, [p(rt("hello"))]);
    const t = block(
      "transcription",
      { title: [rt("Weekly")], status: "notes_ready", children: { summary_block_id: summary.id, notes_block_id: notes.id, transcript_block_id: transcript.id } },
      [summary, notes, transcript],
    );
    const d = convertPage([t], c);
    expect(d.content.map((n) => n.type)).toEqual(["paragraph", "expand", "expand"]);
    expect(d.content.slice(1).map((n) => n.attrs!.title)).toEqual(["Summary", "Transcript"]);
    expect(JSON.stringify(d)).toContain("decided X");
    expect(c.warnings).toEqual([]);
  });

  it("unfolds the sections inside a list item and names unknown sections by position", () => {
    const c = ctx();
    const section = block("paragraph", { rich_text: [] }, [p(rt("text"))]);
    const t = block("transcription", { title: [rt("Weekly")], children: {} }, [section]);
    const d = convertPage([bullet("a", [t])], c);
    const json = JSON.stringify(d);
    expect(json).toContain("Section 1");
    expect(json).toContain("text");
    expect(json).not.toContain('"expand"');
    expect(c.warnings.map((w) => w.kind)).toEqual(["degraded-nesting"]);
  });
});

describe("link cards", () => {
  // Confluence rejects a whole page whose card has no valid URL.
  it("drops an embed or bookmark nobody filled in, keeping its caption", () => {
    const empty = convertPage([p(rt("before")), block("embed", { url: "", caption: [] })], ctx());
    expect(empty.content).toEqual([{ type: "paragraph", content: [{ type: "text", text: "before" }] }]);
    const captioned = convertPage([block("bookmark", { url: "", caption: [rt("see the doc")] })], ctx());
    expect(captioned.content).toEqual([{ type: "paragraph", content: [{ type: "text", text: "see the doc" }] }]);
  });

  it("keeps a web URL as a card and shows any other URL as text", () => {
    expect(convertPage([block("bookmark", { url: " https://example.com/doc ", caption: [] })], ctx()).content).toEqual([
      { type: "blockCard", attrs: { url: "https://example.com/doc" } },
    ]);
    expect(convertPage([block("embed", { url: "notion://example", caption: [] })], ctx()).content).toEqual([
      { type: "paragraph", content: [{ type: "text", text: "notion://example" }] },
    ]);
  });

  it("keeps the caption of a card after it", () => {
    expect(convertPage([block("bookmark", { url: "https://example.com/doc", caption: [rt("read first")] })], ctx()).content).toEqual([
      { type: "blockCard", attrs: { url: "https://example.com/doc" } },
      { type: "paragraph", content: [{ type: "text", text: "read first" }] },
    ]);
  });

  it("keeps folding a task item past an empty bookmark, and a non-web URL as text", () => {
    const d = convertPage([todo("task", false, [block("bookmark", { url: "", caption: [] }), block("embed", { url: "notion://example", caption: [] }), p(rt("note"))])], ctx());
    expect(d.content).toHaveLength(1);
    const item = d.content[0]!.content![0]!;
    expect(item.type).toBe("taskItem");
    expect(JSON.stringify(item)).toContain("notion://example");
    expect(JSON.stringify(item)).toContain("note");
    const cards: AdfNode[] = [];
    walk(d, (n) => n.type === "inlineCard" && cards.push(n));
    expect(cards).toEqual([]);
  });

  it("shows an external file with a non-web URL as text", () => {
    const d = convertPage([block("image", { type: "external", external: { url: "ftp://example.com/a.png" }, caption: [] })], ctx());
    expect(d.content).toEqual([{ type: "paragraph", content: [{ type: "text", text: "ftp://example.com/a.png" }] }]);
  });

  it("drops an empty file block without a warning, but keeps a named one", () => {
    const c = ctx();
    const d = convertPage([block("file", { type: "external", external: { url: "" }, caption: [], name: "" })], c);
    // An empty document still holds one empty paragraph.
    expect(d.content).toEqual([{ type: "paragraph", content: [] }]);
    expect(c.warnings).toEqual([]);
    const named = ctx();
    convertPage([block("file", { type: "external", external: { url: "" }, caption: [], name: "report.pdf" })], named);
    expect(named.warnings.map((w) => w.kind)).toEqual(["unresolved-file"]);
    // Only a file block: an image that lost its URL is still reported.
    const image = ctx();
    convertPage([block("image", { type: "external", external: { url: "" }, caption: [] })], image);
    expect(image.warnings.map((w) => w.kind)).toEqual(["unresolved-file"]);
  });

  it("makes a link mention a card only for a web URL", () => {
    const mention = (url: string) => ({ type: "mention", plain_text: url || "link", href: url || null, annotations: rt("x").annotations, mention: { type: "link_mention", link_mention: { href: url } } });
    const card = convertPage([block("paragraph", { rich_text: [mention("https://example.com/a b")], color: "default" })], ctx());
    expect(card.content[0]!.content).toEqual([{ type: "inlineCard", attrs: { url: "https://example.com/a%20b" } }]);
    const plain = convertPage([block("paragraph", { rich_text: [mention("")], color: "default" })], ctx());
    expect(plain.content[0]!.content).toEqual([{ type: "text", text: "link" }]);
  });
});

describe("callouts with tables", () => {
  const table = () => block("table", { table_width: 1, has_column_header: false, has_row_header: false }, [block("table_row", { cells: [[rt("cell")]] })]);

  it("splits the panel around a table so the table stays a table", () => {
    const c = ctx();
    const callout = block("callout", { rich_text: [rt("title")], color: "blue_background" }, [p(rt("before")), table(), p(rt("after"))]);
    const d = convertPage([callout], c);
    expect(d.content.map((n) => n.type)).toEqual(["panel", "table", "panel"]);
    expect(d.content[0]!.attrs).toEqual(d.content[2]!.attrs);
    expect(JSON.stringify(d.content[2])).toContain("after");
    expect(c.warnings.filter((w) => w.kind === "degraded-nesting")).toEqual([]);
    const errors: unknown[] = [];
    validate({ type: "doc", version: 1, content: d.content } as never, (_e: unknown, err: unknown) => {
      errors.push(err);
      return undefined;
    });
    expect(errors).toEqual([]);
  });

  it("keeps a column layout holding tables as columns, after the panel", () => {
    const c = ctx();
    const cols = block("column_list", {}, [block("column", {}, [table()]), block("column", {}, [table()])]);
    const d = convertPage([block("callout", { rich_text: [rt("t")] }, [cols, p(rt("after"))])], c);
    expect(d.content.map((n) => n.type)).toEqual(["panel", "layoutSection", "panel"]);
    expect(c.warnings.filter((w) => w.kind === "degraded-nesting")).toEqual([]);
    const errors: unknown[] = [];
    validate({ type: "doc", version: 1, content: d.content } as never, (_e: unknown, err: unknown) => {
      errors.push(err);
      return undefined;
    });
    expect(errors).toEqual([]);
  });

  it("leaves no empty panel after a trailing table, and keeps the text fallback where tables cannot go", () => {
    const trailing = convertPage([block("callout", { rich_text: [rt("t")] }, [table()])], ctx());
    expect(trailing.content.map((n) => n.type)).toEqual(["panel", "table"]);
    const c = ctx();
    const inList = convertPage([bullet("a", [block("callout", { rich_text: [rt("t")] }, [table()])])], c);
    walk({ type: "doc", content: inList.content }, (n) => expect(n.type).not.toBe("table"));
    expect(c.warnings.some((w) => w.kind === "degraded-nesting")).toBe(true);
  });
});

describe("lists with tables", () => {
  const table = () => block("table", { table_width: 1, has_column_header: false, has_row_header: false }, [block("table_row", { cells: [[rt("cell")]] })]);
  const adfErrors = (content: AdfNode[]) => {
    const errors: unknown[] = [];
    validate({ type: "doc", version: 1, content } as never, (_e: unknown, err: unknown) => {
      errors.push(err);
      return undefined;
    });
    return errors;
  };

  it("ends the list before a table under an item and continues the numbering after it", () => {
    const c = ctx();
    const items = [
      block("numbered_list_item", { rich_text: [rt("one")] }, [p(rt("note")), table(), p(rt("after"))]),
      block("numbered_list_item", { rich_text: [rt("two")] }),
    ];
    const d = convertPage(items, c);
    expect(d.content.map((n) => n.type)).toEqual(["orderedList", "table", "paragraph", "orderedList"]);
    expect(d.content[3]!.attrs).toEqual({ order: 2 });
    expect(JSON.stringify(d.content[0])).toContain("note");
    expect(adfErrors(d.content)).toEqual([]);
    expect(c.warnings.filter((w) => /converted to text/.test(w.message))).toEqual([]);
  });

  it("keeps the text fallback where a table cannot go", () => {
    const c = ctx();
    const d = convertPage([block("callout", { rich_text: [rt("t")] }, [bullet("a", [table()])])], c);
    walk({ type: "doc", content: d.content }, (n) => expect(n.type).not.toBe("table"));
    expect(adfErrors(d.content)).toEqual([]);
  });
});
