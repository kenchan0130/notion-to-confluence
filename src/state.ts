import { readFile } from "node:fs/promises";
import { Mutex } from "async-mutex";
import writeFileAtomic from "write-file-atomic";

export type MappedKind = "page" | "database" | "database-row";

export interface MappedObject {
  kind: MappedKind;
  confluenceId: string;
  /** Last Confluence version number we wrote (pages only). */
  version?: number;
  /** Notion last_edited_time at the time of the last successful import. */
  notionLastEditedTime?: string;
  /** true once pass 2 (body with resolved links) has been written. */
  bodyWritten?: boolean;
  /** Pages/databases: web UI path from the API (`_links.webui`), e.g. /spaces/KEY/database/123. */
  webui?: string;
  /** Confluence space the object was created in (absent = confluence.spaceId). */
  spaceId?: string;
  /** The restriction set last applied (JSON), so a changed rule is re-applied and an unchanged one is not. */
  restrictionsApplied?: string;
  /** true after `release-restrictions` took the migration account out of `restrictionsApplied`. */
  restrictionsReleased?: boolean;
  /** page: the Notion title at the last body write; a different one means it was renamed in Notion. */
  notionTitle?: string;
  /** page: bodyHash() of the export at the last body write (absent: written by an older version). */
  bodyHash?: string;
  /** page: linksKey() of where its links went at the last body write (absent: none, or an older version). */
  linksResolved?: string;
  /** page: a row page whose database is not migrated, written with its properties table. */
  rowProperties?: boolean;
  /** database: true once the n2c.source content property is set. */
  sourceTagged?: boolean;
  /** true once the from-notion / notion-<id> labels have been added. */
  labeled?: boolean;
  /** database-row of a split database: the Confluence parent it was placed under (see `databaseSplits`). */
  parentId?: string;
  /** page: the body was written with links resolved for split databases (see `databaseSplits`). */
  splitLinked?: boolean;
  /** database-row: id of the Confluence database entry for this row. */
  entryId?: string;
  /** database: progress flags of the UI-driven steps (so re-runs resume). */
  db?: { fieldsDefined?: boolean; pasteDone?: boolean; relationsDone?: boolean };
  /** Notion comment ids already posted as footer comments (so a resumed run posts each once). */
  commentsWritten?: string[];
  /** Uploaded attachments: local path -> attachment info. */
  attachments?: Record<string, { attachmentId: string; fileId: string; sha256?: string }>;
}

interface StateFile {
  version: 1;
  objects: Record<string, MappedObject>;
}

/**
 * Local source of truth for notionId -> Confluence id. We do not look pages up
 * by content property: CQL cannot search property values unless they are
 * indexed, which requires an app.
 */
export class MigrationState {
  private constructor(
    private readonly path: string,
    private readonly data: StateFile,
  ) {}

  static async load(path: string): Promise<MigrationState> {
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as StateFile;
      if (raw.version !== 1) throw new Error(`unsupported state version: ${String(raw.version)}`);
      return new MigrationState(path, raw);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return new MigrationState(path, { version: 1, objects: {} });
      throw e;
    }
  }

  get(notionId: string): MappedObject | undefined {
    return this.data.objects[notionId];
  }

  set(notionId: string, obj: MappedObject): void {
    this.data.objects[notionId] = obj;
  }

  update(notionId: string, patch: Partial<MappedObject>): MappedObject {
    const cur = this.data.objects[notionId];
    if (!cur) throw new Error(`not in state: ${notionId}`);
    const next = { ...cur, ...patch };
    this.data.objects[notionId] = next;
    return next;
  }

  delete(notionId: string): void {
    delete this.data.objects[notionId];
  }

  entries(): Array<[string, MappedObject]> {
    return Object.entries(this.data.objects);
  }

  private readonly saveLock = new Mutex();

  /**
   * Atomic write (write-file-atomic) so a crash never leaves a truncated state file.
   * Saves are serialized: database workers run in parallel and share this state.
   */
  save(): Promise<void> {
    return this.saveLock.runExclusive(() => writeFileAtomic(this.path, JSON.stringify(this.data, null, 2)));
  }
}
