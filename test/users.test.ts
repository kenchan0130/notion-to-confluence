import { describe, expect, it } from "vitest";
import { UserDirectory, emailCandidates, findAccountIdByEmails } from "../src/users.js";
import { ConfluenceClient } from "../src/confluence/client.js";

const notionUsers = [
  { id: "u1", name: "Alice", type: "person", person: { email: "alice@example.com" } },
  { id: "u2", name: "Bob", type: "person", person: { email: "bob@example.com" } },
  { id: "u3", name: "Carol", type: "person", person: { email: "carol@example.com" } },
  { id: "bot", name: "Bot", type: "bot" },
];

describe("UserDirectory", () => {
  it("parses a CSV with BOM, padded headers and quoted values", () => {
    const csv = '﻿ notion_user_id , email , atlassian_account_id \nu1,,"acc-1"\n\n,BOB@example.com,acc-2\n';
    const dir = UserDirectory.fromSources(notionUsers, csv);
    expect(dir.get("u1")?.accountId).toBe("acc-1");
    expect(dir.get("u2")?.accountId).toBe("acc-2");
    expect(dir.get("u3")?.accountId).toBeUndefined();
  });

  it("lets the CSV win over email lookups, which fill the rest", () => {
    const csv = "notion_user_id,email,atlassian_account_id\n,bob@example.com,acc-csv\n";
    const dir = UserDirectory.fromSources(notionUsers, csv, { u2: "acc-lookup", u3: "acc-3" });
    expect(dir.get("u2")?.accountId).toBe("acc-csv");
    expect(dir.get("u3")?.accountId).toBe("acc-3");
    expect(dir.unresolvedWithEmail().map((u) => u.notionUserId)).toEqual(["u1"]);
  });
});

describe("ConfluenceClient.findAccountIdByEmail", () => {
  const clientReturning = (status: number, body: unknown) =>
    new ConfluenceClient("https://example.atlassian.net", "me@example.com", "token", {
      log: () => undefined,
      fetch: async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    });

  it("picks the human account whose email matches", async () => {
    const c = clientReturning(200, [
      { accountId: "app", accountType: "app", emailAddress: "alice@example.com" },
      { accountId: "other", accountType: "atlassian", emailAddress: "alice.other@example.com" },
      { accountId: "acc-1", accountType: "atlassian", emailAddress: "Alice@example.com" },
    ]);
    expect(await c.findAccountIdByEmail("alice@example.com")).toBe("acc-1");
  });

  it("accepts a single match whose email is hidden", async () => {
    expect(await clientReturning(200, [{ accountId: "acc-2", accountType: "atlassian" }]).findAccountIdByEmail("bob@example.com")).toBe("acc-2");
  });

  it("returns undefined when ambiguous or empty", async () => {
    const two = [{ accountId: "a", accountType: "atlassian" }, { accountId: "b", accountType: "atlassian" }];
    expect(await clientReturning(200, two).findAccountIdByEmail("x@example.com")).toBeUndefined();
    expect(await clientReturning(200, []).findAccountIdByEmail("x@example.com")).toBeUndefined();
  });

  it("explains how to proceed when user search is unavailable", async () => {
    await expect(clientReturning(404, {}).findAccountIdByEmail("x@example.com")).rejects.toThrow(/userMapPath/);
  });
});

describe("email aliases", () => {
  it("tries the email, explicit aliases, then alias domains, without duplicates", () => {
    expect(
      emailCandidates("Alice@example.com", { "alice@example.com": ["a.smith@example.net", "alice@example.org"] }, { "EXAMPLE.com": ["example.org", "example.edu"] }),
    ).toEqual(["Alice@example.com", "a.smith@example.net", "alice@example.org", "Alice@example.edu"]);
    expect(emailCandidates("bob@example.com")).toEqual(["bob@example.com"]);
  });

  it("returns the first address that finds an account", async () => {
    const tried: string[] = [];
    const client = { findAccountIdByEmail: async (e: string) => (tried.push(e), e === "alice@example.org" ? "acc-1" : undefined) };
    expect(await findAccountIdByEmails(client, ["alice@example.com", "alice@example.org", "alice@example.edu"])).toBe("acc-1");
    expect(tried).toEqual(["alice@example.com", "alice@example.org"]);
  });
});
