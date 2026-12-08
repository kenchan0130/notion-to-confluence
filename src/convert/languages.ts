/**
 * Notion code block language -> Confluence language id.
 *
 * `adf` is the `language` attr of the native ADF codeBlock (Prism-style ids).
 * `macro` is the `language` parameter of the legacy `code` macro, which accepts
 * a smaller, older set of ids. Unknown languages fall back to plain text.
 * TODO: verify both tables against a live Confluence Cloud site.
 */
const TABLE: Record<string, { adf: string; macro: string }> = {
  "plain text": { adf: "text", macro: "text" },
  abap: { adf: "abap", macro: "text" },
  bash: { adf: "bash", macro: "bash" },
  shell: { adf: "shell", macro: "bash" },
  powershell: { adf: "powershell", macro: "powershell" },
  c: { adf: "c", macro: "cpp" },
  "c++": { adf: "cpp", macro: "cpp" },
  "c#": { adf: "csharp", macro: "c#" },
  clojure: { adf: "clojure", macro: "clojure" },
  coffeescript: { adf: "coffeescript", macro: "text" },
  css: { adf: "css", macro: "css" },
  scss: { adf: "scss", macro: "sass" },
  sass: { adf: "sass", macro: "sass" },
  less: { adf: "less", macro: "css" },
  dart: { adf: "dart", macro: "text" },
  diff: { adf: "diff", macro: "diff" },
  docker: { adf: "dockerfile", macro: "bash" },
  elixir: { adf: "elixir", macro: "text" },
  erlang: { adf: "erlang", macro: "erl" },
  "f#": { adf: "fsharp", macro: "text" },
  go: { adf: "go", macro: "go" },
  graphql: { adf: "graphql", macro: "text" },
  groovy: { adf: "groovy", macro: "groovy" },
  haskell: { adf: "haskell", macro: "text" },
  html: { adf: "html", macro: "html" },
  java: { adf: "java", macro: "java" },
  javascript: { adf: "javascript", macro: "js" },
  json: { adf: "json", macro: "json" },
  julia: { adf: "julia", macro: "text" },
  kotlin: { adf: "kotlin", macro: "kotlin" },
  latex: { adf: "latex", macro: "text" },
  lua: { adf: "lua", macro: "lua" },
  makefile: { adf: "makefile", macro: "text" },
  markdown: { adf: "markdown", macro: "text" },
  "objective-c": { adf: "objectivec", macro: "objc" },
  ocaml: { adf: "ocaml", macro: "text" },
  perl: { adf: "perl", macro: "perl" },
  php: { adf: "php", macro: "php" },
  protobuf: { adf: "protobuf", macro: "text" },
  python: { adf: "python", macro: "py" },
  r: { adf: "r", macro: "r" },
  ruby: { adf: "ruby", macro: "ruby" },
  rust: { adf: "rust", macro: "rust" },
  scala: { adf: "scala", macro: "scala" },
  sql: { adf: "sql", macro: "sql" },
  swift: { adf: "swift", macro: "swift" },
  typescript: { adf: "typescript", macro: "typescript" },
  "vb.net": { adf: "vbnet", macro: "vb" },
  "visual basic": { adf: "vbnet", macro: "vb" },
  xml: { adf: "xml", macro: "xml" },
  yaml: { adf: "yaml", macro: "yml" },
  "java/c/c++/c#": { adf: "java", macro: "java" },
  mermaid: { adf: "mermaid", macro: "text" },
  hcl: { adf: "hcl", macro: "text" },
  nix: { adf: "nix", macro: "text" },
  solidity: { adf: "solidity", macro: "text" },
  toml: { adf: "toml", macro: "text" },
  wasm: { adf: "wasm", macro: "text" },
};

export function mapLanguage(notionLanguage: string | undefined, style: "adf" | "macro"): string {
  const key = (notionLanguage ?? "plain text").toLowerCase();
  const hit = TABLE[key];
  if (hit) return hit[style];
  return style === "adf" ? key.replace(/[^a-z0-9+#-]/g, "") || "text" : "text";
}
