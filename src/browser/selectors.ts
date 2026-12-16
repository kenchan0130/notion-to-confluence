/**
 * Every DOM hook the UI automation relies on, in one place.
 *
 * Confluence Databases has no public write API for fields/entries, so we drive
 * its UI. The Japanese labels below are data: they must match the Confluence
 * UI text exactly (read off the Japanese UI on 2026-12-07). English
 * alternatives are guesses for an English UI. Items marked TODO(verify) have
 * NOT been exercised by this code against a live site yet — fix them here
 * after the first run (`n2c browser-check --headed` helps).
 */

/** The database app runs in a same-origin iframe. Verified. */
export const DB_IFRAME = 'iframe[src*="databases/standalone"]';

/**
 * Atlassian Intelligence (AI) popups, shown on Premium sites to a browser that has not seen them
 * yet. One covered the grid header and blocked every click of the first run on such a site
 * (2026-12-10: "<span>Atlassian Intelligence (AI)</span> from <div class=atlaskit-portal-container>
 * subtree intercepts pointer events"; the brand name stays in English in the Japanese UI).
 * A portal that mentions it is hidden unless it holds a control the automation itself uses
 * (inputs, menus, lists, the add-field menu, the CSV import preview), and shown again if it
 * later does. TODO(verify): the popup itself has not been seen, only Playwright's report.
 */
export const AI_OVERLAY = {
  portals: ".atlaskit-portal, .atlaskit-portal-container > *",
  text: "Atlassian Intelligence",
  keep: 'input, textarea, select, [role="menu"], [role="menuitem"], [role="listbox"], [role="option"], [data-testid^="add-field-menu-"], [data-testid="import-preview-body"]',
} as const;

/** Accessible-name / text matchers (Japanese UI | English UI). */
export const L = {
  // ----- "+" add-field menu (labels verified in the ja UI) -----
  addFieldButton: /^(フィールドを追加|Add field)$/, // "Add field" "+" button in the header row. Verified 2026-12-07.
  fieldSearch: /フィールドを検索|Search fields/, // "Search fields" box at the top of the menu
  basicText: /^(テキスト|Text)$/, // "Text" field type
  basicTag: /^(タグ|Tag)$/, // "Tag" field type (select / multi-select)
  basicDate: /^(日付|Date)$/, // "Date" field type
  basicNumber: /^(数字|Number)$/, // "Number" field type
  basicLink: /^(リンク|Link)$/, // "Link" field type (hyperlink)
  basicUser: /^(ユーザー|User)$/, // "User" field type
  basicCheckbox: /^(チェックボックス|Checkbox)$/, // "Checkbox" field type
  advancedConfluence: /^Confluence$/, // "Confluence" submenu under advanced fields
  confluenceLink: /^(Confluence リンク|Confluence link)$/, // "Confluence link" field type (pageLink)
  entryLink: /^(エントリ リンク|Entry link)$/, // "Entry link" field type (relation)

  // ----- field editor panel (labels verified in the ja UI) -----
  fieldNameInput: /^(フィールド名|Field name)$/, // "Field name" textbox (data-testid field-menu-name-input). Verified 2026-12-07.
  sendNotifications: /通知を送信|Send notification/, // "Send notifications" toggle on user fields
  allowMultiple: /複数の(ユーザー|値|リンク)を許可|Allow multiple/, // "Allow multiple users / values / links" toggle
  linkModeExisting: /^(既存|Existing)$/, // "Existing" link mode on Confluence link fields
  sourceDatabaseSearch: /データベースを検索|Search database/, // "Search databases" picker on entry link fields

  // ----- column header context menu (labels verified in the ja UI) -----
  editField: /フィールドを編集|Edit field/, // "Edit field"
  // Menu item names end with the shortcut ("フィールドを削除 ⌃⌫"), so no end anchor.
  deleteField: /^(フィールドを削除|Delete field)/, // "Delete field". Verified 2026-12-07.
  confirmDelete: /^(削除|Delete)$/, // "Delete" button of the confirmation modal (field deletion). Verified 2026-12-07.

  // ----- rows -----
  // Row context menu item "1 個のエントリを削除" (no confirmation follows). Verified 2026-12-07.
  deleteEntry: /^(\d+\s*個のエントリを削除|Delete \d+ entr)/,
  // "Delete" in the bulk action bar after selecting rows. Its accessible name repeats the icon label: "削除 削除". Verified 2026-12-07.
  deleteSelected: /^(削除|Delete)(\s+(削除|Delete))?$/,

  // ----- CSV import flow (labels verified in the ja UI) -----
  // "More actions" (…) of the page header. The sidebar has buttons with the same name, so look it up inside <main>. Verified 2026-12-07.
  moreActions: /^(その他のアクション|More actions)$/,
  templatesAndImport: /テンプレートとインポート|Templates and import/, // "Templates and import" menu item
  importTab: /^(インポート|Import)$/, // "Import" tab in the side panel
  csvRow: /^CSV(\s|$)/, // "CSV インポート" button in the import tab (next to Jira and Confluence). Verified 2026-12-07.
  // Import mode button; only offered when the database has at least one entry. Verified 2026-12-07.
  appendToExisting: /^(データを既存のフィールドに追加|Add data to existing fields)/,
  browseFile: /^(ファイルを参照|Browse)/, // "Browse files" button inside the CSV drop zone. Verified 2026-12-07.
  continue: /^(続行|Continue)$/, // "Continue" button. Verified 2026-12-07.
} as const;

