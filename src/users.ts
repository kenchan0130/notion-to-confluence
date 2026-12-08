import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";
import { normalizeNotionId } from "./notion/ids.js";

export interface UserMapping {
  notionUserId: string;
  email?: string;
  accountId?: string;
  name?: string;
}

/**
 * Builds the Notion user -> Atlassian accountId mapping from
 * - Notion users.json (export), giving names and, if the integration has the
 *   "read user information including email" capability, emails;
 * - a CSV `notion_user_id,email,atlassian_account_id` maintained by the user
 *   (e.g. generated from the Atlassian Admin API).
 */
export class UserDirectory {
  private readonly byNotionId = new Map<string, UserMapping>();

  /**
   * @param resolved accountIds found by email lookup (`n2c users`), keyed by Notion user id.
   *   The user-maintained CSV wins over it.
   */
  static fromSources(notionUsers: unknown[], csv?: string, resolved: Record<string, string> = {}): UserDirectory {
    const dir = new UserDirectory();
    for (const u of notionUsers as Array<{ id: string; name?: string; type?: string; person?: { email?: string } }>) {
      dir.byNotionId.set(u.id, { notionUserId: u.id, name: u.name, email: u.person?.email });
    }
    if (csv) {
      const byEmail = new Map<string, string>();
      for (const row of parseCsv(csv)) {
        const raw = row.notion_user_id?.trim();
        const id = raw ? normalizeNotionId(raw) : undefined;
        const email = row.email?.trim().toLowerCase();
        const accountId = row.atlassian_account_id?.trim();
        if (!accountId) continue;
        if (id) {
          const cur = dir.byNotionId.get(id) ?? { notionUserId: id };
          dir.byNotionId.set(id, { ...cur, accountId, email: cur.email ?? email });
        } else if (email) byEmail.set(email, accountId);
      }
      for (const m of dir.byNotionId.values()) {
        if (!m.accountId && m.email) m.accountId = byEmail.get(m.email.toLowerCase());
      }
    }
    for (const m of dir.byNotionId.values()) m.accountId ??= resolved[m.notionUserId];
    return dir;
  }

  static async load(usersJsonPath: string, csvPath?: string, resolvedPath?: string): Promise<UserDirectory> {
    let users: unknown[] = [];
    try {
      users = JSON.parse(await readFile(usersJsonPath, "utf8"));
    } catch {
      /* no users.json */
    }
    let csv: string | undefined;
    if (csvPath) {
      try {
        csv = await readFile(csvPath, "utf8");
      } catch (e) {
        throw new Error(`cannot read the user map ${csvPath} (check userMapPath): ${(e as Error).message}`);
      }
    }
    let resolved: Record<string, string> = {};
    if (resolvedPath) {
      try {
        resolved = JSON.parse(await readFile(resolvedPath, "utf8"));
      } catch {
        /* not resolved yet */
      }
    }
    return UserDirectory.fromSources(users, csv, resolved);
  }

  get(notionUserId: string): UserMapping | undefined {
    return this.byNotionId.get(notionUserId);
  }

  resolve(notionUserId: string, fallbackName?: string): { accountId?: string; name: string } {
    const m = this.byNotionId.get(notionUserId);
    return { accountId: m?.accountId, name: m?.name ?? fallbackName ?? notionUserId };
  }

  /** Users with an email but no accountId yet. */
  unresolvedWithEmail(): UserMapping[] {
    return this.all().filter((u) => !u.accountId && u.email);
  }

  all(): UserMapping[] {
    return [...this.byNotionId.values()];
  }
}

/** CSV with a header row → records keyed by column name. */
export function parseCsv(src: string): Array<Record<string, string>> {
  return parse(src, { columns: (h: string[]) => h.map((k) => k.trim()), skip_empty_lines: true, trim: true, bom: true });
}

/**
 * Addresses to look a person up by, in order: the Notion email, its explicit aliases,
 * then the same local part on each alias domain. Keys match case-insensitively; no duplicates.
 */
export function emailCandidates(
  email: string,
  aliases: Record<string, string[]> = {},
  domainAliases: Record<string, string[]> = {},
): string[] {
  const lookup = (map: Record<string, string[]>, key: string) =>
    Object.entries(map).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1] ?? [];
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const out = [email, ...lookup(aliases, email), ...(at > 0 ? lookup(domainAliases, domain).map((d) => `${local}@${d}`) : [])];
  const seen = new Set<string>();
  return out.filter((e) => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
}

/** First accountId found for any of the addresses, tried in order. */
export async function findAccountIdByEmails(
  client: { findAccountIdByEmail(email: string): Promise<string | undefined> },
  emails: string[],
): Promise<string | undefined> {
  for (const e of emails) {
    const id = await client.findAccountIdByEmail(e);
    if (id) return id;
  }
  return undefined;
}
