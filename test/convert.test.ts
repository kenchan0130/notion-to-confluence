import { describe, expect, it } from "vitest";
import { convertPage } from "../src/convert/blocks.js";
import { createContext } from "../src/convert/context.js";
import { mapLanguage } from "../src/convert/languages.js";
import { notionIdFromUrl } from "../src/convert/richtext.js";
import type { AdfNode } from "../src/convert/adf.js";
import { block, bullet, code, p, pageMention, rt, todo, userMention } from "./fixtures.js";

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
