import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { glob, isDynamicPattern } from "tinyglobby";

/**
 * The state files `linkStates` names. A plain path must exist and must not be this space's own
 * state file. A glob pattern (`../*\/n2c.state.json`) matches the spaces migrated so far: none is
 * fine, and this space's own file is skipped, so one pattern can sit in every space's config.
 */
export async function expandLinkStates(entries: string[], ownStatePath: string, onNoMatch?: (pattern: string) => void): Promise<string[]> {
  // Real paths, so a symlink or another spelling of this space's own file is caught too.
  const own = existsSync(ownStatePath) ? realpathSync(ownStatePath) : undefined;
  const isOwn = (p: string) => own !== undefined && realpathSync(p) === own;
  const out = new Map<string, string>(); // real path -> path as given
  for (const entry of entries) {
    if (isDynamicPattern(entry)) {
      const found = await glob(entry, { onlyFiles: true, expandDirectories: false, absolute: isAbsolute(entry) });
      // Fine before the other spaces are imported, but also what a typo looks like: say so.
      if (!found.length) onNoMatch?.(entry);
      for (const p of found.sort()) {
        if (!isOwn(p) && !out.has(realpathSync(p))) out.set(realpathSync(p), p);
      }
      continue;
    }
    if (!existsSync(entry)) throw new Error(`linkStates: ${entry} does not exist`);
    if (isOwn(entry)) throw new Error(`linkStates lists this space's own state file (${entry})`);
    if (!out.has(realpathSync(entry))) out.set(realpathSync(entry), entry);
  }
  return [...out.values()];
}
