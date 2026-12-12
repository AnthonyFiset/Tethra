// The listeners of ../focus.ts on a page that loses focus the way WebKit does
// (./pageStandIn.ts). The decisions they ask for are checked in focus.test.ts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { installFocusNet, registerEditor, setTerminalAccess } from "../focus";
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
