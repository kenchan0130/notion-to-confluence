/**
 * Choosing the source database of an entry link field in the field editor's picker. The picker
 * searches as you type and lists matching databases as options; their text is the title, maybe
 * followed by the space name.
 */

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * Search queries to try, most specific first. The picker never listed a database titled with
 * full-width brackets (seen 2026-12-14), so shorter queries follow: the leading run of letters
 * and digits, its leading ASCII word, and last the empty query, which shows recent databases.
 * The option is always matched by the full title (see matchSourceOption).
 * TODO(verify): which of these the picker's search answers for such titles.
 */
export function sourceQueries(title: string): string[] {
  const t = title.trim();
  const queries = [t, norm(t), /^[\p{L}\p{N}]+/u.exec(t)?.[0], /^[A-Za-z0-9]+/.exec(t)?.[0]];
  return [...new Set(queries.filter((q): q is string => !!q)), ""];
}

/**
 * True when the picker shows `shown` as the chosen source of a field pointing at `title`. The
 * chosen value carries only the title, so it must be equal: "Tasks Archive" is not "Tasks".
 */
export function sameTitle(shown: string, title: string): boolean {
  return norm(shown) === norm(title);
}

export type SourceMatch = { index: number } | { ambiguous: number } | undefined;

/**
 * The option to pick for a database titled `title`, among option texts. An option named
 * exactly like the title wins; otherwise one that starts with it and goes on after a space
 * (the space name), but only when that is unambiguous. An option text cannot tell a space name
 * from a longer title ("Tasks Archive"), so the caller checks the chosen value with sameTitle.
 * Text is compared after NFKC normalization, so full-width and half-width forms match.
 */
export function matchSourceOption(texts: string[], title: string): SourceMatch {
  const t = norm(title);
  const names = texts.map(norm);
  const exact = names.flatMap((n, i) => (n === t ? [i] : []));
  if (exact.length === 1) return { index: exact[0]! };
  const prefixed = names.flatMap((n, i) => (n === t || n.startsWith(`${t} `) ? [i] : []));
  if (prefixed.length === 1) return { index: prefixed[0]! };
  return prefixed.length ? { ambiguous: prefixed.length } : undefined;
}
