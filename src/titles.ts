import type { ExportedPage } from "./notion/model.js";
import type { ExportStore } from "./export-store.js";

const DEFAULT_TITLE = "Untitled";

/** Confluence titles are limited to 255 characters; cut the base so the suffix still fits. */
export const MAX_TITLE = 255;
/** Database titles: "Title cannot be longer than 60 characters" (seen on a live site, 2026-12-14). */
export const MAX_DATABASE_TITLE = 60;
/** The title limit for a kind of object. */
export const maxTitle = (kind: string) => (kind === "database" ? MAX_DATABASE_TITLE : MAX_TITLE);
/**
 * A Notion title as a Confluence title: line breaks, tabs and other control characters (rows
 * created from chat messages carry them) become single spaces; empty becomes "Untitled".
 */
export function baseTitle(title: string): string {
  return fitTitle(title.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim() || DEFAULT_TITLE);
}

export function fitTitle(base: string, suffix = "", max = MAX_TITLE): string {
  // Pages count characters (code points), as titles already migrated were cut. The tighter
  // database limit counts UTF-16 units, the larger count for emoji and other astral characters,
  // so a cut title fits however Confluence counts it. Never split a character.
  const size = (s: string) => (max === MAX_TITLE ? [...s].length : s.length);
  const room = max - size(suffix);
  if (size(base) <= room) return base + suffix;
  const kept: string[] = [];
  let used = 0;
  for (const c of base) {
    if (used + size(c) > room) break;
    kept.push(c);
    used += size(c);
  }
  return kept.join("").trimEnd() + suffix;
}

/** An object's own title as planned before telling repeats apart: cleaned and within its limit. */
export const objectBaseTitle = (o: { title: string; kind: string }) => fitTitle(baseTitle(o.title), "", maxTitle(o.kind));

/**
 * Notion allows the same title many times; Confluence allows a title once per space, for pages
 * and databases alike. This picks a Confluence title for every exported object up front:
 * - the first object with a title (parents first) keeps it;
 * - later database rows get their date, "Title (2026-08-27)" (first date property, else the day
 *   they were created), when that is still free;
 * - later ones get their parent's title, "Title (Parent)", when that is still free;
 * - otherwise the tail of their Notion id, "Title (89abcdef)".
 * The result depends only on the export, so dry runs, plans and re-runs agree.
 * Titles already taken in the space by other content are handled when creating.
 */
export function planTitles(store: ExportStore, spaceOf: (notionId: string) => string = () => ""): Map<string, string> {
  const ordered = store.topologicalOrder();
  const base = objectBaseTitle;
  // Titles only have to be unique within one space.
  let space = "";
  const key = (t: string) => `${space}\u0000${t.toLowerCase()}`;
  const counts = new Map<string, number>();
  for (const o of ordered) {
    space = spaceOf(o.id);
    counts.set(key(base(o)), (counts.get(key(base(o))) ?? 0) + 1);
  }

  const taken = new Set<string>();
  // Titles that stay as they are must not be taken by a renamed object.
  for (const t of counts.keys()) taken.add(t);
  const seen = new Set<string>();
  const out = new Map<string, string>();
  for (const o of ordered) {
    space = spaceOf(o.id);
    const title = base(o);
    if (!seen.has(key(title))) {
      seen.add(key(title));
      out.set(o.id, title);
      continue;
    }
    const pid = store.parentOf(o);
    const parent = pid ? (store.pages.get(pid) ?? store.databases.get(pid)) : undefined;
    const parentTitle = parent ? (out.get(parent.id) ?? base(parent)) : undefined;
    const compact = o.id.replaceAll("-", "");
    // Database rows (meeting notes, requests) are told apart by their date first, unless the
    // title already carries it.
    const isRow = o.kind === "page" && !!pid && store.databases.has(pid);
    const day = isRow ? rowDay(o as ExportedPage) : undefined;
    const max = maxTitle(o.kind);
    // Pages keep the parent's first 100 characters (titles already migrated depend on it); a
    // database gives it a third of its room, so its own title still shows.
    const parentPart =
      parentTitle && (max === MAX_TITLE ? fitTitle(parentTitle).slice(0, 100) : [...parentTitle].slice(0, Math.floor(max / 3)).join("").trimEnd());
    const candidates = [
      ...(day && !title.includes(day) ? [fitTitle(title, ` (${day})`, max)] : []),
      ...(parentTitle && parentPart && key(parentTitle) !== key(title) ? [fitTitle(title, ` (${parentPart})`, max)] : []),
      fitTitle(title, ` (${compact.slice(-8)})`, max),
      fitTitle(title, ` (${compact})`, max),
    ];
    const chosen = candidates.find((c) => !taken.has(key(c))) ?? candidates.at(-1)!;
    taken.add(key(chosen));
    out.set(o.id, chosen);
  }
  return out;
}

/**
 * A database row's day: its date property with a value (the first by property name, so the
 * choice does not depend on the order Notion lists them), else the day it was created, in the
 * local time zone of the machine running n2c.
 */
function rowDay(page: ExportedPage): string | undefined {
  const props = page.properties ?? {};
  for (const name of Object.keys(props).sort()) {
    const v = props[name] as { type?: unknown; date?: { start?: unknown } | null } | null | undefined;
    const start = v && typeof v === "object" && v.type === "date" ? v.date?.start : undefined;
    if (typeof start === "string" && start) return start.slice(0, 10);
  }
  const created = page.createdTime ? new Date(page.createdTime) : undefined;
  // "sv-SE" formats as YYYY-MM-DD.
  return created && !Number.isNaN(created.getTime()) ? created.toLocaleDateString("sv-SE") : undefined;
}
