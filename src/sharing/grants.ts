import { readFile } from "node:fs/promises";
import { join } from "node:path";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import { normalizeNotionId } from "../notion/ids.js";

/**
 * The connections `n2c connect --apply` added in Notion, so that `connect --revert` can take
 * exactly those away again once the migration is done. A grant is recorded before its request
 * is sent (an interrupted run leaves one that may or may not have been applied; reverting it is
 * harmless either way) and removed once the revert is confirmed. Connections that were there
 * before n2c are never recorded, so they are never removed.
 */
const GrantSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  spaceId: z.string().min(1),
  /** Added in admin mode (the page cannot be read with the login): removed the same way. */
  admin: z.boolean(),
  title: z.string(),
  exportedParent: z.string(),
  grantedAt: z.string(),
});
const GrantsSchema = z.object({ grants: z.array(GrantSchema) });

export type Grant = z.infer<typeof GrantSchema>;
export type Grants = z.infer<typeof GrantsSchema>;

export const grantsPath = (outDir: string) => join(outDir, "connect-grants.json");

export async function loadGrants(outDir: string): Promise<Grants> {
  const path = grantsPath(outDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { grants: [] };
    throw e;
  }
  // This file is the only record of what to undo: never treat a broken one as empty.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${path} is not valid JSON (${e instanceof Error ? e.message : String(e)}); fix it by hand, it lists the connections to remove`);
  }
  const r = GrantsSchema.safeParse(parsed);
  if (!r.success) throw new Error(`${path} is not a list of connections (${r.error.issues[0]?.message ?? "invalid"}); fix it by hand, it lists the connections to remove`);
  return r.data;
}

export async function saveGrants(outDir: string, grants: Grants): Promise<void> {
  await writeFileAtomic(grantsPath(outDir), JSON.stringify(grants, null, 2) + "\n");
}

const key = (g: { id: string; botId: string }) => `${normalizeNotionId(g.id)}:${normalizeNotionId(g.botId)}`;

/** Adds a grant, replacing an earlier record of the same page and integration. */
export function withGrant(grants: Grants, g: Grant): Grants {
  return { grants: [...grants.grants.filter((x) => key(x) !== key(g)), g] };
}

export function withoutGrant(grants: Grants, g: { id: string; botId: string }): Grants {
  return { grants: grants.grants.filter((x) => key(x) !== key(g)) };
}
