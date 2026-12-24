# notion-to-confluence

A CLI (`n2c`) that migrates Notion pages and databases to Confluence Cloud through their APIs.

Confluence's built-in Notion importer cannot do the following. This tool fills those gaps:

- Keep the Notion id and the original author/dates on each Confluence page (content property `n2c.source` and an info panel at the top of the page).
- Turn code blocks into Confluence code blocks with a language. The default is the native ADF `codeBlock`, which is Confluence's current best practice; the legacy `code` macro is optional.
- Rewrite links between pages and mentions into Confluence links and mentions.
- Apply view/edit restrictions from rules in the config file.
- Turn Notion databases into Confluence Databases, including field types, entries, users, page links and relations, and mirror Notion's placement: a standalone database, an inline database embedded in a page body, and pages under database rows.

## How it works

```
export   Notion → out/notion/ (JSON + attachments)
plan     convert offline; report unsupported blocks and unmapped users
users    map Notion users to Atlassian accounts by email (import does this too)
lookup   find a migrated object by Notion id/URL or Confluence id
release-restrictions  after the migration, remove the migration account from restrictions
import   out/ → Confluence (progress is recorded in n2c.state.json; re-running resumes)
           1. create every page and database
           2. write page bodies
           3. write database fields and entries (browser automation)
verify   cross-check the export, the state file and Confluence
```

- Attachments are downloaded during `export`, because Notion's file URLs expire after about an hour.
- Pass 1 creates every page with a stub body so that all ids exist. Pass 2 writes bodies with links and mentions resolved.
- A page or database that fails does not stop the others. It is listed under `failures` in `out/import-report.json`, the children of a page that could not be created are skipped, and the exit code is 1. Re-run `import` to retry them.
- The local `n2c.state.json` is the source of truth for the Notion id → Confluence id mapping. Content property values cannot be searched with CQL.

## Setup

n2c is not published to npm; run it from a clone of this repository. It needs Node.js 22 or
later and Google Chrome (for the database steps).

```sh
git clone https://github.com/kenchan0130/notion-to-confluence.git
cd notion-to-confluence
npm ci
cp n2c.config.example.json n2c.config.json   # then edit the values
npm run n2c -- --help
```

Every command in this README is run as `npm run n2c -- <command>` from the repository. Where it
says `n2c <command>`, that is short for the same. To have a plain `n2c` command instead, build
and link it once: `npm run build && npm link` (undo with `npm unlink -g notion-to-confluence`).

### Notion: the connection and its access

The export reads Notion through an internal connection (integration). It sees only the pages
and databases that were shared with it, and everything under them.

1. **Create the connection** (a Workspace Owner has to do this) in the developer portal,
   https://www.notion.so/profile/integrations, as an internal connection for the workspace
   being migrated.
2. **Capabilities:** enable
   - Read content
   - Read comments
   - **Read user information including email addresses** (emails map people to Atlassian accounts)

   No insert or update capability is needed: the export only reads.
