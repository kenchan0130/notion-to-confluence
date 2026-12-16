import type { Frame, FrameLocator, Locator, Page } from "playwright-core";
import type { FieldPlan } from "../db/schema.js";
import { AI_OVERLAY, CSV_IMPORT, DB_IFRAME, GRID, L, ADD_FIELD_ITEM, FIELD_EDITOR } from "./selectors.js";
import { matchSourceOption, sameTitle, sourceQueries, type SourceMatch } from "./entry-link-source.js";

/** A new database starts with a text, a tag and a user field. */
const DEFAULT_FIELDS = 3;

export interface GridField {
  id: string;
  name: string;
}

/**
 * The field to reuse as `first`: one of its type, by preference already with its name. The API
 * lists new fields late: when it lists none of them and there are no more than a new database
 * starts with, the leading one is taken to be its default text field. Any other unlisted field
 * can be of any type (a run that failed a moment ago made it).
 */
export function fieldToKeep(fields: GridField[], first: Pick<FieldPlan, "name" | "kind">, typeOf: ReadonlyMap<string, string>): GridField | undefined {
  const typed = fields.filter((f) => typeOf.get(f.id) === first.kind);
  const isNew = first.kind === "text" && fields.length <= DEFAULT_FIELDS && !fields.some((f) => typeOf.has(f.id));
  return typed.find((f) => f.name === first.name) ?? typed[0] ?? (isNew ? fields[0] : undefined);
}

/**
 * Drives the Confluence Databases UI for the parts that have no API:
 * creating fields, CSV import, and paste. No coordinate clicks: everything
 * goes through locators defined in selectors.ts.
 *
 * TODO(verify): this module has not been run against a live site yet. The
 * flows mirror what was done by hand on 2026-12-07; locators may need fixes.
 */
export class DatabaseUi {
  private constructor(
    readonly page: Page,
    readonly frame: FrameLocator,
    private readonly frameHandle: Frame,
  ) {}

  static async open(page: Page, databaseUrl: string, timeoutMs = 60_000): Promise<DatabaseUi> {
    // Leaving the page drops edits that are not sent yet: let the previous grid finish first.
    await DatabaseUi.settle(page);
    syncTracker(page);
    await page.goto(databaseUrl, { timeout: timeoutMs });
    const el = await page.waitForSelector(DB_IFRAME, { state: "attached", timeout: timeoutMs });
    const handle = await el.contentFrame();
    if (!handle) throw new Error("database iframe did not load");
    const ui = new DatabaseUi(page, page.frameLocator(DB_IFRAME), handle);
    await ui.frame.locator(GRID.grid).first().waitFor({ timeout: timeoutMs });
    await hideAiOverlays(page);
    return ui;
  }

  /**
   * Wait until the grid has sent its edits. Edits go over the collab WebSocket (no REST call),
   * and closing or navigating the page before they are sent loses them: the grid shows the
   * value, but a reload does not (seen 2026-12-08 with pasted page links and users). Settled
   * means no frame sent for `quietMs` and a frame received since the last one sent (the
   * server's answer). Gives up after `timeoutMs`; the verify phase reports what is missing.
   */
  static async settle(page: Page, quietMs = 1500, timeoutMs = 30_000) {
    const t = trackers.get(page);
    if (!t || page.isClosed()) return;
    const end = Date.now() + timeoutMs;
    // Edits can be debounced before they are sent, so always wait one quiet period.
    await page.waitForTimeout(quietMs);
    while (Date.now() < end) {
      const now = Date.now();
      if (now - t.lastSent >= quietMs && t.lastReceived >= t.lastSent) return;
      await page.waitForTimeout(250);
    }
  }

  settle() {
    return DatabaseUi.settle(this.page);
  }

  // ---------- fields ----------

  headers(): Locator {
    return this.frame.locator(GRID.columnHeader);
  }

  async headerNames(): Promise<string[]> {
    return (await this.headers().allInnerTexts()).map((t) => t.trim()).filter(Boolean);
  }

  private header(name: string): Locator {
    return this.headers().filter({ hasText: new RegExp(`^\\s*${escapeRe(name)}\\s*$`) }).first();
  }

