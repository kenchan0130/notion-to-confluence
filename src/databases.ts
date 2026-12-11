import type { ExportedDatabase } from "./notion/model.js";
import type { ConfluenceClient, RestrictionSet } from "./confluence/client.js";

export const DATABASE_PROPERTY_KEY = "n2c.source";

/**
 * The public-API half of database migration: create the (empty) database,
 * tag it with its Notion origin, and set permissions. Fields and entries are
 * written through the UI by DatabaseMigrator (src/db/migrator.ts).
 */
export interface DatabaseWriter {
  /** Creates the empty database only, so the caller can record it before anything else can fail. */
  create(db: ExportedDatabase, target: { spaceId: string; parentId?: string }): Promise<{ id: string; webui?: string }>;
  /** Records the Notion origin as a content property. */
  tagSource(confluenceDbId: string, db: ExportedDatabase): Promise<void>;
  setPermissions(confluenceDbId: string, r: RestrictionSet): Promise<void>;
}

export class PublicApiDatabaseWriter implements DatabaseWriter {
  constructor(private readonly client: ConfluenceClient) {}

  async create(db: ExportedDatabase, target: { spaceId: string; parentId?: string }) {
    const created = await this.client.createDatabase({ spaceId: target.spaceId, parentId: target.parentId, title: db.title || "Untitled" });
    return { id: created.id, webui: created._links?.webui };
  }

  async tagSource(confluenceDbId: string, db: ExportedDatabase) {
    await this.client.setDatabaseProperty(confluenceDbId, DATABASE_PROPERTY_KEY, {
      notionId: db.splitOf ?? db.id,
      ...(db.splitOf ? { splitPart: db.id } : {}),
      url: db.url,
      isInline: db.isInline,
      dataSources: db.dataSources.map((d) => ({ id: d.id, name: d.name })),
      createdTime: db.createdTime,
      lastEditedTime: db.lastEditedTime,
      migratedAt: new Date().toISOString(),
    });
  }

  async setPermissions(confluenceDbId: string, r: RestrictionSet): Promise<void> {
    await this.client.setDatabasePermissions(confluenceDbId, r);
  }
}
