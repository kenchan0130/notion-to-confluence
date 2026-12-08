import { compactNotionId } from "./notion/ids.js";
import type { ExportedPage } from "./notion/model.js";
import { type AdfNode, paragraph, text } from "./convert/adf.js";
import type { UserDirectory } from "./users.js";
import type { ConfluenceClient } from "./confluence/client.js";

export const SOURCE_PROPERTY_KEY = "n2c.source";

export interface SourceMetadata {
  notionId: string;
  url: string;
  createdBy: { notionUserId: string; name?: string; accountId?: string };
  createdTime: string;
  lastEditedBy: { notionUserId: string; name?: string; accountId?: string };
  lastEditedTime: string;
  migratedAt: string;
}

/**
 * How original authorship is represented in Confluence.
 * Public APIs cannot set creator or created date, so strategies differ in what
 * they can preserve.
 */
export interface AuthorStrategy {
  readonly name: string;
  /** Client used to write a given page (impersonation would return a per-user client). */
  clientFor(page: ExportedPage): Promise<ConfluenceClient>;
  /** Nodes prepended to the page body (e.g. an info panel). */
  prefixNodes(page: ExportedPage): AdfNode[];
  /** Called after the page exists in Confluence. */
  afterWrite(page: ExportedPage, confluencePageId: string): Promise<void>;
}

export function sourceMetadata(page: ExportedPage, users: UserDirectory): SourceMetadata {
  const who = (id: string) => {
    const m = users.get(id);
    return { notionUserId: id, name: m?.name, accountId: m?.accountId };
  };
  return {
    notionId: page.id,
    url: page.url,
    createdBy: who(page.createdBy),
    createdTime: page.createdTime,
    lastEditedBy: who(page.lastEditedBy),
    lastEditedTime: page.lastEditedTime,
    migratedAt: new Date().toISOString(),
  };
}

/** Writes as the migration account; keeps original authorship as metadata. */
export class ServiceAccountStrategy implements AuthorStrategy {
  readonly name = "service-account";

  constructor(
    private readonly client: ConfluenceClient,
    private readonly users: UserDirectory,
    private readonly opts: { infoPanel: boolean },
  ) {}

  async clientFor(): Promise<ConfluenceClient> {
    return this.client;
  }

  prefixNodes(page: ExportedPage): AdfNode[] {
    if (!this.opts.infoPanel) return [];
    const person = (id: string): AdfNode => {
      const r = this.users.resolve(id);
      return r.accountId ? { type: "mention", attrs: { id: r.accountId, text: `@${r.name}` } } : text(r.name);
    };
    return [
      {
        type: "panel",
        attrs: { panelType: "info" },
        content: [
          paragraph([
            text("Migrated from Notion / created by: "),
            person(page.createdBy),
            text(` (${page.createdTime}) / last edited by: `),
            person(page.lastEditedBy),
            text(` (${page.lastEditedTime}) / `),
            text("Notion original", [{ type: "link", attrs: { href: page.url } }]),
            // Plain text so the site search finds the page by its Notion id.
            text(` / Notion ID: ${compactNotionId(page.id)}`),
          ]),
        ],
      },
    ];
  }

  async afterWrite(page: ExportedPage, confluencePageId: string): Promise<void> {
    await this.client.setPageProperty(confluencePageId, SOURCE_PROPERTY_KEY, sourceMetadata(page, this.users));
  }
}

/**
 * Connect ACT_AS_USER impersonation (JWT bearer grant). Not implemented:
 * requires an installed Connect app, and Connect reaches end of support on
 * 2027-01-31.
 */
export class ImpersonateStrategy implements AuthorStrategy {
  readonly name = "impersonate";
  clientFor(): Promise<ConfluenceClient> {
    throw new Error("authorMode=impersonate is not implemented (requires Connect ACT_AS_USER)");
  }
  prefixNodes(): AdfNode[] {
    throw new Error("authorMode=impersonate is not implemented");
  }
  afterWrite(): Promise<void> {
    throw new Error("authorMode=impersonate is not implemented");
  }
}