  /**
   * Field id and name of every column, once the header shows (a database has at least one).
   * Names may repeat (two runs at once can do that) or be empty (a run stopped before naming).
   */
  async headerFields(): Promise<GridField[]> {
    await this.frame.locator(`${GRID.columnHeader}[${GRID.fieldIdAttr}]`).first().waitFor();
    const all = await this.headers().evaluateAll(
      (ths, attr) => ths.map((th) => ({ id: th.getAttribute(attr) ?? "", name: (th as unknown as { innerText: string }).innerText.trim() })),
      GRID.fieldIdAttr,
    );
    return all.filter((f) => f.id);
  }

  private headerById(id: string): Locator {
    return this.frame.locator(`${GRID.columnHeader}[${GRID.fieldIdAttr}="${cssEscape(id)}"]`);
  }

  /** By id: with a repeated name, waiting for "the" header of that name to go never ends. */
  async deleteField(id: string) {
    const header = this.headerById(id);
    await header.click({ button: "right" });
    await this.frame.getByRole("menuitem", { name: L.deleteField }).click();
    // Field deletion asks for confirmation in a modal (verified 2026-12-07).
    await this.frame.getByRole("button", { name: L.confirmDelete }).click();
    await header.waitFor({ state: "detached" });
  }

  async renameField(id: string, newName: string) {
    await this.headerById(id).click({ button: "right" });
    await this.frame.getByRole("menuitem", { name: L.editField }).click();
    await this.fillFieldName(newName);
    await this.closeFieldEditor();
  }

  private async fillFieldName(name: string) {
    const input = this.frame.getByRole("textbox", { name: L.fieldNameInput });
    await input.fill(name);
  }

  private async closeFieldEditor() {
    // Toggles save at once, but the name is only committed by Enter in the name input,
    // which also closes the editor. Escape discards the typed name (verified 2026-12-07).
    const nameInput = this.frame.getByRole("textbox", { name: L.fieldNameInput });
    await nameInput.press("Enter");
    await nameInput.waitFor({ state: "hidden", timeout: 5000 });
  }

  /**
   * Toggles are checkboxes with stable ids; some field types lack some of them. The field
   * editor can sit partly outside the viewport (wide grids), where a pointer click fails, so
   * the click is dispatched to the element; React handles it like a real one (verified 2026-12-07).
   */
  private async setToggle(selector: string, on: boolean) {
    const t = this.frame.locator(selector);
    if (!(await t.count())) return;
    if ((await t.isChecked()) === on) return;
    await t.dispatchEvent("click");
    await expectChecked(t, on);
  }

  /** Add one field via the "+" header menu. */
  async addField(f: FieldPlan, opts: { relationTargetTitle?: string } = {}) {
    await this.frame.getByRole("button", { name: L.addFieldButton }).last().click();
    const item = (type: string) => this.frame.locator(ADD_FIELD_ITEM(type)).click();
    const menuType: Record<FieldPlan["kind"], string[]> = {
      text: ["text"],
      number: ["number"],
      checkbox: ["checkbox"],
      hyperlink: ["hyperlink"],
      select: ["select"],
      date: ["date"],
      user: ["user"],
      pageLink: ["confluence", "page"],
      entryLink: ["confluence", "databaseEntry"],
    };
    for (const t of menuType[f.kind]) await item(t);
    await this.fillFieldName(f.name);
    if (f.kind === "user") {
      // Never notify people during a migration.
      await this.setToggle(FIELD_EDITOR.sendNotifications, false);
      await this.setToggle(FIELD_EDITOR.allowMultiple, true);
    }
    if (f.kind === "select") await this.setToggle(FIELD_EDITOR.allowMultiple, !!f.multiple);
    if (f.kind === "pageLink") {
      const existing = this.frame.getByRole("radio", { name: L.linkModeExisting });
      await existing.dispatchEvent("click"); // may be outside the viewport, see setToggle
      await waitForAttr(existing, "aria-checked", "true");
      await this.setToggle(FIELD_EDITOR.allowMultiple, true);
    }
    if (f.kind === "entryLink") {
      if (!opts.relationTargetTitle) throw new Error(`entryLink "${f.name}" needs the target database title`);
      await this.pickEntryLinkSource(f.name, opts.relationTargetTitle);
      await this.setToggle(FIELD_EDITOR.allowMultiple, true);
    }
    await this.closeFieldEditor();
  }

