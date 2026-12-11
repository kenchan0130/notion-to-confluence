/**
 * Local export format. We keep Notion's raw objects (loosely typed) so that the
 * converter can evolve without re-exporting, and add a few fields of our own
 * prefixed with `_`.
 */

export interface NotionUserRef {
  id: string;
  name?: string;
  email?: string;
}

/** A Notion block as returned by the API, plus recursively exported children. */
export type ExportedBlock = {
  id: string;
  type: string;
  has_children?: boolean;
  /** Children fetched recursively (excluding child_page / child_database bodies). */
  _children?: ExportedBlock[];
  /** Path relative to the export dir for Notion-hosted files downloaded at export time. */
  _localFile?: string;
  [key: string]: unknown;
};

export interface ExportedComment {
  id: string;
  createdTime: string;
  createdBy: string;
  /** Raw rich text. */
  richText: RichText[];
  discussionId: string;
  /** Set for a comment on a block of the page rather than on the page itself. */
  blockId?: string;
  /** The start of that block's text. */
  blockExcerpt?: string;
}

export interface ExportedPage {
  kind: "page";
  id: string;
  url: string;
  title: string;
  /** Notion parent: page / data source / workspace / block. */
  parent: { type: string; id?: string };
  createdTime: string;
  createdBy: string;
  lastEditedTime: string;
  lastEditedBy: string;
  icon?: unknown;
  /** Raw page properties (database rows have many; normal pages only `title`). */
  properties: Record<string, unknown>;
  blocks: ExportedBlock[];
  comments: ExportedComment[];
  /** Local files downloaded for `files` properties: property name -> paths. */
  _propertyFiles?: Record<string, string[]>;
  /** When this file was written (ISO). `export --update` uses it, see isUnchanged. */
  _exportedAt?: string;
}

export interface ExportedDataSource {
  id: string;
  name: string;
  /** Raw property schema. */
  properties: Record<string, unknown>;
  rowIds: string[];
  /**
   * The database that owns this data source (its parent). Exports made before linked views were
   * told apart lack it; see `ExportStore.staleExportProblem`.
   */
  databaseId?: string;
}

export interface ExportedDatabase {
  kind: "database";
  id: string;
  url: string;
  title: string;
  parent: { type: string; id?: string };
  isInline: boolean;
  createdTime: string;
  /** Notion user id of the creator (exports made before this field existed lack it). */
  createdBy?: string;
  lastEditedTime: string;
  dataSources: ExportedDataSource[];
  /**
   * Set for a linked database view: it shows a data source of another database and has no rows
   * of its own. `sourceDatabaseId` is that database; missing when it is not shared with the
   * integration (Notion then lists no data source for the view).
   */
  linkedView?: { sourceDatabaseId?: string };
  /** Set on a part of a split database (see `databaseSplits`): the Notion database it comes from. */
  splitOf?: string;
  /** When this file was written (ISO). */
  _exportedAt?: string;
}

export type ExportedObject = ExportedPage | ExportedDatabase;

export interface RichText {
  type: "text" | "mention" | "equation";
  plain_text: string;
  href: string | null;
  annotations: {
    bold: boolean;
    italic: boolean;
    strikethrough: boolean;
    underline: boolean;
    code: boolean;
    color: string;
  };
  text?: { content: string; link: { url: string } | null };
  mention?: {
    type: string;
    user?: { id: string; name?: string; person?: { email?: string } };
    page?: { id: string };
    database?: { id: string };
    date?: { start: string; end: string | null };
    link_preview?: { url: string };
    [k: string]: unknown;
  };
  equation?: { expression: string };
}

export function plainText(rt: RichText[] | undefined): string {
  return (rt ?? []).map((t) => t.plain_text).join("");
}