3. **Give it access to everything to migrate.** Sharing a page shares everything under it.
   - Teamspace and workspace pages: a connection owner (its creator and the Workspace Owners)
     opens the connection's **Content access** tab in the developer portal, clicks **Edit access**
     and selects the top-level pages and databases; or anyone who can edit a page shares it from
     the page's `•••` menu → **Connections**.
   - **Private pages** (the "Private" section): only the person who owns them can see them, so
     only they can share them, and the Content access picker of a Workspace Owner does not list
     them. Other members cannot open the developer portal's Content access tab of the connection,
     so ask each owner to open their top-level private page and use `•••` → **Connections** →
     the connection's name (everything under it follows), or to move the pages into a teamspace
     first. If a workspace setting stops members from adding connections, a Workspace Owner has
     to allow it for the time of the migration. See
     [Target spaces, private pages and restrictions](#target-spaces-private-pages-and-restrictions)
     for keeping them private in Confluence.
   - Databases synced from another tool (e.g. a Jira sync) are read like any other database.
4. **Copy the token** ("Internal integration secret") and set `NOTION_TOKEN`, or paste it when
   prompted (see below). Paste the token alone, with the input method set to direct input.
5. **List the roots** in `notion.rootIds`: the ids of the top-level pages or databases to
   migrate (the 32 hex characters at the end of a Notion URL).
   `n2c roots` lists the roots of what is shared with the connection with their ids: pages and
   databases at the top of the workspace or a teamspace (its sidebar), and those shared on their
   own below a page the connection cannot see (`parent-not-shared`). `n2c roots --write` replaces
   `notion.rootIds` with them and prints what was added and removed; `export` with no root ids
   says to run it. Notion has no connection setting for a whole teamspace: share each
   top-level page (the Content access picker can select several at once).
   A root can also be a single row page of a database that is not migrated (say, the few rows
   other pages link to). It becomes a page; its properties, which no database entry holds,
   are shown as a name/value table at the top of its body (empty ones left out; a relation to
   a page that is not in Confluence is counted, not linked). Put it under a page of your choice
   with a `spaces` rule's `parentId`.
6. **Check** with `n2c export` and `n2c plan`: anything not shared with the connection is
   simply missing. `n2c sharing-report` shows who can open each object in Notion, and
   `n2c connect` finds what the connection cannot see under the roots and adds it there
   (see [Pages the connection cannot see](#pages-the-connection-cannot-see-n2c-connect)).

The Notion API version is pinned to `2025-09-03` (`notion.apiVersion`). In this version one database can have several data sources.

For `n2c sharing-report`, log in to Notion in the window it opens with an account that can see
the migrated pages (a Workspace Owner sees the most; nobody sees other people's private pages).

### Confluence Cloud: the migration account

Everything is written by one Atlassian account, "the migration account": through its API token
for the REST calls, and through its browser session (`n2c login`) for the database UI. **Use the
same account for both**: restrictions set by n2c include the API token's account, so a different
browser account could not open restricted databases.

1. **Pick the account.** A dedicated account (e.g. "Notion migration") makes the migrated
   content's authorship clear; your own account works too. Pages, comments and databases are
   created by this account (the original authors are kept in the info panel and comments).
2. **Product access:** Confluence on the site. To look people up by email (`n2c users`, run by
   `import`), the site also needs Jira and the account needs the "Browse users and groups"
   global permission; otherwise map people in `user-map.csv` (see [User mapping](#user-mapping)).
3. **Target spaces:** create them first (n2c does not create spaces) and make the migration
   account a **space admin** of each one (Space settings → Users / permissions). Admin covers
   everything n2c does: creating pages, databases, comments, attachments and labels, and
   setting page and database restrictions. Without admin, it needs at least: view, add pages,
   add comments, add attachments, add/delete restrictions, and permission to create
   databases.
4. **Personal spaces** used for private pages (`spaceKey: "~<accountId>"` in `spaces`): the
   owner of each personal space, or a site admin, has to add the migration account with the
   permissions above.
5. **API token:** create one at https://id.atlassian.com/manage-profile/security/api-tokens while
   logged in as the migration account. Use an API token **without scopes** (the classic kind):
   n2c calls the site URL directly, which scoped tokens cannot use.
6. **Browser session:** run `n2c login` and log in as the migration account
   (see [Browser login](#browser-login-needed-for-databases)).
7. **Parent page (optional):** `confluence.rootParentId` puts everything under one page;
   otherwise it goes under the space homepage.
8. **Notifications:** creating many pages notifies people who watch the space or the parent
   page. Tell them, or have them stop watching, before a large import.
9. **After the migration:** run `n2c release-restrictions` to take the migration account out of
   the restrictions it was added to, then remove its space admin rights if it should not keep
   them.

Settings:

- Site URL, e.g. `https://your-site.atlassian.net`
- The migration account's email
- Its API token

### Where settings come from

Each value is read from its environment variable when set. Otherwise the tool asks for it on the terminal (`/dev/tty`, so prompting works even when stdin/stdout are piped). Tokens are typed without echo; the URL and email are shown. Each value is asked at most once per run.

| Value | Environment variable | Other sources (before prompting) | Input echoed |
|---|---|---|---|
| Confluence site URL | `CONFLUENCE_BASE_URL` | `--base-url` (takes precedence), `confluence.baseUrl` in `n2c.config.json` | yes |
| Atlassian account email | `CONFLUENCE_EMAIL` | | yes |
| Atlassian API token | `CONFLUENCE_API_TOKEN` | | no |
| Notion integration token | `NOTION_TOKEN` | | no |

The site URL may be given without the scheme or with a path (`your-site.atlassian.net`, `https://your-site.atlassian.net/wiki/`); it is normalized to `https://your-site.atlassian.net`.

Without a terminal (CI), a missing value is an error naming the environment variable to set.

### Browser login (needed for databases)

Confluence Databases has no public API for writing fields or entries, so the tool drives the Confluence UI in a browser. Store a browser session once:

```sh
npm run n2c -- login     # asks for the site URL if not set; a browser opens; log in as usual (SSO and 2FA work)
npm run n2c -- logout    # delete the stored session (--notion: the stored Notion one)
```

- The session (Playwright `storageState`) is stored in the **OS keyring**: Keychain on macOS, Credential Manager on Windows, Secret Service on Linux. Service `n2c`, account `storage-state:<site host>`.
- It is gzipped, base64-encoded and split into chunks so that each fits Windows' per-credential limit (about 2.5KB): `…#0`, `#1`, … plus a `#meta` entry with the chunk count and a sha256. On load the chunks are reassembled and checked against the sha256; a corrupt session asks you to run `n2c login` again.
- The session is handed to the browser in memory. It is never written to disk and its values are never logged.
- For CI or Linux without a Secret Service, `--insecure-file-store` stores it in `.n2c/insecure-credentials/` with 0600 permissions. **That file is your login; handle it accordingly.**
- If the session has expired, `import` stops before writing anything and tells you to run `n2c login`.
- The tool uses your installed Chrome (`browser.chromeChannel`, default `chrome`). It does not download Playwright browsers.

### User mapping

Mentions, user fields and authors need each Notion user's Atlassian accountId. `n2c users` (also run by `import`) looks every Notion user that has an email up in the site's user search (`/rest/api/3/user/search`, which needs Jira on the site) and caches the result in `out/atlassian-users.json`. People it cannot find, and bots without an email, can be added to `user-map.csv`, which wins over the lookup:

```csv
notion_user_id,email,atlassian_account_id
<notion user id>,,<accountId>
,someone@example.com,<accountId>
```

When people use a different address on the Atlassian side, list it in the config instead:

```json
"emailAliases": { "alice@example.com": ["alice.smith@example.org"] },
"emailDomainAliases": { "example.com": ["example.org"] }
```

Each Notion email is tried first, then its `emailAliases`, then the same name at each `emailDomainAliases` domain. The first address that finds an account wins.

People who cannot be mapped become plain "@name" text and are listed in the `plan` report.

## Target spaces, private pages and restrictions

`spaces` and `restrictions` are lists of rules on the Notion tree. A rule names Notion pages or databases and applies to them and everything under them; the nearest rule wins. Everything without a `spaces` rule goes to `confluence.spaceId`.

```json
"spaces": [
  { "notionIds": ["<teamspace root page>"], "spaceKey": "TEAM" },
  { "notionIds": ["<someone's private page>"], "spaceKey": "~<their accountId>", "parentId": "<optional page id>" }
],
"restrictions": [
  { "notionIds": ["<someone's private page>"], "ownerOnly": true },
  { "notionIds": ["<page>"], "read": { "users": [], "groups": ["<group id>"] } },
  { "notionIds": ["<page>"], "read": { "users": ["<accountId>"], "groups": ["<group name>"] } }
]
```

- Groups can be given by id or by name. Names (anything that is not a UUID) are looked up in Confluence when `import` or `release-restrictions` starts; if one is not found, the run stops before writing anything, so no page is left open because its group was missing (`import --dry-run` only warns). Names compare without regard to case; values shaped like a UUID are taken as ids. `sharing-report` looks the names up too (asking for the Confluence login) to compare them with the mapped Notion groups. Groups synced from an identity provider (SCIM) appear in Confluence only once they are assigned to the Atlassian app.

- Titles only have to be unique within a space, so repeats are resolved per space: the first keeps the title; a later database row gets its date, "Title (2026-08-27)" (its first date property, else the day it was created); anything else gets its parent's title, "Title (Parent)"; when those are taken too, the end of its Notion id, "Title (89abcdef)". `plan` lists every renamed title.
- `ownerOnly` limits viewing and editing to the Notion creator of the named page. If that person has no Atlassian account mapping, the page stays restricted to the migration account and the report says so. It never falls back to unrestricted.
- Restrictions are applied right after each page or database is created, while it is still an empty stub, and re-applied on later runs only when the rule changed.
- The migration account is added to every restriction so that later passes and re-runs keep working (an `import` after `release-restrictions` adds it back only to the pages and databases it writes, and then says to run `release-restrictions` again). A rule with `read` only also gets an edit restriction naming just the migration account while it is applied: on Confluence Cloud, a page restricted for viewing without an edit restriction cannot be edited even by those who may view it, the migration account included. `release-restrictions` sets the rule as written, so that edit restriction goes again; give `update` in the rule when the people who may view should also edit. Run `n2c release-restrictions` when the migration is finished. It leaves the account on anything where no one else is listed, because an empty restriction would make the page open.
- Private pages: the connection only sees pages shared with it, and only the owner of a private page can share it (see [Notion: the connection and its access](#notion-the-connection-and-its-access)). Ask owners to share them (or move them to a teamspace) before `export`. To keep them private in Confluence, combine a `spaces` rule (their personal space or a restricted parent) with `ownerOnly`.

### Checking access before migrating (`n2c sharing-report`)

The Notion API does not expose sharing, so `n2c sharing-report` opens a browser window on Notion, waits for you to log in, and reads each exported page's sharing through the Notion web app's own requests in that window. It writes:

- `out/sharing-report.csv`: one row per page, database and row, with who it is shared with in Notion (its own entries plus those inherited from its ancestors, up to the nearest one whose sharing does not inherit from its parent), the Confluence space, the restriction n2c will set, and concerns: public in Notion; limited in Notion but open to the whole Confluence space; someone who can open it in Notion is not in the restriction; people or groups with no Confluence equivalent.
- `out/sharing-summary.json`: counts per space.

Notion groups, teamspaces and the whole workspace are matched to Confluence groups through `sharing.principalMap` (key: Notion id or name, or `workspace`; value: Confluence group id). People are matched through the user mapping.

The Notion login (used by `sharing-report`, `connect` and `resolve-views`) is stored like the Confluence one: its Notion cookies go in the OS keyring, under service `n2c`, account `storage-state:notion:<Notion host>`, so later runs, for other spaces too, ask you to log in only after it expires. It is never written to disk or logged, and the run that first stores it says so. This session can read and change everything the Notion account can, so delete it when the migration is done with `n2c logout --notion`, or pass `--no-store-session` to log in every time without storing it.

The Notion requests are not an official API and their format has not been checked yet. Run with `--dump` to keep the raw responses in `out/notion-sharing-raw/`, and `--from-dump out/notion-sharing-raw` to rebuild the report from them without opening Notion.

## Finding migrated content by Notion id

| Where | What |
|---|---|
| Labels on every page and database | `from-notion` and `notion-<id without dashes>`. CQL: `label = "notion-0123456789abcdef0123456789abcdef"` |
| Info panel at the top of each page | link to the Notion original and `Notion ID: <id without dashes>` as plain text, so site search finds it |
| Content property `n2c.source` on pages and databases | Notion id, URL, authors and times (JSON; read it through the API) |
| `Notion ID` field of each database | the Notion id of the row |
| `n2c lookup <id or URL>` | the Confluence URL, from the local state file |

Content properties cannot be searched with CQL: that needs an index schema, which only Connect apps can register. Set `convert.labels: false` to skip the labels.

## Usage

```sh
npm run n2c -- roots             # top-level pages shared with the connection; --write sets notion.rootIds
npm run n2c -- export            # --resume skips what is already exported; --update re-exports only changes
npm run n2c -- resolve-views     # linked views whose source the API does not name (log in to Notion in the browser)
npm run n2c -- check-links       # links to Notion pages in the trash, marked as deleted instead (log in to Notion in the browser; NOTION_TOKEN, if given, checks what the login cannot read)
npm run n2c -- plan              # details in out/plan-report.json
npm run n2c -- sharing-report    # Notion sharing vs. the restrictions n2c sets (log in to Notion in the browser)
npm run n2c -- connect           # pages under the roots the connection cannot see; --apply adds it to them, --admin also to those your login cannot read, --self gives you read access to those (for sharing-report), --revert removes what it added, --content-search compares the export with the admin content search CSV
npm run n2c -- import --dry-run
npm run n2c -- import            # --force rewrites bodies even if Notion did not change
npm run n2c -- verify
```

### Pages the connection cannot see (`n2c connect`)

A page whose sharing does not inherit from its parent (in Notion, a page shared with a few people only) does not get the connection added to a root, and the public API leaves it out without an error: its parent's body is exported without it. `n2c connect` finds such pages and databases and adds the connection to them, as the Notion app's **… → Connections** menu does:

```sh
npm run n2c -- connect            # list them (out/connect-report.json); changes nothing
npm run n2c -- connect --apply    # add the connection to the listed ones
npm run n2c -- export --update    # reads their parents again
npm run n2c -- import
# when the migration is done:
npm run n2c -- connect --revert --apply   # remove the connections n2c added
```

- It opens a browser window on Notion like `sharing-report` (same stored login), reads each exported page through the web app, and walks everything in their `content` that the export does not have, nested in toggles and columns too. It lists the pages and databases there with their own sharing (which do not inherit the connection), at any depth. One without its own sharing already inherits the connection and was only created since the export: it is listed as such, not changed. Deleted ones are skipped.
- The connection to add is the one every root is shared with, with the capabilities it has there; when the roots are shared with several, pick one with `--bot <id>` (the id is in the error).
- `--apply` adds it as the logged-in user, through the request the app itself sends (recorded from the app, 2026-12-12), reads the page again to confirm, and reports each one; one failure does not stop the others. Unlike the menu, it does not change the page's last edited time.
- Adding the connection does not change the parent's last edited time, so `export --update` would keep the parent's old body. `connect` writes the parents to `out/notion/refresh.json`, and the next `export --update` reads them again; those it could not reach stay in the file for the run after. `export --update --refresh <id...>` does the same for pages you name.
- A page shared so narrowly that your login cannot read it either is listed as `unreadable` (type and title unknown) with "needs --admin". A Workspace Owner can add the connection to it with `connect --admin --apply`: the request is sent in admin mode, as **Settings → Content search** sends its permission changes (recorded from the app, 2026-12-13), and the result is checked through the public API with `NOTION_TOKEN`, since the login still cannot read the page. You still do not see its content, and nobody gets access but the connection.
- Every connection `--apply` adds is recorded in `out/connect-grants.json` before its request is sent. `connect --revert` lists them and `connect --revert --apply` removes exactly those (in admin mode where they were added so), checks through the public API that the connection no longer reads each one, and drops the record of those removed. `NOTION_TOKEN` has to be the token of the connection being added or removed. A page that is in the Notion trash and still read by the connection is reported as such and stays recorded. Before adding to a page the login cannot read, it asks the API whether the connection reads it already (added by hand); such a page is reported as already connected and not recorded, so `--revert` leaves it. A grant not seen within a few seconds is reported as failed but stays recorded (it may land later), so that `--revert` still covers it. Connections that were there before n2c are not recorded and not removed. Run it when the migration, and any later `export --update`, is done; deleting the connection itself removes all of its access at once too. TODO(verify): removing the connection (`bot_permission` with `role: "none"`) has not been seen in the app; removing your own access (`--self`, below) has.
- `sharing-report` cannot tell who a page your login cannot read is shared with ("no permissions found"). `connect --self` lists the topmost exported pages and databases your login cannot read, and `connect --self --apply` gives your own account read access to them in admin mode, the way **Settings → Content search** adds a person; run `sharing-report` again to see their sharing. The access is recorded in `out/connect-grants.json` like the connections; `connect --revert --self --apply` takes it away; `connect --revert --apply` removes only the connections. Your access then shows in `sharing-report` too, until it is taken away. The request is sent without the `invite_id` the app adds; giving and taking away the access were both seen to work in admin mode on one workspace (2026-12-14).
- Only what lies under the roots is touched. Rows of a database with their own sharing are not found (they are in no page's content), nor pages at the top of a teamspace that are not roots (the Content access picker lists only what your login reads), nor pages inside a page your login cannot read. Use `--content-search` (below) to check that nothing is missing. Links and mentions to pages outside the roots stay as they are; share those yourself if they should be migrated.
- It writes Notion permissions: read the list before `--apply`, and set the Confluence `restrictions` for those pages first, since they are usually limited on purpose.

#### Checking that nothing is missing (`connect --content-search`)

`connect` only looks below the pages the export has. The admin content search of an Enterprise workspace lists every page, those nobody shared with you included, and can be downloaded as CSV: **Settings → Content search**, no filter (the Teamspace filter takes one teamspace at a time), the download button, then unzip it. Compare it with the export:

```sh
npm run n2c -- connect --content-search ~/Downloads/AdminContentSearch-….csv --teamspace "Team A" "Team B"
npm run n2c -- connect --content-search … --teamspace … --apply --admin
# add the ids it prints as "at the top of a teamspace" to notion.rootIds, then
npm run n2c -- export --update
npm run n2c -- import
```

- `--teamspace` names the teamspaces this config migrates, as the CSV's `Teamspace` column writes them (private pages are `N/A` there and never compared); a name with no active page stops the run. Only `Active` pages count. A child page listed in an exported body counts as exported only if it has a file of its own.
- Each page the export lacks is read through the Notion web app with the stored login, with the blocks above it up to the nearest exported page or the top of the teamspace (records only, not page content), and sorted by why it is missing. The counts are logged; the ids and kinds go to `out/content-search-report.json`:

  | Kind | Meaning | What happens |
  |---|---|---|
  | `removed` | outside the roots now, and `export --update` took it, or a page above it, out (taken out of the roots, or no longer shared there) | left out; under an exported page such a page is checked like the others below instead (it may have lost its sharing) |
  | `template` | a database template, or inside one (the API does not return templates) | left out |
  | `deleted` | it or a page above it is deleted | left out |
  | `detached` | a block above it is no longer in its parent's content, so no page shows it (often leftovers of Notion's sample pages) | left out; share it by hand if it is wanted |
  | `in-body` | AI meeting notes in an exported page | migrated in that page's body |
  | `linked-view` | a view of a database the export has | the page shows that database |
  | `inherits` | under an exported page and shared like it: new or moved in since the export | `export --update` reads its exported ancestor again (`out/notion/refresh.json`) |
  | `hidden` | its own sharing leaves the connection out | `--apply` adds the connection |
  | `top-level` | at the top of a teamspace, not a root | `--apply` adds the connection; add it to `notion.rootIds` |
  | `unreadable` | your login cannot read it (where it sits is unknown, so each one is a target) | `--apply --admin` adds the connection in admin mode |
  | `under-target` | inherits from the nearest page above with sharing of its own, which is a `hidden`, `top-level` or `unreadable` target | follows that one (when that one is not a target, a column or a page the CSV does not list, the page is `hidden` itself) |

- A database row with sharing of its own that was connected later can be readable to the integration and still be left out of the database query. `connect` records such rows (and every row whose parent the API names as a database) in `out/notion/extra-rows.json`; every `export` reads them directly and adds them to their database. The file is kept.
- Pages that inherit from a target get the connection with it; a page with sharing of its own is a target wherever it is. Exported pages the login cannot read (connected with `--admin`) still count as exported. A root the login cannot read is fine: the integration is taken from the other roots. The connection, the records of what was added, the checks and `--revert` are those of `connect`. For a page the login cannot read, where it sits is asked through the public API once the connection is on it: a page at the top of a teamspace is printed as a new root, one under an exported page has that page read again.
- Run it again after `export --update`: what is left should be the kinds that are left out on purpose.

### Keeping up with Notion (`export --update`)

After the first migration, `export --update` re-reads only what changed in Notion and a following `import` writes just that:

- A page is fetched again only when its `last_edited_time` differs from the exported file (database rows are compared using the data source query, so an unchanged row costs no call). Notion rounds that time to the minute, so a file written within a minute of the edit is fetched again too.
- Notion does not always move a page's `last_edited_time`: blocks deleted through the API (not the Notion editor) leave it as it was, so `--update` misses that change. Edit the page in Notion, or run `import --force`, to write it again.
- Adding a comment does not change a page's `last_edited_time` either, so `--update` keeps the comments of unchanged pages. A full `export` reads them all again; `import` then posts the new ones.
- New pages, databases and rows are added. Databases are always re-read for their row lists.
- Objects that are gone (deleted, archived, moved out of the roots, or no longer shared with the integration) are listed in `out/notion/update-report.json` and their files moved to `out/notion/removed/`. Nothing is deleted in Confluence: review the report and remove or archive those pages by hand.
- `import` then rewrites the bodies whose Notion edit time changed (renaming pages renamed in Notion; database titles are not renamed), adds the new objects and rows, and repairs changed database values.
- Links and mentions that resolve nowhere stay Notion links, and `plan` lists them as `unresolved-link`. `n2c check-links` reads their targets through the Notion web app (same login as `sharing-report`) and records those in the trash in `out/notion/link-targets.json`; from then on such a link keeps its text, loses the link and is followed by "(deleted in Notion)", and `plan` counts it as `deleted-link`. Only a trashed record counts (the page itself, or a page above it): a target the login cannot read is then looked up with the integration's token (`NOTION_TOKEN`, when given or entered at the prompt), which sees pages connected to it with `connect --admin`; one neither can read (not shared, or deleted for good) stays a Notion link. Run it again after a restore: a target found again is no longer marked, and a page migrated since always wins.
- `import` also rewrites a body when one of its links or mentions now goes somewhere else (or its target is found deleted), for example to a page migrated since (added to `rootIds`, one that failed before, or one in another space listed in `linkStates`). Links to Notion pages are recognized on `www.notion.so`, `app.notion.com`, `www.notion.com` and `*.notion.site`, and as `/<id>` paths. A state file written before n2c recorded where links went has no record of it: the first `import` with such a state rewrites, once, every body with a link to a migrated page or database (a child page counts).

Main `import` options:

| Option | Meaning |
|---|---|
| `--skip-db-content` | Do not write database fields and entries (no browser). Databases are still created, restricted and embedded. |
| `--browser auto\|chromium\|lightpanda` | Browser backend (default: `browser.backend`). |
| `--concurrency N` | Databases processed in parallel (default 4). |
| `--headed` | Show the browser (for debugging). |

Check that browser automation works before migrating:

```sh
npm run n2c -- browser-check --database-url https://<site>.atlassian.net/wiki/spaces/<KEY>/database/<id> --headed
```

## Database migration

### Placement

| Notion | Confluence |
|---|---|
| Standalone (full-page) database | Database in the page tree |
| Inline database in a page body | Database created as a child of that page, embedded at the same position (ADF `native-embed:database`) |
| Linked database view (`link_to_page`) | Embed of the already migrated database |
| Linked database view placed in a page (a view of a database elsewhere) | A note saying a view was here, with links to the migrated database and to the view in Notion, then an embed of that database (a link for a full-page view); not a database of its own. If that database is not in the export (outside the roots, or not shared with the connection), a warning note with the view's Notion link (and the database's, when known) takes its place, and `plan` and `import` warn. The public API names no source for some views (Notion shows them as "View of <database>"); `n2c resolve-views` finds it through the Notion web app (ids first, then a unique database title) and records it in the export, where `export --update` keeps it |
| Row pages and their sub-pages | Child pages of the database, linked to the entry through the `Page` column; sub-pages stay ordinary children |

### Field types

| Notion | Confluence | Written by |
|---|---|---|
| title, text, email, phone, unique id, formula, rollup, files | Text | CSV import (repaired by paste on re-runs) |
| number / checkbox / url | Number / Checkbox / Link | CSV import (repaired by paste on re-runs) |
| select, status / multi-select | Tag (multi-select allows several values) | Paste (creates missing options) |
| date, created time, last edited time | Date | CSV import (repaired by paste on re-runs) |
| people, created by, last edited by | User (notifications off) | paste |
| relation | Entry link | paste, after every database has its entries |

Extra columns are added: `Notion ID`, `Created`, `Last edited`, `Page` (the row's body page) and `Created by`. Databases with several data sources also get `Data source`. Text cells are indexed by site search, so searching for a Notion id or a word in a text column finds the database (checked 2026-12-08).

### Steps

1. Create the database with the public API; set permissions and the `n2c.source` property (Notion id).
2. Create the fields in the UI. Fields are created in plan order. The import CSV is built in the grid's column order, with blank cells under the columns filled by paste, so it lands right however the import maps columns, also after fields were appended on a later run. The 3 default fields and 5 empty rows of a new database are removed.
3. Import the basic columns with CSV import, mode "add data to existing fields", which also creates the entries (200 rows per import).
4. Read the entries through the public API and map Notion rows to entries through the `Notion ID` column.
5. Fill user, page-link and tag columns by pasting an HTML table, 50 rows per paste. On a re-run that imports no new rows, CSV columns whose values differ from the export (for example edited by hand) are repaired the same way, as plain text; the `Notion ID` column is never overwritten. (CSV import drops tag values that have no option yet; a pasted tag creates its option.) The paste event is dispatched to the selected cell, so no system clipboard or window focus is needed. Rows are addressed by their entry id, so the grid's sort order does not matter.
6. After all databases are done, paste relation columns the same way (first making sure each entry link field points at its target database). A database whose relation columns already match the export through the API is not opened for this.
7. Read every cell back through the public API, compare it with the expected value, and write differences to `out/database-report.json`. A database changed in the UI during this run is read again until it matches or 5 minutes pass, since the API shows UI changes late; one left as it was is read once.

Databases are processed in parallel (`--concurrency`); each runs in its own browser tab. On a re-run, each database set up by an earlier run is first compared with the export through the API: when every field, row and value matches, it is not opened in the browser at all, and that comparison is its result in `out/database-report.json`.

### Splitting a large database (`databaseSplits`)

A Confluence database that holds more than about 1 MB can no longer be read through the public API: `/fields` and `/entries` answer 413 `DATABASE_TOO_LARGE`. n2c needs those reads, so such a database fails on every run, and the failure says so. Size grows with the filled cells: in one measured case each filled cell took about 225 bytes plus its text, so 13 filled columns come to about 3 KB per row, and such a database reaches 1 MB at about 300 rows. `plan` estimates each database's size from its filled cells and their text, and warns about any estimated at 0.7 MB or more; `import` does the same for databases it has yet to create. The estimate is calibrated on one database, so treat it as a rough guide. Split such a database into several Confluence databases before importing it:

```json
"databaseSplits": [
  {
    "notionId": "<Notion database id>",
    "parts": [
      { "key": "open", "titleSuffix": " (open)", "where": { "statusGroups": ["To-do", "In progress"] } },
      { "key": "done-2025", "titleSuffix": " (done 2025)", "where": { "statusGroups": ["Complete"], "createdBefore": "2026-01-01" } },
      { "key": "done-2026", "titleSuffix": " (done 2026)", "where": { "statusGroups": ["Complete"], "createdFrom": "2026-01-01" } }
    ]
  }
]
```

- Each part becomes a database of its own, under the Notion database's parent, titled with the Notion title plus `titleSuffix`, with the same fields and the rows its `where` matches. `statusGroups` are the status property's groups as Notion names them (give `statusProperty` when there are several status properties); `createdFrom` (inclusive) and `createdBefore` (exclusive) compare the row's creation time; a bare date means midnight UTC, so give an offset for local midnight (`"2026-01-01T00:00:00+09:00"`). Every row must match exactly one part, or every command that reads the export stops and names the rows.
- `key` identifies a part across runs (its state, labels and titles hang on it): keep it when changing `titleSuffix`.
- Links and mentions of the Notion database go to the first part. Rules (`spaces`, `restrictions`) that name the Notion database apply to every part.
- A relation to a split database cannot point at one database: it becomes a text column with Notion ids, and `plan` and `import` warn.
- Splitting after an import: row pages already migrated sit under the database made before the split. `import` creates the parts and moves those pages under their part (pages are moved, not recreated, so links, comments and history stay). That database is then no longer used; `import` names it until it is in the trash or gone (a 404 twice), then drops it from the state file; if row pages had not all moved by then, it warns and keeps it. Pages that link to, mention or embed the Notion database (or a linked view of it) are written again once, so they point at the first part. The first move runs alone and is checked; if it fails, no other row is moved. Delete the old database in Confluence only after `import` reports every row page moved and no `move` failures, and even then untick "move all items to the trash" in the delete dialog, so a page left under it moves up instead.

### Browser backends

| `browser.backend` | Behavior |
|---|---|
| `auto` (default) | Try Lightpanda first if it is configured; fall back to Chrome if the self-check fails. |
| `chromium` | Installed Chrome; one browser, one context per database. |
| `lightpanda` | Lightpanda only (`browser.lightpanda.endpoint` or `binaryPath`). One page per connection, so one connection/process per worker. |

Lightpanda skips rendering, so it is lighter and faster, but it is not yet proven for this use:

- The Confluence database UI runs **inside an iframe**, and Lightpanda reportedly does not load iframes by default.
- It does no layout, so coordinate clicks are impossible (this tool does not use them).
- Support for the paste events used to fill cells is unknown.

That is why `auto` runs a self-check first (iframe, grid, paste events) and falls back to Chrome when it fails.

## Configuration

See `n2c.config.example.json`. Relative paths in the config file (`outDir`, `statePath`, `userMapPath`, `browser.executablePath`, `browser.lightpanda.binaryPath`) are relative to the file itself (a bare `lightpanda.binaryPath` such as `lightpanda` is still looked up on `PATH`). Paths given on the command line (`--from-dump`, `--dump`) stay relative to the working directory. Before, they were relative to the working directory: a config kept elsewhere and run with `-c` now reads and writes next to itself, and n2c logs where. If the state or export is still where it was and not yet next to the config, n2c stops and says so instead of starting afresh. The Confluence login is not part of this: it is stored per site (OS keyring, or `.n2c/` with `--insecure-file-store`) and shared by every space. So each space can have a directory of its own, holding its config, export, state and user map, and be run with `-c` (`spaces/` is git-ignored):

```
spaces/
  sales/
    n2c.config.json      # "outDir": "out", "statePath": "n2c.state.json", "userMapPath": "../user-map.csv"
    n2c.state.json
    out/
  user-map.csv           # shared by every space
```

```sh
npm run n2c -- -c spaces/sales/n2c.config.json export
```

Main keys:

| Key | Meaning |
|---|---|
| `notion.requestsPerSecond`, `notion.concurrency` | Export pace and parallelism: at most 3 requests per second by default (Notion's average limit), 6 objects at a time to overlap latency and downloads. |
| `confluence.requestsPerSecond`, `confluence.concurrency` | Import pace and parallelism: at most 10 requests per second and 8 pages at a time by default. |
| `confluence.maxAttachmentMB` | Largest file uploaded as an attachment (100, Confluence Cloud's default limit; set it to the site's limit if an admin changed it). A larger video is compressed to fit with `ffmpeg` (H.264/AAC MP4, at most 1280 pixels wide; `ffmpeg` and `ffprobe` must be on PATH) and uploaded as `<name>-compressed.mp4`; the result is kept in `out/compressed/`. Any other larger file, or a video that cannot be compressed enough, is not uploaded: its block shows the file name (or, for a file replaced in Notion, the version uploaded earlier) and the import report lists it as `unresolved-file`. |
| `notion.maxRowsPerDatabase` | For trial runs: export at most this many rows per data source. Relations pointing at rows left out are dropped and listed as warnings. With `export --update` it keeps the rows exported before and adds the rows created since, so new rows do not push exported ones out (a database the previous export did not have takes the cap as usual). |
| `notion.blockComments` | Also read comments on blocks (inline comments), default `true`. Listing a page's comments does not include them, so each block costs one more request; `false` makes exports faster. |
| `convert.codeBlockStyle` | `adf`: native ADF `codeBlock` (default). `macro`: legacy `code` macro (experimental; becomes `codeBlock` inside lists). |
| `convert.sourceInfoPanel` | Show the original author, dates and a link to the Notion original at the top of each page. |
| `authorMode` | `service-account` (default). `impersonate` is not implemented. |
| `browser.*` | Browser automation: `backend`, `headless`, `chromeChannel`, `executablePath`, `lightpanda`, `concurrency`, `csvChunkRows`, `pasteChunkRows`. |
| `sharing.*` | `n2c sharing-report`: `notionOrigin` (the page opened for the login, default `https://app.notion.com`; requests then go to whichever Notion host the window is on) and `principalMap` (Notion group/teamspace id or name, or `workspace` → Confluence group id). |
| `network.maxWaitMinutes` | When Notion or Confluence cannot be reached, requests pause and wait up to this long (default 30) for it to answer again before they fail. |
| `databaseSplits` | Notion databases migrated as several Confluence databases, because one would exceed what the API can read (see [Splitting a large database](#splitting-a-large-database-databasesplits)). |
| `linkStates` | State files of other spaces migrated with n2c (paths relative to the config), for links between them. A link or mention to a page that another space migrated resolves to that Confluence page (a database there, when its state has the web link), and a linked view of a database another space migrated embeds that database (run `resolve-views` first when the API names no source for the view). `plan` reads them too, so it does not warn about those links; `import` reads them once, when it starts, and never writes them. Add them once the other spaces are imported, then run `import` again: it rewrites only the bodies whose links now go somewhere new (see `export --update`). An entry may be a glob pattern, such as `../*/n2c.state.json` when each space has its own directory: it matches the spaces migrated so far (none is fine, and is logged) and skips this space's own file, so the same line can go in every space's config, and after each new space is imported, running `import` again in the others links to it. A plain path must exist. Same Confluence site only. |
| `restrictions` | View/edit restrictions applied to the given Notion pages and everything under them. The nearest rule wins. Groups are given by group id or name (for pages and databases alike); names are looked up when `import` starts, and a missing one stops it before anything is written. The migration account is always added, for viewing and editing, so later passes and re-runs keep access. Database titles are cut to 60 characters (Confluence's limit), page titles to 255. Removing a rule from the config does not remove the restriction already set in Confluence. |

## Throughput

- Every request goes through one pace per service that starts at `requestsPerSecond`, halves on each 429 and recovers gradually, so raising the limits is safe: a server that pushes back slows the whole run down instead of failing it. 429 answers are retried after the delay the server asks for. A page move that answers 409 Conflict (seen when many row pages move under split databases at once) is sent again up to 5 times after a growing pause.
- `export` works on `notion.concurrency` objects at a time. Notion's limit (about 3 requests per second) is what bounds it.
- `import` creates objects level by level (parents first) and writes bodies `confluence.concurrency` at a time; databases run in parallel browser tabs (`--concurrency`, `browser.concurrency`), where memory and CPU are the limit.

## Interrupted and failed runs

Every command can be stopped (Ctrl+C, a crash, a closed terminal) and run again. A lost network (Wi-Fi, VPN, sleep) does not fail objects one after another: when a request cannot connect, `export` and `import` pause every request, check the site every 15 seconds and go on when it answers, sending again the requests that never connected (they never reached the server). Requests that broke after they were sent (a reset, an HTTP/2 stream error) are left to the usual retries, except that `import` sends a Confluence read (GET) that broke with an HTTP/2 error again, up to 3 times, after a pause and once the site answers; other requests are not sent again on their own. A page body whose write broke this way (one broken connection fails every write in flight) is written again at the end of the body pass, one page at a time: that rereads the page version and skips attachments and comments recorded as done, so at worst it adds a page version or an attachment version. A page whose comments broke this way is not written again in the same run (a comment could be posted twice); the next run retries it. After `network.maxWaitMinutes` (30) without an answer, the waiting requests fail as below, and so do later ones that cannot connect (after one check each) until the site answers again. An object that fails (an API error, a timeout) does not stop the others: `export` lists it in `out/notion/export-failures.json` and `import` in `out/import-report.json`, both exit with code 1, and running the same command again (`export --resume` for an export) retries just those.

Before an object counts as failed, `export` retries what may pass on a second try, with back-off (or the server's `Retry-After`): gateway errors from the proxy in front of the Notion API (502, 504, Cloudflare 520–524), 500 and 503 on POST requests such as data source queries, attempts that take longer than 60 seconds, and dropped connections. The Notion SDK itself retries 429 and 529, and 500 and 503 on GET. Attachment downloads (Notion's signed file URLs) wait for a lost network with the API requests, and are retried the same way for 408, 429, 5xx and Cloudflare 52x answers, dropped connections and attempts that take longer than 5 minutes, for up to 10 minutes (the URLs expire after about an hour); other answers, such as 403 for an expired URL, fail the page at once. A page whose comments hit such an error fails as a whole, so it is fetched again instead of being kept without its comments; comments that fail for other reasons (a missing read-comments capability, a block deleted during the export) are skipped and logged.

| Command | After an interruption |
|---|---|
| `export` | Run `export --resume`: it skips what was written and walks on from it. A plain `export` says so and starts over. Files are written atomically, so none is left half-written. |
| `export --update` | Run `export --update` again. Pages fetched before the stop count as unchanged; the report and `notion/removed/` are only written at the end. |
| `import` | Run `import` again. Progress is saved after each step (state file, written atomically): created objects are found again, a stub page or an empty database left by a create that was cut off is taken over, bodies and database values are compared and written again only when needed. |
| `sharing-report`, `verify`, `release-restrictions` | Run again; they change nothing that a repeat would break. |
| `connect --apply` | Run again: pages that already have the connection are skipped (in admin mode, pages your login cannot read are sent again; it does no harm). |
| `connect --revert --apply` | Run again: removed connections are no longer recorded; the rest are tried again. |

Two gaps remain: a footer comment posted just before the stop, and not recorded yet, is posted again; and an `import` stopped inside the Confluence database UI may leave a placeholder entry, which the next run removes.

## Limitations

- **Authors and creation dates are not preserved.** Content written through the public API is created by the migration account at migration time. The originals are kept in the `n2c.source` property and the info panel.
- **`authorMode: impersonate` (Connect `ACT_AS_USER`) is not implemented.** Connect reaches end of support on 2027-01-31.
- **Resolved Notion comments cannot be migrated**; the API does not return them. Unresolved comments, on the page and on its blocks, become footer comments that name the original author (and the start of the block's text for a block comment); each is posted once (a resumed run does not repeat them, and comments added in Notion later are posted on a re-run).
- **Database fields and entries are written by automating the Confluence UI.** This is not an officially supported path, and changes to the UI can break it. All DOM hooks are in `src/browser/selectors.ts`; those not yet exercised against a live site are marked `TODO(verify)`.
- **Formulas and rollups are migrated as static values** from the time of the export. Confluence Databases has no formula equivalent.
- **Dates keep only the date.** Time of day and the end of a range are dropped (and reported).
- **A URL property with text that is not a link becomes a text column.** Notion keeps any text in a URL property; a Confluence link field holds only `http`, `https` or `mailto` links, and text in one link field of a row also made the CSV import drop the row's other links. So such a column, looked at over all rows (and all parts of a split database), keeps all its values as text, and the import report says so. A host and path without a scheme (`example.com/a`) is taken as an `https` link, and a value of only dashes (`-`) as empty. Changing an imported database's column this way rebuilds its rows on the next `import`.
- **Public API reads lag UI writes by 10 seconds or more.** Verification polls until the data appears.
- **A Confluence database must stay under about 1 MB.** Larger ones answer 413 `DATABASE_TOO_LARGE` to the field and entry reads n2c relies on; split them with `databaseSplits`.
- **Moving pages under a database through the API** worked on a live site (2026-12-24). If `import` still reports `move` failures for rows of a split database after a re-run, move those pages by hand.
- **Reading database fields and entries needs Confluence Premium.** On a Standard site `/wiki/api/v2/databases/{id}/fields` and `/entries` answer 404 `DATABASE_NOT_FOUND` for every database and n2c needs them to find earlier work and to verify; such a failure says so. Observed once and not yet understood: after switching to Premium, a database became readable some minutes after someone opened it in a normal browser, while opening it through n2c's browser was not enough. So before a new database's fields are defined, `import` keeps it open and retries a 404 for up to 3 minutes (the log says so). If databases keep failing with this 404 on a Premium site, open each once in a browser and run `import` again a few minutes later.
- Values whose field type was changed later in the UI read back as empty through the public API (observed on a live site), so fields are created with the right type before values are imported.
- **Linked database views do not keep their own filters, sorts or layout.** They show the source database as it is migrated. The export tells views apart by the parent of their data source; links and mentions of a view lead to the source database. An export made before this (data sources without their owner) must be refreshed with `export --update` (`--resume` keeps the old files) before `import`, which otherwise refuses to run (`plan` and `verify` warn).
- Notion AI meeting notes become a bold title and toggles for their summary, notes and transcript; the recording itself is not migrated.
- Blocks the Notion API reports as unsupported (buttons, forms and the like) become a warning note naming their type, with a link to the block in Notion; `plan` counts them as `unsupported-block` by type. Copy indicators that duplicating a page leaves behind are left out without a warning, since Notion shows nothing for them.
- Equation blocks become LaTeX code blocks.
- Bookmarks, embeds and link previews become link cards, with their caption below. A card needs an http(s) URL (Confluence refuses the whole page otherwise), so one left empty in Notion keeps only its caption, and any other URL (on these blocks, external files and link mentions) is shown as text.
- Layouts with 4 or more columns are stacked vertically.
- **Some nesting has no ADF equivalent.** Text, files and links under a to-do are added to the to-do item; other blocks under a to-do split the to-do list around them (order kept, indentation lost). Files and link cards inside list items are shown inline. Toggles inside lists, callouts, quotes or other nested toggles, and nested toggles holding tables or toggles, are shown unfolded (a bold title, then their content). Headings, callouts and quotes inside list items become paragraphs. A list item cannot hold a table either: where the list could, it ends before a table nested directly under an item, the table and the item's later blocks follow it (indentation lost), and the next items start a new list, numbering carried on; a table deeper in a nested list becomes text. A Confluence panel cannot hold a table, so a callout with a table directly inside (or, at the top of a page, a column layout holding one) is split around it: the table or layout follows the panel as it is, and the rest continues in a panel of the same look (inside a list, where a table cannot go, the table becomes text). `plan` lists each case as `degraded-nesting`.
- Notion's edit history is not migrated.

## Development

```sh
npm run typecheck
npm test
```

See [AGENTS.md](AGENTS.md) for the code layout, the invariants and the Confluence UI behaviour the database migration relies on.
