import type { Config } from "./config.js";
import type { ConfluenceClient } from "./confluence/client.js";
import type { ExportStore } from "./export-store.js";
import type { ExportedDatabase, ExportedPage } from "./notion/model.js";
import { nearestRule } from "./rules.js";

type SpaceRule = Config["spaces"][number];

/**
 * Decides the Confluence space of every exported object: the space of the nearest `spaces`
 * rule (the object itself or an ancestor), else `confluence.spaceId`.
 */
export class SpaceRouter {
  private readonly ruleSpaceId = new Map<SpaceRule, string>();
  private readonly keyById = new Map<string, string>();
  private readonly homepageById = new Map<string, string | undefined>();

  constructor(
    private readonly config: Config,
    private readonly store: ExportStore,
  ) {}

  /** Looks up ids and keys of every configured space. Call once before routing. */
  async resolve(client: Pick<ConfluenceClient, "getSpace" | "getSpaceByKey">): Promise<void> {
    const remember = (s: { id: string; key: string; homepageId?: string }) => {
      this.keyById.set(s.id, s.key);
      this.homepageById.set(s.id, s.homepageId);
      return s.id;
    };
    remember(await client.getSpace(this.config.confluence.spaceId));
    for (const rule of this.config.spaces) {
      const s = rule.spaceId ? await client.getSpace(rule.spaceId) : await client.getSpaceByKey(rule.spaceKey!);
      this.ruleSpaceId.set(rule, remember(s));
    }
  }

  /** Space id for routing without a client (dry runs, plans): configured ids, or the key as a stand-in. */
  spaceIdFor(notionId: string): string {
    const hit = nearestRule(this.store, notionId, this.config.spaces);
    if (!hit) return this.config.confluence.spaceId;
    return this.ruleSpaceId.get(hit.rule) ?? hit.rule.spaceId ?? `key:${hit.rule.spaceKey}`;
  }

  keyOf(spaceId: string): string | undefined {
    return this.keyById.get(spaceId);
  }

  /**
   * Confluence parent for an object whose Notion parent is not exported or lives in another
   * space: the rule's parentId, else (default space only) confluence.rootParentId, else the space root.
   */
  rootParentFor(obj: ExportedPage | ExportedDatabase): string | undefined {
    const hit = nearestRule(this.store, obj.id, this.config.spaces);
    if (hit) return hit.rule.parentId;
    return this.config.confluence.rootParentId;
  }

  /** Whether the Notion parent goes to the same space (so it can stay the Confluence parent). */
  sameSpaceAsParent(obj: ExportedPage | ExportedDatabase, parentNotionId: string): boolean {
    return this.spaceIdFor(parentNotionId) === this.spaceIdFor(obj.id);
  }
}