/**
 * Grid structure: a <table role="grid"> without row/cell roles. Verified 2026-12-07.
 * Body rows carry the database entry id; the header row lives in <thead>.
 */
export const GRID = {
  grid: 'table[role="grid"]',
  row: "tr[data-databases-table-row]",
  cell: 'td[data-testid="database-cell"]',
  columnHeader: '[data-testid="table-layout-header-cell"]',
  /** Field id on a column header and on every cell, as in the public API. Headers seen 2026-12-16. */
  fieldIdAttr: "data-field-id",
  /** Entry id of a body row. */
  entryIdAttr: "data-entry-id",
  /** Position of a rendered row in the grid (0-based). */
  rowIndexAttr: "data-row-index",
  /** Header checkbox that selects every row: it has no accessible name, so click its label. Verified 2026-12-07. */
  selectAllRowsLabel: "#selections-header-checkbox-label",
  /** "Add entry" button below the grid. */
  addEntry: '[data-testid="table-layout-add-entry"]',
} as const;

/**
 * CSV import dialog ("エントリをインポートする", verified 2026-12-07).
 * - The file is taken as soon as it is chosen. If no entry holds a value (a new database, or only
 *   blank rows), it is imported at once and REPLACES every field with the CSV columns. With at
 *   least one non-blank entry, a mode choice follows (all verified 2026-12-07).
 * - The preview lists the CSV header line as the first body row; it must be unchecked.
 */
export const CSV_IMPORT = {
  previewRowCheckbox: '[data-testid="import-preview-body"] input[type="checkbox"]',
} as const;

/**
 * Add-field menu items are plain buttons with stable test ids (verified 2026-12-07).
 * Field types under "Confluence" (page, databaseEntry) appear after clicking that item.
 */
export const ADD_FIELD_ITEM = (type: string) => `[data-testid="add-field-menu-${type}"]`;

/** Field editor controls (verified 2026-12-07). Toggles are checkboxes with stable ids. */
export const FIELD_EDITOR = {
  sendNotifications: "#send-notifications-toggle",
  allowMultiple: "#allow-multiple-values-toggle",
  entryLinkSourcePicker: "#entry-link-source-database-picker-input",
  /** The chosen source database of an entry link field (react-select value; verified 2026-12-08). */
  entryLinkSourceValue: ".database-picker__single-value",
} as const;
