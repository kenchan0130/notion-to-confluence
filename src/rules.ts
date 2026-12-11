import type { ExportStore } from "./export-store.js";
import { normalizeNotionId } from "./notion/ids.js";

/**
 * The rule naming the object itself or its nearest ancestor (Notion ids), and the id it names.
 * Shared by the restriction rules and the space mapping, so both follow the same tree logic.
 */
export function nearestRule<T extends { notionIds: string[] }>(
  store: ExportStore,
  notionId: string,
  rules: readonly T[],
): { rule: T; at: string } | undefined {
  const id = normalizeNotionId(notionId);
  for (const at of [id, ...store.ancestors(id)]) {
    // A part of a split database follows the rules of the Notion database it comes from.
    const ids = [at, store.databases.get(at)?.splitOf].filter((x): x is string => !!x);
    for (const one of ids) {
      const rule = rules.find((r) => r.notionIds.map(normalizeNotionId).includes(one));
      if (rule) return { rule, at }; // `at` stays the part, which is in the store
    }
  }
  return undefined;
}
