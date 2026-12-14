import type { Config } from "./config.js";

/**
 * Restriction rules may name Confluence groups by name as well as by id: groups synced from an
 * identity provider (SCIM) are known by their names, and may only appear in Confluence shortly
 * before the import. Names are turned into ids once, before anything is written, so that every
 * run applies the same rule (the state compares the rule with what was applied).
 *
 * Confluence group ids are UUIDs; anything else is taken as a name.
 */
const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isGroupId = (s: string) => GROUP_ID.test(s);

/** Group names used by the restriction rules (not ids), each once. */
export function restrictionGroupNames(config: Pick<Config, "restrictions">): string[] {
  const names = new Set<string>();
  for (const r of config.restrictions)
    for (const s of [r.read, r.update]) for (const g of s?.groups ?? []) if (!isGroupId(g)) names.add(g);
  return [...names];
}

/**
 * The config with every group name in the restriction rules replaced by its id. Throws, naming
 * every group that was not found, before anything is written: a rule that cannot be applied in
 * full must not leave pages open to the whole space.
 */
export async function resolveRestrictionGroups<C extends Pick<Config, "restrictions">>(
  config: C,
  groupIdByName: (name: string) => Promise<string | undefined>,
  /** Instead of throwing, keep missing names as they are and report them here (dry runs, reports). */
  onMissing?: (names: string[]) => void,
): Promise<C> {
  const names = restrictionGroupNames(config);
  if (!names.length) return config;
  const ids = new Map<string, string>();
  const missing: string[] = [];
  for (const name of names) {
    const id = await groupIdByName(name);
    if (id) ids.set(name, id);
    else missing.push(name);
  }
  if (missing.length && onMissing) onMissing(missing);
  else if (missing.length)
    throw new Error(
      `restrictions: no Confluence group named ${missing.map((n) => `"${n}"`).join(", ")}. ` +
        "Check the names (groups synced from an identity provider appear once they are assigned to the Atlassian app), then run again; nothing was written. " +
        "Values shaped like a UUID are taken as group ids, anything else as a name.",
    );
  // A name and the id of the same group (or two spellings of one name) end up once.
  const swap = (s: { users: string[]; groups: string[] } | undefined) => (s ? { ...s, groups: [...new Set(s.groups.map((g) => ids.get(g) ?? g))] } : s);
  return { ...config, restrictions: config.restrictions.map((r) => ({ ...r, read: swap(r.read), update: swap(r.update) })) };
}