  /**
   * Make sure an entry link field shows entries of the database titled `title`. Fields made
   * by an interrupted run can lack it, and then a paste into them does nothing (seen
   * 2026-12-08). Returns true when the source had to be set.
   */
  async ensureEntryLinkSource(fieldName: string, title: string): Promise<boolean> {
    await this.header(fieldName).click({ button: "right" });
    await this.frame.getByRole("menuitem", { name: L.editField }).click();
    const current = this.frame.locator(FIELD_EDITOR.entryLinkSourceValue);
    await this.frame.getByRole("textbox", { name: L.fieldNameInput }).waitFor();
    // The chosen source renders a moment after the editor; an unset one never does.
    await current.first().waitFor({ timeout: 3000 }).catch(() => undefined);
    const shown = (await current.count()) ? (await current.first().innerText()).trim() : "";
    const ok = sameTitle(shown, title);
    if (!ok) {
      await this.pickEntryLinkSource(fieldName, title);
      await this.setToggle(FIELD_EDITOR.allowMultiple, true);
    }
    await this.closeFieldEditor();
    return !ok;
  }

  private async pickEntryLinkSource(fieldName: string, title: string) {
    // The editor may sit outside the viewport (see setToggle): type without a pointer click and
    // pick the option with a dispatched click. Search may lag behind newly created databases
    // and may not answer the full title; shorter queries and the "recent" list follow (see
    // sourceQueries). Never guess: an option must match the title (see matchSourceOption).
    const search = this.frame.locator(FIELD_EDITOR.entryLinkSourcePicker);
    const options = this.frame.getByRole("option");
    for (const query of sourceQueries(title)) {
      await search.focus();
      await search.fill(query);
      const found = await waitForSourceOption(options, title, 5000);
      if (!found) continue;
      if ("ambiguous" in found)
        throw new Error(`entry link "${fieldName}": ${found.ambiguous} databases match "${title}" in the picker; cannot choose safely`);
      // The list may have changed since it was read: click only if that option still matches.
      const option = options.nth(found.index);
      if (!matchSourceOption([await option.innerText()], title)) continue;
      await option.dispatchEvent("click");
      // An earlier source may still show for a moment; wait for the new one.
      const value = this.frame.locator(FIELD_EDITOR.entryLinkSourceValue).first();
      const end = Date.now() + 5000;
      let shown = "";
      while (!sameTitle((shown = await value.innerText({ timeout: 1000 }).catch(() => "")), title)) {
        if (Date.now() >= end) throw new Error(`entry link "${fieldName}": the picker chose "${shown.trim()}", not "${title}"`);
        await new Promise((r) => setTimeout(r, 200));
      }
      return;
    }
    throw new Error(`entry link "${fieldName}": the picker lists no database titled "${title}"`);
  }

  /**
   * Leave only one field, named and typed as `first`: the rest of a new database's default
   * fields, or of what a failed run left (repeated names, a first field that is missing), goes.
   * `typeOf`: field types by id as the API knows them (see fieldToKeep). CSV columns then line
   * up with the fields from index 0. The 5 empty rows of a new database stay: CSV import only
   * offers "add to existing fields" while the database has entries (see CSV_IMPORT); they are
   * removed after.
   */
  async resetDefaults(first: FieldPlan, typeOf: ReadonlyMap<string, string> = new Map()) {
    const fields = await this.headerFields();
    const fitting = fieldToKeep(fields, first, typeOf);
    // A database keeps at least one field, so one of the wrong type goes only after `first` exists.
    const kept = fitting ?? fields[0];
    if (!kept) throw new Error("the database grid shows no fields");
    await this.deleteFieldsExcept(kept.id);
    if (fitting) {
      if (fitting.name !== first.name) await this.renameField(fitting.id, first.name);
      return this.deleteFieldsExcept(fitting.id);
    }
    // Confluence refuses a name that is in use.
    if (kept.name === first.name) await this.renameField(kept.id, `${first.name} (old)`);
    await this.addField(first);
    const added = (await this.headerFields()).find((f) => f.id !== kept.id && f.name === first.name);
    if (!added) throw new Error(`the new field "${first.name}" did not show in the grid`);
    await this.deleteFieldsExcept(added.id);
  }

