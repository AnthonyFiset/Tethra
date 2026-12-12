// The listeners of ../focus.ts on a page that loses focus the way WebKit does
// (./pageStandIn.ts). The decisions they ask for are checked in focus.test.ts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
  installFocusNet,
  registerEditor,
  setTerminalAccess,
  settleSessionFocus,
} from "../focus";
import { StandInPage, type StandInElement } from "./pageStandIn";

/** One session in the workspace: its terminal, its panel, and what the app draws around them. */
interface Workspace {
  /** The button of the title bar that opens a menu. */
  more: StandInElement;
  /** What holds the bars above the terminal, and the terminal's own area. */
  column: StandInElement;
  surface: StandInElement;
  terminal: StandInElement;
  editor: StandInElement;
  /** A program is running: the terminal is the place to type, not the editor. */
  running: boolean;
  /** Where the keyboard is. */
  focus(): string;
}

const page = new StandInPage();
page.install();
installFocusNet();

let ws: Workspace;
let cleanups: Array<() => void> = [];

beforeEach(() => {
  page.clear();
  const more = page.body.add("header").add("button", { "aria-label": "More actions" });
  const column = page.body.add("main");
  const pane = column.add("section").add("div");
  const surface = pane.add("div", { "data-terminal-surface": "" });
  const terminal = surface
    .add("div", { class: "xterm" })
    .add("textarea", { class: "xterm-helper-textarea" });
  const editor = pane.add("div").add("textarea", { "data-tethra-prompt-input": "true" });
  ws = {
    more,
    column,
    surface,
    terminal,
    editor,
    running: false,
    focus() {
      const active = page.document.activeElement;
      if (active === page.body) return "nobody";
      if (active === editor) return "editor";
      if (active === terminal) return "terminal";
      return active.getAttribute("aria-label") ?? active.tagName;
    },
  };
  cleanups.push(
    setTerminalAccess({
      focus: () => {
        terminal.focus();
        return true;
      },
      textarea: () => terminal as unknown as HTMLTextAreaElement,
    }),
  );
  cleanups.push(
    registerEditor(
      "s1",
      editor as unknown as HTMLTextAreaElement,
      () => !ws.running,
      () => true,
    ),
  );
  editor.focus();
});

afterEach(() => {
  for (const undo of cleanups.reverse()) undo();
  cleanups = [];
});

/** A menu the way Radix builds one: it takes focus, and gives it to `opener` when it closes. */
async function openMenu(opener: StandInElement): Promise<{ close(): Promise<void> }> {
  const menu = page.body.add("div", { role: "menu", tabindex: "-1", "aria-label": "menu" });
  menu.focus();
  return {
    async close() {
      menu.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
      opener.focus();
      await page.frame();
    },
  };
}

test("a menu that closes gives the keyboard back to the session, not to its button", async () => {
  const menu = await openMenu(ws.more);
  assert.equal(ws.focus(), "menu");
  await menu.close();
  assert.equal(ws.focus(), "editor");

  // The same while a program runs: the keyboard goes back to the terminal.
  ws.running = true;
  ws.terminal.focus();
  const second = await openMenu(ws.more);
  await second.close();
  assert.equal(ws.focus(), "terminal");
});

test("a button that had focus before its menu opened keeps it when the menu closes", async () => {
  ws.more.focus();
  const menu = await openMenu(ws.more);
  await menu.close();
  assert.equal(ws.focus(), "More actions");
});

test("a menu item that opens a dialog leaves the keyboard in the dialog", async () => {
  const menu = await openMenu(ws.more);
  const dialog = page.body.add("div", { role: "dialog" });
  const field = dialog.add("input", { "aria-label": "field" });
  // Radix keeps focus in the dialog when the menu's button asks for it.
  const closed = menu.close();
  field.focus();
  await closed;
  field.focus();
  await page.frame();
  assert.equal(ws.focus(), "field");
});

/** A bar with a field and a button: Find inside the terminal's area, Assist above the panes. */
function openBar(where: StandInElement): {
  bar: StandInElement;
  field: StandInElement;
  button: StandInElement;
} {
  const bar = where.add("div");
  const field = bar.add("div").add("input", { "aria-label": "bar" });
  const button = bar.add("div").add("button", { "aria-label": "bar button" });
  field.focus();
  return { bar, field, button };
}

/** Presses and releases a key, and lets the next frame pass. */
async function press(key: string): Promise<void> {
  page.key("keydown", key);
  page.key("keyup", key);
  await page.frame();
}

test("a click on a button of an open bar leaves the keyboard in the bar's field", async () => {
  for (const running of [true, false]) {
    for (const where of ["surface", "column"] as const) {
      ws.running = running;
      const { bar, button } = openBar(ws[where]);
      await page.click(button);
      assert.equal(ws.focus(), "bar", `${where}, running: ${running}`);
      // The bar closes: now the keyboard is the session's again.
      bar.remove();
      await press("Escape");
      assert.equal(ws.focus(), running ? "terminal" : "editor", `${where}, running: ${running}`);
    }
  }
});

test("a click outside an open bar takes the keyboard from it", async () => {
  ws.running = true;
  const { field } = openBar(ws.column);
  await page.click(ws.more);
  assert.equal(ws.focus(), "terminal");
  // The grid, too: a click in it focuses the terminal.
  field.focus();
  await page.click(ws.surface, () => ws.terminal.focus());
  assert.equal(ws.focus(), "terminal");
});

test("a bar whose field is switched off while it waits keeps the keyboard from the session", async () => {
  ws.running = true;
  const { bar, field } = openBar(ws.column);
  page.key("keydown", "Enter");
  field.setDisabled(true);
  page.key("keyup", "Enter");
  await page.frame();
  assert.equal(ws.focus(), "nobody");
  await press("y");
  assert.equal(ws.focus(), "nobody");
  // The command ends meanwhile, and its pane is chosen again.
  ws.running = false;
  assert.equal(settleSessionFocus("s1"), "none");
  assert.equal(settleSessionFocus("s1", true), "none");
  assert.equal(ws.focus(), "nobody");
  // The answer is there: the next key brings the keyboard back to the field.
  field.setDisabled(false);
  page.key("keydown", "a");
  assert.equal(ws.focus(), "bar");
  // Closed while it waits: the session has the keyboard when the key comes up.
  field.setDisabled(true);
  page.key("keydown", "Escape");
  bar.remove();
  page.key("keyup", "Escape");
  assert.equal(ws.focus(), "editor");
});

test("the palette opened from a bar gives the keyboard back to the bar", async () => {
  ws.running = true;
  openBar(ws.surface);
  const palette = page.body.add("div", { role: "dialog" });
  palette.add("input", { "aria-label": "palette" }).focus();
  assert.equal(ws.focus(), "palette");
  page.key("keydown", "Escape");
  palette.remove();
  page.key("keyup", "Escape");
  assert.equal(ws.focus(), "bar");
});
