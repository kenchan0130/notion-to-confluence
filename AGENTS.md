# Notes for agents and contributors

`n2c` migrates Notion pages and databases to Confluence Cloud. README.md is the user
documentation (commands, configuration, limitations); read it first. This file covers what
you need to change the code safely.

## Commands

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest run; no network, no credentials
npm run n2c -- <command>   # run the CLI from source (tsx)
```

Commands that talk to Notion or Confluence need tokens (`NOTION_TOKEN`, `CONFLUENCE_EMAIL`,
`CONFLUENCE_API_TOKEN`, or prompts) and a local `n2c.config.json`. Leave those runs to the
person who owns the credentials, and never print, log or commit tokens, the browser session,
`n2c.config.json`, `n2c.state.json`, `user-map.csv` or anything under `out/`.

## Layout

| Path | What |
|---|---|
| `src/cli.ts` | Commands and wiring. |
| `src/config.ts` | Config schema (zod), settings from env or prompt, token checks. |
| `src/notion/` | Notion API client, `exporter.ts` (export, `--resume`, `--update`), `update.ts` (differential sync helpers), `model.ts` (export file format). |
| `src/export-store.ts` | Loads `out/notion/` and answers tree questions. |
| `src/convert/` | Notion blocks and rich text → ADF. |
| `src/importer.ts` | Import passes: create objects (stub bodies), write bodies and comments, restrictions, labels. |
| `src/state.ts` | `n2c.state.json`: Notion id → Confluence id and per-object progress. Written atomically. |
| `src/titles.ts` | Unique Confluence titles from Notion titles. |
| `src/rules.ts`, `src/spaces.ts` | Nearest-ancestor rules: target space and restrictions per Notion subtree. |
| `src/confluence/client.ts` | Confluence REST (confluence.js v1/v2 and ky), throttling and 429 handling. |
| `src/db/` | Database migration: field plan (`schema.ts`), cell values (`values.ts`), paste HTML (`paste.ts`), CSV, comparison with the API (`compare.ts`), the per-database flow (`migrator.ts`). |
| `src/browser/` | Playwright automation of the Confluence database UI. All DOM hooks live in `selectors.ts`. |
| `src/sharing/` | `sharing-report`: reads Notion sharing through the logged-in Notion web app. |
| `src/verify.ts`, `src/plan.ts` | `verify` and `plan` reports. |

## Invariants

- **Re-runs and interruptions.** Every command must be safe to stop at any point and run again.
  Save progress in the state file right after each side effect, find earlier work again
  instead of redoing it (stub marker and `notion-<id>` label for pages, adoption rules for
  databases, Notion ID column for entries), and write files atomically.
- **One failure does not stop the rest.** Per-object failures go to `failures` in
  `out/import-report.json` and set exit code 1.
- **Notion edit times have minute precision**, and some changes do not move them (blocks
  deleted through the API, new comments). Do not rely on `last_edited_time` alone.
- **Secrets never reach output.** Error messages from user search strip the email; token checks
  describe problems without the value.

## Confluence database UI facts

Writing fields and entries has no public API, so it is UI automation. These were observed on a
live site and are relied on; recheck them when the UI changes (`n2c browser-check`).

- The database grid runs in `iframe[src*="databases/standalone"]`. Edits are sent over the
  collaboration websocket; closing or navigating the page before they are sent loses them, so
  wait with `DatabaseUi.settle` first.
- Column names can repeat (a failed run, or two imports at once, leaves such fields): find
  columns by `data-field-id`, the field id of the public API, not by name.
- Cells are filled by dispatching a synthetic `paste` event (DataTransfer with `text/html`) to a
  selected cell. No system clipboard and no window focus, so databases run in parallel.
  Formats are in `src/db/paste.ts`. An empty cell in the pasted table clears the cell.
- Clicking a selected cell opens its editor; Escape closes it and keeps the cell selected.
  Typing while no input has focus triggers Confluence keyboard shortcuts.
- CSV import ("append to existing fields") drops select values that match no option, and if
  every entry is blank it replaces the fields instead of appending. A placeholder entry is
  added and removed around the import. The import CSV follows the grid's column order.
- Tags (select) are pasted, which creates missing options.
- The public REST API (`/databases/{id}/fields`, `/entries`) shows UI changes 10 seconds to a few
  minutes late; anything that reads it after a UI write polls.

## Unverified assumptions

Code that depends on behaviour not yet seen on a live system is marked `TODO(verify)`. The
main ones: some paste formats, the Notion internal records used by `sharing-report` (shapes
for user, group and public sharing; how inherited and own permissions combine), and whether
the migration account can restore its own access after `release-restrictions`.

## Conventions

- Code, comments, docs and commit messages in English.
- Tests use reserved placeholders (`example.com`, `00000000-…` ids). No real names, emails,
  site URLs or Notion/Confluence ids from any workspace.
- Prefer maintained libraries over hand-written utilities; follow established practice by
  default.
- Keep README.md in step with behaviour changes (commands, config keys, limitations).
