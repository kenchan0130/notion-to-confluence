import type { RestrictionSet } from "../confluence/client.js";
import { toCsv } from "../db/csv.js";
import type { ExportStore } from "../export-store.js";
import type { ExportedDatabase, ExportedPage } from "../notion/model.js";
import type { UserDirectory } from "../users.js";
import type { Principal, Sharing } from "./sharing.js";

/**
 * Compares who can open each object in Notion with the restrictions n2c will set in Confluence,
 * so access can be checked before migrating.
 */

export interface SharingReportDeps {
  store: ExportStore;
  sharingOf: (notionId: string) => Sharing;
  users: UserDirectory;
  /** Notion group / teamspace id or name, or "workspace" → Confluence group id. */
  principalMap: Record<string, string>;
  /** Confluence space of an object (SpaceRouter.spaceIdFor, so the same rules as the import). */
  spaceOf: (notionId: string) => string;
  /** The restrictions the import sets (Importer.restrictionsFor); undefined = space permissions only. */
  restrictionsFor: (notionId: string) => RestrictionSet | undefined;
}

export interface SharingRow {
  notionId: string;
  kind: "page" | "database" | "row";
  title: string;
  path: string;
  space: string;
  /** Object id the Notion permissions come from (itself, or the ancestor it inherits from). */
  sharingFrom: string;
  sharedWith: string;
  confluenceEquivalent: string;
  unmapped: string;
  n2cRestriction: string;
  concerns: string[];
}

/** Concern codes, also used as summary counters. */
export const CONCERNS = {
  public: "public on the web in Notion",
  opensUp: "limited to specific people in Notion, but open to the whole Confluence space",
  mayLoseAccess: "someone who can open it in Notion is not in the Confluence restriction",
  unmapped: "some Notion people/groups have no Confluence equivalent",
  noData: "no Notion sharing data",
} as const;
type ConcernKey = keyof typeof CONCERNS;

/** Confluence principal of a Notion principal: "account:<id>" / "group:<id>", or undefined. */
export function confluenceEquivalent(p: Principal, users: UserDirectory, map: Record<string, string>): string | undefined {
  const mapped = (...keys: Array<string | undefined>) => keys.map((k) => (k ? map[k] : undefined)).find(Boolean);
  switch (p.kind) {
    case "user": {
      const acc = p.id ? users.get(p.id)?.accountId : undefined;
      return acc ? `account:${acc}` : undefined;
    }
    case "group":
    case "teamspace": {
      const g = mapped(p.id, p.name);
      return g ? `group:${g}` : undefined;
    }
    case "workspace": {
      const g = mapped("workspace");
      return g ? `group:${g}` : undefined;
    }
    default:
      return undefined;
  }
}

export function principalLabel(p: Principal, users: UserDirectory): string {
  const name = p.name ?? (p.kind === "user" && p.id ? users.get(p.id)?.name : undefined);
  const who = p.kind === "workspace" || p.kind === "public" ? p.kind : `${p.kind}:${name ?? p.id ?? "?"}`;
  return `${who}=${p.role}`;
}

const restrictionText = (r: RestrictionSet | undefined) => {
  if (!r) return "none (space permissions)";
  const part = (op: string, s?: { users: string[]; groups: string[] }) =>
    s ? `${op}: ${[...s.users.map((u) => `account:${u}`), ...s.groups.map((g) => `group:${g}`)].join(" ") || "(migration account only)"}` : undefined;
  return [part("read", r.read), part("update", r.update)].filter(Boolean).join("; ");
};

export function buildSharingRows(d: SharingReportDeps): SharingRow[] {
  const objects: Array<ExportedPage | ExportedDatabase> = d.store.topologicalOrder();
  return objects.map((o) => {
    const s = d.sharingOf(o.id);
    const active = s.principals.filter((p) => p.role !== "none");
    const concerns = new Set<ConcernKey>();
    const eq = active.map((p) => ({ p, c: confluenceEquivalent(p, d.users, d.principalMap) }));
    const restriction = d.restrictionsFor(o.id);

    if (!s.principals.length) concerns.add("noData");
    if (active.some((p) => p.kind === "public")) concerns.add("public");
    // Without a restriction the whole Confluence space can open it. That covers the Notion
    // workspace, and so every narrower principal of an object the whole workspace can open.
    const openToAll = !restriction && active.some((p) => p.kind === "workspace");
    const unmapped = openToAll ? [] : eq.filter(({ p, c }) => !c && p.kind !== "public" && p.kind !== "bot" && !(p.kind === "workspace" && !restriction));
    if (unmapped.length) concerns.add("unmapped");
    const limited = active.length > 0 && !active.some((p) => p.kind === "workspace" || p.kind === "public");
    if (limited && !restriction) concerns.add("opensUp");
    const read = restriction?.read;
    if (read) {
      const allowed = new Set([...read.users.map((u) => `account:${u}`), ...read.groups.map((g) => `group:${g}`)]);
      if (eq.some(({ p, c }) => p.kind !== "public" && p.kind !== "bot" && (!c || !allowed.has(c)))) concerns.add("mayLoseAccess");
    }

    const titles = [...d.store.ancestors(o.id)].reverse().map((a) => (d.store.pages.get(a) ?? d.store.databases.get(a))?.title).filter((t): t is string => t !== undefined);
    return {
      notionId: o.id,
      kind: o.kind === "database" ? "database" : o.parent.type === "data_source_id" ? "row" : "page",
      title: o.title,
      path: [...titles, o.title].join(" / "),
      space: d.spaceOf(o.id),
      sharingFrom: s.from === o.id ? "itself" : (s.from ?? s.note ?? ""),
      sharedWith: active.map((p) => principalLabel(p, d.users)).join("; "),
      confluenceEquivalent: eq.map(({ c }) => c).filter(Boolean).join(" "),
      unmapped: unmapped.map(({ p }) => principalLabel(p, d.users)).join("; "),
      n2cRestriction: restrictionText(restriction),
      concerns: [...concerns].map((k) => CONCERNS[k]),
    };
  });
}

export function sharingCsv(rows: SharingRow[]): string {
  const header = ["notion_id", "kind", "title", "path", "confluence_space", "notion_sharing_from", "notion_shared_with", "confluence_equivalent", "unmapped", "n2c_restriction", "concerns"];
  return toCsv(
    header,
    rows.map((r) => [r.notionId, r.kind, r.title, r.path, r.space, r.sharingFrom, r.sharedWith, r.confluenceEquivalent, r.unmapped, r.n2cRestriction, r.concerns.join("; ")]),
  );
}

export interface SpaceSummary {
  space: string;
  objects: number;
  restrictedByN2c: number;
  concerns: Record<string, number>;
}

export function sharingSummary(rows: SharingRow[]): SpaceSummary[] {
  const by = new Map<string, SpaceSummary>();
  for (const r of rows) {
    const s = by.get(r.space) ?? { space: r.space, objects: 0, restrictedByN2c: 0, concerns: Object.fromEntries(Object.values(CONCERNS).map((c) => [c, 0])) };
    s.objects++;
    if (!r.n2cRestriction.startsWith("none")) s.restrictedByN2c++;
    for (const c of r.concerns) s.concerns[c] = (s.concerns[c] ?? 0) + 1;
    by.set(r.space, s);
  }
  return [...by.values()].sort((a, b) => a.space.localeCompare(b.space));
}
