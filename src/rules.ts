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
    const rule = rules.find((r) => r.notionIds.map(normalizeNotionId).includes(at));
    if (rule) return { rule, at };
  }
  return undefined;
}
