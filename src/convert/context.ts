import type { ExportedBlock } from "../notion/model.js";

export interface ConvertWarning {
  /** Notion page being converted. */
  pageId: string;
  blockId?: string;
  kind: "unsupported-block" | "degraded-nesting" | "unmapped-user" | "unresolved-link" | "deleted-link" | "unresolved-file" | "other";
  message: string;
  /** For `unresolved-link` and `deleted-link`: the Notion id the link points to. */
  targetId?: string;
}

export interface ResolvedMedia {
  /** Media Services file id (attachment `extensions.fileId`). */
  fileId: string;
  /** e.g. `contentId-<confluencePageId>` */
  collection: string;
  fileName: string;
  /** Download URL used when the file cannot be embedded. */
  downloadUrl?: string;
}

export interface ConvertContext {
  pageId: string;
  codeBlockStyle: "adf" | "macro";
  /** Notion user -> Atlassian account. accountId undefined => fallback to text. */
  resolveUser(notionUserId: string, fallbackName?: string): { accountId?: string; name: string };
  /** Notion page/database id -> Confluence URL. undefined when not migrated. */
  resolvePage(notionId: string): { url: string; title?: string } | undefined;
  /**
   * Notion database id -> migrated Confluence database. For a linked database view, the
   * database it shows, with the view's own `isInline`.
   */
  resolveDatabase(notionId: string): { url: string; isInline: boolean; title?: string } | undefined;
  /**
   * For a linked database view: its Notion URL, and the Notion URL of the database it shows
   * when known. Used to tell readers what was there and how to reach it.
   */
  linkedView?(notionId: string): { notionUrl: string; sourceNotionUrl?: string; sourceExported?: boolean } | undefined;
  /**
   * Whether a Notion page or database that is not migrated was found deleted (in the trash) in
   * Notion. Links to it then keep their text without the link, marked as deleted.
   */
  deletedTarget?(notionId: string): { title?: string } | undefined;
  /** Downloaded file -> uploaded attachment. */
  resolveMedia(block: ExportedBlock): ResolvedMedia | undefined;
  warn(w: Omit<ConvertWarning, "pageId">): void;
}

/** Build a context with sensible defaults; handy for tests and `plan`. */
export function createContext(partial: Partial<ConvertContext> & { pageId: string }): ConvertContext & {
  warnings: ConvertWarning[];
} {
  const warnings: ConvertWarning[] = [];
  return {
    codeBlockStyle: "adf",
    resolveUser: (_id, name) => ({ name: name ?? "unknown user" }),
    resolvePage: () => undefined,
    resolveDatabase: () => undefined,
    resolveMedia: () => undefined,
    warn: (w) => warnings.push({ pageId: partial.pageId, ...w }),
    ...partial,
    warnings,
  };
}