  /** Reads the header again after each pass: fields can still arrive from the server. */
  private async deleteFieldsExcept(id: string) {
    for (let pass = 0; pass < 5; pass++) {
      const others = (await this.headerFields()).filter((f) => f.id !== id);
      if (!others.length) return;
      for (const f of others) await this.deleteField(f.id);
    }
    throw new Error("fields keep appearing while the database is reset; is another import running on it?");
  }

  /**
   * Add an entry whose first cell holds `text`, and return its entry id. The text is pasted
   * (see pasteAt), which does not depend on keyboard focus.
   */
  async addEntryWithText(text: string): Promise<string> {
    const ids = async () => (await this.visibleEntries()).map((e) => e.entryId);
    const before = new Set(await ids());
    await this.frame.locator(GRID.addEntry).first().click();
    let id: string | undefined;
    const end = Date.now() + 10_000;
    while (!(id = (await ids()).find((x) => !before.has(x)))) {
      if (Date.now() > end) throw new Error("the added entry did not show in the grid");
      await this.page.waitForTimeout(200);
    }
    const cell = this.frame.locator(`${GRID.row}[${GRID.entryIdAttr}="${cssEscape(id)}"] ${GRID.cell}`).first();
    await this.pasteAt(cell, `<table><tr><td>${escapeHtml(text)}</td></tr></table>`);
    await cell.filter({ hasText: text }).waitFor({ timeout: 10_000 });
    return id;
  }

  /** Delete every entry: select all with the header checkbox, then the bulk "Delete". */
  async deleteAllEntries() {
    const rows = this.frame.locator(GRID.row);
    if (!(await rows.count())) return;
    await this.frame.locator(GRID.selectAllRowsLabel).click();
    await this.frame.getByRole("button", { name: L.deleteSelected }).click();
    await rows.first().waitFor({ state: "detached" });
  }

  /** Delete entries one by one through the row context menu (no confirmation). */
  async deleteEntries(entryIds: string[]) {
    for (const id of entryIds) {
      const row = this.frame.locator(`${GRID.row}[${GRID.entryIdAttr}="${cssEscape(id)}"]`);
      if (!(await row.count())) throw new Error(`entry ${id} is not rendered in the grid; cannot delete it`);
      await row.locator(GRID.cell).first().click({ button: "right" });
      await this.frame.getByRole("menuitem", { name: L.deleteEntry }).click();
      await row.waitFor({ state: "detached" });
    }
  }

  // ---------- CSV import ----------

  /**
   * Import with "add data to existing fields"; the CSV header line is excluded.
   * The database MUST have an entry that holds a value: otherwise Confluence replaces all fields
   * with the CSV columns (see CSV_IMPORT). The caller ensures this through the API.
   */
  async importCsvAppend(csv: string, fileName = "n2c.csv") {
    // "More actions" of the page header (outside the iframe); the sidebar has same-named buttons.
    await this.page.getByRole("main").getByRole("button", { name: L.moreActions }).first().click();
    await this.page.getByRole("menuitem", { name: L.templatesAndImport }).click();
    await this.frame.getByRole("tab", { name: L.importTab }).click();
    await this.frame.getByRole("button", { name: L.csvRow }).click();
    const dialog = this.frame.getByRole("dialog");
    // Choose the file through the dialog's "Browse" button and the browser's file chooser, as a
    // user would; setting the hidden input directly is not picked up (seen on a live run).
    const chooser = this.page.waitForEvent("filechooser", { timeout: 15_000 });
    await dialog.getByRole("button", { name: L.browseFile }).click();
    await (await chooser).setFiles({ name: fileName, mimeType: "text/csv", buffer: Buffer.from(csv, "utf8") });
    const append = dialog.getByRole("button", { name: L.appendToExisting });
    // The choice renders once the file is read; give it time (isVisible would not wait).
    if (!(await visibleWithin(append, 15_000)))
      throw new Error('Confluence did not offer "add data to existing fields"; it may have imported the CSV in place of the fields. Check the database before running again');
    await append.click();
    await dialog.getByRole("button", { name: L.continue }).click();
    // Preview: fields are mapped by name. The first body row is the CSV header line; uncheck it.
    const headerLine = this.frame.locator(CSV_IMPORT.previewRowCheckbox).first();
    await headerLine.waitFor({ state: "attached" });
    if (await headerLine.isChecked()) await headerLine.dispatchEvent("click");
    await expectChecked(headerLine, false);
    await dialog.getByRole("button", { name: L.continue }).click();
    // No reliable toast; the dialog closes when the import was accepted. The caller polls the API.
    await dialog.waitFor({ state: "hidden", timeout: 60_000 });
    await this.frame.getByRole("button", { name: /^(閉じる|Close)$/ }).first().click({ timeout: 3000 }).catch(() => undefined); // close the side panel
  }

