import { errorStatus, isNotFound, type ConfluenceClient } from "./confluence/client.js";
import type { ExportStore } from "./export-store.js";
import type { MigrationState } from "./state.js";

export interface VerifyReport {
  notMigrated: string[];
  bodyPending: string[];
  missingInConfluence: string[];
  /** Restrictions were released, so the migration account may no longer open these (not checked). */
  notReadableAfterRelease: string[];
  databaseEntryMismatch: Array<{ notionId: string; notionRows: number; confluenceEntries: number }>;
  ok: number;
}

/** Compares the local export, the state file and what actually exists in Confluence. */
export async function verify(store: ExportStore, state: MigrationState, client: ConfluenceClient): Promise<VerifyReport> {
  const report: VerifyReport = { notMigrated: [], bodyPending: [], missingInConfluence: [], notReadableAfterRelease: [], databaseEntryMismatch: [], ok: 0 };
  for (const o of store.topologicalOrder()) {
    const m = state.get(o.id);
    if (!m) {
      report.notMigrated.push(o.id);
      continue;
    }
    try {
      if (m.kind === "database") {
        await client.getDatabase(m.confluenceId);
        if (o.kind === "database") {
          const notionRows = o.dataSources.reduce((n, d) => n + d.rowIds.length, 0);
          const entries = await client.getAllDatabaseEntries(m.confluenceId);
          if (entries.length !== notionRows) {
            report.databaseEntryMismatch.push({ notionId: o.id, notionRows, confluenceEntries: entries.length });
            continue; // counted as a problem, not as ok
          }
        }
      } else {
        await client.getPage(m.confluenceId);
        if (!m.bodyWritten) {
          report.bodyPending.push(o.id);
          continue;
        }
      }
      report.ok++;
    } catch (e) {
      // After release-restrictions a restricted object answers 404 (or 403) to this account.
      if (m.restrictionsReleased && (isNotFound(e) || errorStatus(e) === 403)) report.notReadableAfterRelease.push(o.id);
      else if (isNotFound(e)) report.missingInConfluence.push(o.id);
      else throw e;
    }
  }
  return report;
}