  // ---------- paste ----------

  /** Column index (0-based among headers) of a field. */
  async columnIndex(name: string): Promise<number> {
    const names = await this.headerNames();
    const i = names.findIndex((n) => n === name);
    if (i < 0) throw new Error(`column not found: ${name}`);
    return i;
  }

  /**
   * Rendered body rows in grid order: their entry id and row index. Rows are read in one pass
   * and addressed by entry id afterwards, so a re-render cannot shift them.
   */
  async visibleEntries(): Promise<Array<{ entryId: string; index: number }>> {
    const rows = await this.frame
      .locator(GRID.row)
      .evaluateAll(
        (els, [idAttr, indexAttr]) => els.map((e) => ({ entryId: e.getAttribute(idAttr!) ?? "", index: Number(e.getAttribute(indexAttr!) ?? NaN) })),
        [GRID.entryIdAttr, GRID.rowIndexAttr],
      );
    return rows.filter((r) => r.entryId && Number.isFinite(r.index)).sort((a, b) => a.index - b.index);
  }

  /** The cell of a field in the row of an entry. */
  cell(entryId: string, fieldId: string): Locator {
    return this.frame.locator(`${GRID.row}[${GRID.entryIdAttr}="${cssEscape(entryId)}"] ${GRID.cell}[${GRID.fieldIdAttr}="${cssEscape(fieldId)}"]`);
  }

  /**
   * Select a cell with a single click. Text cells take focus; user and link cells stay
   * selected without focus (the paste still lands there). A click on a cell that is already
   * selected (e.g. the first cell of a new row) opens its editor instead; Escape closes it and
   * the cell stays selected, so a paste still lands there (verified 2026-12-08). Clicking
   * again would only reopen the editor. The click lands near the left edge: the title cell
   * shows an "expand entry" button on the right.
   */
  async selectCell(cell: Locator, timeout?: number) {
    try {
      await cell.click({ position: { x: 8, y: 8 }, ...(timeout ? { timeout } : {}) });
    } catch (e) {
      // Not there: the grid re-rendered and the row left the DOM (or never came back).
      // Not clickable in time: the grid re-rendered and the row left the DOM, or the cell is
      // there but not yet stable. Either way the caller reads the grid again and retries.
      if (e instanceof Error && e.name === "TimeoutError") throw new CellMissedError((await cell.count()) === 0);
      throw e;
    }
    if (!(await isEditing(cell))) return;
    await this.page.keyboard.press("Escape");
    if (await isEditing(cell)) throw new Error("could not leave the cell editor to select the cell");
  }

  /**
   * Paste an HTML table with its top-left cell at `cell`. No system clipboard: a paste event
   * carrying the HTML is dispatched to the selected cell, which the grid handles like a real
   * paste (verified 2026-12-07). So it needs no window focus and databases can run in parallel.
   */
  async pasteAt(cell: Locator, html: string, timeout?: number) {
    await this.selectCell(cell, timeout);
    await cell.evaluate((td, h) => {
      const doc = td.ownerDocument;
      const win = doc.defaultView!;
      const dt = new win.DataTransfer();
      dt.setData("text/html", h);
      dt.setData("text/plain", "");
      (doc.activeElement ?? td).dispatchEvent(new win.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, html);
  }

  /**
   * Moves the grid on. The grid renders only the rows around the view, and it updates which ones
   * after a delay: scrolling by a distance (even 80% of the view) outruns it, and rows are passed
   * without ever being rendered (seen 2026-12-11: rendering stuck at rows 50-85 while scrollTop
   * went to the end of a 205-row grid). So the last rendered row is scrolled to the top and the
   * rows after it are awaited (up to 3 s): every row is rendered on the way, in turn (205 of 205
   * in about 9 s). Inside a row taller than the view, the view then moves down step by step (1 s
   * each) until the rows after it render. Returns whether new rows came (false at the end, or
   * when none came after several tries).
   * With `by`, scrolls by that many pixels instead (e.g. -1e7 to go back to the top).
   */
  async scrollGrid(by?: number): Promise<boolean> {
    const rowSelector = `${GRID.row}[${GRID.entryIdAttr}][${GRID.rowIndexAttr}]`;
    const rows = this.frame.locator(rowSelector);
    const lastIndex = () => rows.evaluateAll((els, attr) => Math.max(-1, ...els.map((e) => Number(e.getAttribute(attr)))), GRID.rowIndexAttr);
    const box = (d: number) =>
      this.frame.locator(GRID.grid).first().evaluate((el, [d, rowSel, indexAttr]) => {
        // The table itself does not scroll; its nearest scrollable ancestor does.
        let p: HTMLElement | null = el as HTMLElement;
        while (p && !(p.scrollHeight > p.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(p).overflowY))) p = p.parentElement;
        const b = (p ?? document.scrollingElement ?? document.body) as HTMLElement;
        const before = b.scrollTop;
        if (d) b.scrollBy({ top: d, behavior: "instant" });
        let lastRow: Element | undefined;
        for (const r of el.querySelectorAll(rowSel)) {
          if (!lastRow || Number(r.getAttribute(indexAttr)) > Number(lastRow.getAttribute(indexAttr))) lastRow = r;
        }
        const viewTop = p ? p.getBoundingClientRect().top : 0;
        return {
          moved: b.scrollTop !== before,
          atEnd: b.scrollTop + b.clientHeight >= b.scrollHeight - 2,
          height: b.clientHeight,
          /** How far the last rendered row reaches below the top of the view. */
          lastRowLeft: lastRow ? lastRow.getBoundingClientRect().bottom - viewTop : 0,
        };
      }, [d, rowSelector, GRID.rowIndexAttr] as const);
    if (by !== undefined) {
      const { moved } = await box(by);
      await this.page.waitForTimeout(300);
      await rows.first().waitFor({ timeout: 2000 }).catch(() => undefined);
      return moved;
    }
    const last = await lastIndex();
    if (last < 0) return false;
    await this.frame
      .locator(`${GRID.row}[${GRID.rowIndexAttr}="${last}"]`)
      .first()
      .evaluate((row) => row.scrollIntoView({ block: "start", behavior: "instant" }))
      .catch(() => undefined);
    // Only the real bottom ends the grid; a slow render gets more time.
    let wait = 3000;
    for (let quiet = 0, steps = 0; quiet < 5 && steps < 100; steps++) {
      for (let waited = 0; waited < wait; waited += 100) {
        await this.page.waitForTimeout(100);
        if ((await lastIndex()) > last) return true;
      }
      const at = await box(0);
      if (at.atEnd) return false;
      // Not at the bottom, yet nothing new: scroll on so the grid renders again. Moving down
      // inside a tall row is progress; only the small nudges count towards giving up.
      const step = scrollStep(at.lastRowLeft, at.height);
      const { moved } = await box(step);
      if (moved && step > NUDGE_PX) wait = 1000;
      else {
        quiet++;
        wait = 3000;
      }
    }
    return false;
  }
}

const NUDGE_PX = 40;

/**
 * How far to scroll when no new rows render. A row taller than the view (a cell with 50 lines)
 * keeps the rows after it out of reach of small nudges, so the view moves down inside that row,
 * by half a view at most, and never past its end: rows after it are not skipped.
 */
export function scrollStep(lastRowLeft: number, viewHeight: number): number {
  return Math.max(NUDGE_PX, Math.floor(Math.min(viewHeight / 2, lastRowLeft - NUDGE_PX)));
}

/** True when keyboard focus is in an editor (in the frame of `cell`). */
function isEditing(cell: Locator): Promise<boolean> {
  return cell.evaluate((td) => {
    const a = td.ownerDocument.activeElement as HTMLElement | null;
    return !!a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  });
}

interface SyncTracker {
  lastSent: number;
  lastReceived: number;
}

const trackers = new WeakMap<Page, SyncTracker>();

/** Record WebSocket traffic of the page (the database iframe's sockets included). */
function syncTracker(page: Page): SyncTracker {
  let t = trackers.get(page);
  if (t) return t;
  const tracker: SyncTracker = { lastSent: 0, lastReceived: 0 };
  page.on("websocket", (ws) => {
    ws.on("framesent", () => (tracker.lastSent = Date.now()));
    ws.on("framereceived", () => (tracker.lastReceived = Date.now()));
  });
  trackers.set(page, tracker);
  return tracker;
}

/**
 * Whether `l` becomes visible within `timeoutMs`. `Locator.isVisible` answers at once (its
 * timeout option is ignored), which read a choice that renders a moment late as missing.
 * Only a timeout means "not visible"; anything else (a closed page, a locator matching two
 * elements) is thrown.
 */
export async function visibleWithin(l: Pick<Locator, "waitFor">, timeoutMs: number): Promise<boolean> {
  try {
    await l.waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") return false;
    throw e;
  }
}

/**
 * Polls the picker's options until one matches `title`, for up to `timeoutMs`. Several matches
 * may be a list still updating, so they are answered only at the end, as is undefined when none
 * matched: the search found nothing, or not yet.
 */
export async function waitForSourceOption(
  options: Pick<Locator, "allInnerTexts">,
  title: string,
  timeoutMs: number,
): Promise<SourceMatch> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const found = matchSourceOption(await options.allInnerTexts(), title);
    if ((found && "index" in found) || Date.now() >= end) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function expectChecked(l: Locator, on: boolean, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while ((await l.isChecked()) !== on) {
    if (Date.now() > end) throw new Error(`checkbox did not become ${on ? "checked" : "unchecked"}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForAttr(l: Locator, name: string, value: string, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while ((await l.getAttribute(name)) !== value) {
    if (Date.now() > end) throw new Error(`${name} did not become ${value}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function cssEscape(s: string) {
  return s.replace(/["\\]/g, "\\$&");
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Keeps Atlassian Intelligence popups (see AI_OVERLAY) hidden: they can appear after the grid,
 * and they intercept clicks on it. Installed in every document of the page, now and after any
 * reload or navigation (an init script runs in every frame), once per page.
 */
const aiOverlayPages = new WeakSet<Page>();
async function hideAiOverlays(page: Page) {
  if (!aiOverlayPages.has(page)) {
    aiOverlayPages.add(page);
    await page.addInitScript(AI_OVERLAY_SCRIPT);
  }
  // Documents that exist already did not run the init script.
  for (const frame of page.frames()) {
    await frame.evaluate(AI_OVERLAY_SCRIPT).catch((e: unknown) => {
      // A frame that navigated or went away meanwhile gets the init script instead.
      if (!/Execution context was destroyed|Frame was detached|Target (page, context or browser )?(has been )?closed/i.test(String(e))) throw e;
    });
  }
}

/**
 * Runs in the browser: hides matching portals on every DOM change, once per document. Plain
 * JavaScript in a string, not a function: tsx (esbuild keepNames) wraps named functions in
 * `__name(...)`, which does not exist in the page ("ReferenceError: __name is not defined").
 * Keep it a single expression starting with `(function`: frame.evaluate runs a string as an
 * expression, so nothing (no comment, no "use strict") may come before it.
 */
export const AI_OVERLAY_SCRIPT = `(function (cfg) {
  if (window.__n2cAiOverlays) return;
  window.__n2cAiOverlays = true;
  var mark = "data-n2c-hidden";
  function sweep() {
    var els = document.querySelectorAll(cfg.portals);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var ai = (el.textContent || "").indexOf(cfg.text) >= 0 && !el.querySelector(cfg.keep);
      if (ai && !el.hasAttribute(mark)) {
        el.setAttribute(mark, el.style.display);
        el.style.display = "none";
      } else if (!ai && el.hasAttribute(mark)) {
        // Reused for something the automation needs: show it again.
        el.style.display = el.getAttribute(mark) || "";
        el.removeAttribute(mark);
      }
    }
  }
  function start() {
    sweep();
    new MutationObserver(sweep).observe(document.body, { childList: true, subtree: true });
  }
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})(${JSON.stringify(AI_OVERLAY)});
`;

/** The cell to click could not be clicked in time: gone from the DOM (re-rendered away) or not yet stable. */
export class CellMissedError extends Error {
  constructor(readonly gone: boolean) {
    super(gone ? "the cell is no longer in the grid" : "the cell did not become clickable");
    this.name = "CellMissedError";
  }
}
