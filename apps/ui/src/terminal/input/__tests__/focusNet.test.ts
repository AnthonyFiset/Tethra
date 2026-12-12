// The listeners of ../focus.ts on a page that loses focus the way WebKit does
// (./pageStandIn.ts). The decisions they ask for are checked in focus.test.ts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import {
  installFocusNet,
  isUnclaimedKey,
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
  /** A full-screen program took the screen: the session has no panel any more. */
  closePanel(): void;
  /** Where the keyboard is. */
  focus(): string;
}

const page = new StandInPage();
page.install();
installFocusNet();

let ws: Workspace;
let cleanups: Array<() => void> = [];

beforeEach(async () => {
  page.clear();
  const more = page.body.add("header").add("button", { "aria-label": "More actions" });
  const column = page.body.add("main");
  const pane = column.add("section").add("div");
  const surface = pane.add("div", { "data-terminal-surface": "" });
  const terminal = surface
    .add("div", { class: "xterm" })
    .add("textarea", { class: "xterm-helper-textarea" });
  const editor = pane.add("div").add("textarea", { "data-tethra-prompt-input": "true" });
  cleanups.push(
    setTerminalAccess({
      focus: () => {
        terminal.focus();
        return true;
      },
      textarea: () => terminal as unknown as HTMLTextAreaElement,
    }),
  );
  const unregister = registerEditor(
    "s1",
    editor as unknown as HTMLTextAreaElement,
    () => !ws.running,
    () => true,
  );
  cleanups.push(unregister);
  ws = {
    more,
    column,
    surface,
    terminal,
    editor,
    running: false,
    closePanel() {
      unregister();
      editor.remove();
    },
    focus() {
      const active = page.document.activeElement;
      if (active === page.body) return "nobody";
      if (active === editor) return "editor";
      if (active === terminal) return "terminal";
      return active.getAttribute("aria-label") ?? active.tagName;
    },
  };
  // The module outlives a test. What the last one left behind, a dialog that
  // had focus, ends with the first focus outside it and the frame after that.
  more.focus();
  editor.focus();
  await page.frame();
});

afterEach(() => {
  for (const undo of cleanups.reverse()) undo();
  cleanups = [];
});

/**
 * A menu the way Radix builds one: it takes focus, and gives it to `opener`
 * when it closes, or to what the chosen item opened.
 */
async function openMenu(
  opener: StandInElement,
): Promise<{ close(opened?: StandInElement): Promise<void> }> {
  const menu = page.body.add("div", { role: "menu", tabindex: "-1", "aria-label": "menu" });
  menu.focus();
  return {
    async close(opened = opener) {
      menu.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
      opened.focus();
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
  // The menu hands focus to its button before the dialog takes it.
  await menu.close();
  assert.equal(ws.focus(), "More actions");
  field.focus();
  await page.frame();
  assert.equal(ws.focus(), "field");
});

test("a menu item that opens a bar leaves the keyboard in the bar's field", async () => {
  const menu = await openMenu(ws.more);
  const field = ws.column.add("div").add("input", { "aria-label": "bar" });
  // The field asks for focus as the menu closes, in place of the menu's button.
  await menu.close(field);
  assert.equal(ws.focus(), "bar");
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

test("a click in the palette does not take the keyboard from the bar behind it", async () => {
  ws.running = true;
  openBar(ws.surface);
  const palette = page.body.add("div", { role: "dialog" });
  palette.add("input", { "aria-label": "palette" }).focus();
  await page.click(palette.add("div"), () => palette.remove());
  assert.equal(ws.focus(), "bar");
});

/** The keys, one after another, that the panel would type into the shell. */
function typedByPanel(...keys: string[]): string[] {
  const typed: string[] = [];
  for (const key of keys) {
    const event = page.key("keydown", key);
    if (isUnclaimedKey(event as unknown as KeyboardEvent)) typed.push(key);
    page.key("keyup", key);
  }
  return typed;
}

const KEYS = ["Enter", "Tab", " ", "Escape", "Backspace", "x"];

test("a key pressed on a button is the button's, never the shell's", () => {
  const { button } = openBar(ws.surface);
  button.focus();
  assert.deepEqual(typedByPanel(...KEYS), []);
  assert.equal(ws.focus(), "bar button");

  // The action of a notice at the top of the terminal.
  const action = ws.surface.add("div", { role: "status" }).add("button", { "aria-label": "action" });
  action.focus();
  assert.deepEqual(typedByPanel(...KEYS), []);
  assert.equal(ws.focus(), "action");

  // A button that has nothing to do with a session.
  ws.more.focus();
  assert.deepEqual(typedByPanel(...KEYS), []);
  assert.equal(ws.focus(), "More actions");
});

test("a key pressed while nothing has focus is typing for the session", () => {
  for (const key of KEYS) {
    ws.editor.blur();
    assert.equal(ws.focus(), "nobody");
    assert.deepEqual(typedByPanel(key), [key]);
    assert.equal(ws.focus(), "editor");
  }
  // Focus was left on something the user cannot see.
  page.body.add("div", { "aria-hidden": "true" }).add("button").focus();
  assert.deepEqual(typedByPanel("x"), ["x"]);
  // The editor types its own keys.
  assert.equal(ws.focus(), "editor");
  assert.deepEqual(typedByPanel(...KEYS), []);
});

test("a key that lands on nothing while a program runs reaches its terminal, once", () => {
  for (const engine of ["webkit", "chromium"] as const) {
    page.engine = engine;
    ws.running = true;
    for (const key of ["ArrowDown", "Backspace", "Tab", "PageUp", "F5", "Enter", "Escape"]) {
      ws.terminal.focus();
      ws.terminal.blur();
      ws.terminal.received.length = 0;
      const event = page.key("keydown", key);
      assert.equal(event.stopped, true, "no other listener takes it for a second press");
      page.key("keyup", key);
      assert.deepEqual(ws.terminal.received, [key], `${key} in ${engine}`);
    }
    // A character, composed with Option or AltGr or not, is typed by the rest of its press.
    const characters = [
      ["x", {}],
      [" ", {}],
      ["\u00e5", { altKey: true }],
      ["@", { ctrlKey: true, altKey: true }],
    ] as const;
    for (const [key, init] of characters) {
      ws.terminal.blur();
      ws.terminal.received.length = 0;
      page.key("keydown", key, init);
      page.key("keyup", key, init);
      assert.deepEqual(ws.terminal.received, [`typed ${key}`], `${key} in ${engine}`);
    }
    // A chord arrives with the keys that are held for it.
    for (const [key, init, arrives] of [
      ["c", { ctrlKey: true }, "Ctrl+c"],
      ["Tab", { shiftKey: true }, "Shift+Tab"],
      ["ArrowLeft", { altKey: true }, "Alt+ArrowLeft"],
    ] as const) {
      ws.terminal.blur();
      ws.terminal.received.length = 0;
      page.key("keydown", key, init);
      page.key("keyup", key, init);
      assert.deepEqual(ws.terminal.received, [arrives], `${arrives} in ${engine}`);
    }
  }
});

test("a key that lands on nothing is the browser's own while it types nothing yet", () => {
  ws.running = true;
  const presses = [
    ["Shift", { shiftKey: true }],
    ["Control", { ctrlKey: true }],
    // The accent waits for its letter, an input method for the rest of its word.
    ["Dead", { altKey: true }],
    ["Process", { isComposing: true }],
  ] as const;
  for (const [key, init] of presses) {
    ws.terminal.focus();
    ws.terminal.blur();
    ws.terminal.received.length = 0;
    const event = page.key("keydown", key, init);
    assert.equal(event.defaultPrevented, false, key);
    assert.equal(event.stopped, false, key);
    assert.deepEqual(ws.terminal.received, [], key);
  }
});

test("a key that lands on nothing at a prompt is left to the panel", () => {
  for (const key of ["ArrowUp", "Backspace", "Tab"]) {
    ws.editor.blur();
    ws.editor.received.length = 0;
    const event = page.key("keydown", key);
    assert.equal(isUnclaimedKey(event as unknown as KeyboardEvent), true);
    assert.equal(event.stopped, false, key);
    assert.equal(event.defaultPrevented, false, key);
    assert.deepEqual(ws.editor.received, [], key);
    page.key("keyup", key);
  }
});

test("no key is typed into the shell while a dialog, a menu or a password field is open", () => {
  const layers: Array<Record<string, string>> = [
    { role: "dialog" },
    { role: "alertdialog" },
    { role: "menu" },
    { "data-command-palette": "" },
  ];
  for (const attributes of layers) {
    const layer = page.body.add("div", attributes);
    ws.editor.blur();
    assert.deepEqual(typedByPanel(...KEYS), [], JSON.stringify(attributes));
    assert.equal(ws.focus(), "nobody");
    layer.remove();
  }
  // The lock screen, also while it shows no password field.
  const lock = page.body.add("dialog", { open: "" });
  ws.editor.blur();
  assert.deepEqual(typedByPanel(...KEYS), []);
  assert.equal(ws.focus(), "nobody");
  lock.remove();
  const secret = page.body.add("input", { type: "password" });
  ws.editor.blur();
  assert.deepEqual(typedByPanel(...KEYS), []);
  secret.remove();
  assert.deepEqual(typedByPanel("x"), ["x"]);
});

test("the Escape that closes a menu is not typed, whichever listener runs first", () => {
  const menu = page.body.add("div", { role: "menu" });
  ws.editor.blur();
  // The menu's own listener has removed it by the time the panel's asks.
  const event = page.key("keydown", "Escape");
  menu.remove();
  assert.equal(isUnclaimedKey(event as unknown as KeyboardEvent), false);
});

test("no key is typed into the shell while a bar waits with its field off", () => {
  const { bar, field } = openBar(ws.column);
  field.setDisabled(true);
  assert.equal(ws.focus(), "nobody");
  assert.deepEqual(typedByPanel(...KEYS), []);
  bar.remove();
  assert.deepEqual(typedByPanel("x"), ["x"]);
});

test("a click on a button is not a choice of where to type, in either engine", async () => {
  for (const engine of ["webkit", "chromium"] as const) {
    page.engine = engine;
    ws.running = false;
    ws.editor.focus();
    await page.click(ws.more);
    assert.equal(ws.focus(), "editor", engine);

    ws.running = true;
    ws.terminal.focus();
    await page.click(ws.more);
    assert.equal(ws.focus(), "terminal", engine);

    // Nor does a button that was clicked keep the keyboard from its own bar.
    const { bar, button } = openBar(ws.surface);
    await page.click(button);
    assert.equal(ws.focus(), "bar", engine);
    bar.remove();
  }
});

test("a button that is pressed with the keyboard keeps it", async () => {
  for (const engine of ["webkit", "chromium"] as const) {
    page.engine = engine;
    const { bar, button } = openBar(ws.surface);
    // A click first: what it leaves behind must not count later.
    await page.click(button);
    button.focus();
    await page.pressFocused(" ");
    await page.pressFocused("Enter");
    assert.equal(ws.focus(), "bar button", engine);
    // So does one that is pressed after the pointer was let go elsewhere.
    ws.editor.focus();
    page.pointerDown(ws.surface);
    button.focus();
    await page.pressFocused(" ");
    assert.equal(ws.focus(), "bar button", engine);
    bar.remove();
  }
});

test("a field that is clicked keeps the keyboard", async () => {
  const { bar, field } = openBar(ws.surface);
  ws.editor.focus();
  await page.click(field);
  assert.equal(ws.focus(), "bar");
  bar.remove();
});

/** Sends key-downs that repeat a held key and says which of them reach what has focus. */
function hold(key: string, times: number): string[] {
  const reached: string[] = [];
  for (let i = 0; i < times; i += 1) {
    const event = page.key("keydown", key, { repeat: true });
    if (!event.defaultPrevented && event.reachesTarget) reached.push(ws.focus());
  }
  return reached;
}

test("a key held in a bar or on a button is not typed into the session once that is gone", () => {
  for (const running of [true, false]) {
    for (const origin of ["field", "button"] as const) {
      for (const key of ["Escape", "Enter", "x"]) {
        ws.running = running;
        const bar = openBar(ws.surface);
        bar[origin].focus();
        page.key("keydown", key);
        // What the key was for: the bar is gone, and the session has the keyboard.
        bar.bar.remove();
        const target = running ? ws.terminal : ws.editor;
        target.focus();
        const at = `${key} from the ${origin}, running: ${running}`;
        assert.deepEqual(hold(key, 3), [], at);
        // Shift goes down meanwhile, for the next word. It does not end the hold.
        page.key("keydown", "Shift");
        assert.deepEqual(hold(key, 3), [], at);
        page.key("keyup", key);
        // The same key pressed again is typed, and so are its repeats.
        assert.equal(page.key("keydown", key).reachesTarget, true, at);
        assert.equal(hold(key, 3).length, 3, at);
        page.key("keyup", key);
      }
    }
  }
});

test("a key held in a dialog or a menu is not typed into the session behind it", () => {
  for (const role of ["dialog", "menu"]) {
    const layer = page.body.add("div", { role, tabindex: "-1" });
    layer.focus();
    page.key("keydown", "Enter");
    layer.remove();
    ws.editor.focus();
    assert.deepEqual(hold("Enter", 3), [], role);
    page.key("keyup", "Enter");
  }
});

test("a key held in the session repeats, also when nothing had focus at first", () => {
  page.key("keydown", "x");
  assert.deepEqual(hold("x", 2), ["editor", "editor"]);
  ws.editor.blur();
  page.key("keydown", "y");
  assert.deepEqual(hold("y", 2), ["editor", "editor"]);
  // Another key goes down while one is held from elsewhere: it has its own turn.
  const { bar } = openBar(ws.surface);
  page.key("keydown", "Escape");
  bar.remove();
  ws.editor.focus();
  page.key("keydown", "z");
  assert.deepEqual(hold("z", 2), ["editor", "editor"]);
});

test("a full-screen program behind the home view does not get what is typed there", () => {
  ws.closePanel();
  ws.terminal.focus();
  // The home view opens on Command+Escape: the Command key coming up is the next event.
  ws.column.setAttribute("aria-hidden", "true");
  page.key("keyup", "Meta");
  assert.equal(ws.focus(), "nobody");
  assert.equal(page.key("keydown", "x").target, page.body);

  // Back in the workspace the program has the keyboard again with the next key.
  ws.column.removeAttribute("aria-hidden");
  page.key("keydown", "y");
  assert.equal(ws.focus(), "terminal");

  // Chosen from the native menu, the home view opens without any event here,
  // and the first key is still aimed at the program.
  ws.column.setAttribute("aria-hidden", "true");
  assert.equal(page.key("keydown", "Enter").reachesTarget, false);
  assert.equal(ws.focus(), "nobody");
});

test("the first key after a hidden program had the keyboard is typed in the session on screen", () => {
  // The program of another tab: hidden, and focus was left on it.
  const other = page.body.add("section", { "aria-hidden": "true" });
  other.add("textarea", { class: "xterm-helper-textarea" }).focus();
  const event = page.key("keydown", "x");
  assert.equal(event.reachesTarget, false);
  assert.equal(isUnclaimedKey(event as unknown as KeyboardEvent), true);
  assert.equal(ws.focus(), "editor");
});

test("a terminal behind a dialog is left to the dialog", () => {
  ws.running = true;
  ws.terminal.focus();
  const dialog = page.body.add("div", { role: "dialog" });
  ws.column.setAttribute("aria-hidden", "true");
  page.key("keyup", "Escape");
  assert.equal(ws.focus(), "terminal");
  dialog.remove();
  ws.column.removeAttribute("aria-hidden");
  assert.equal(page.key("keydown", "Enter").reachesTarget, true);
  assert.equal(ws.focus(), "terminal");
});

test("a program that goes full screen takes the keyboard from its own session or from nobody", () => {
  // The panel goes away with the editor that had the keyboard.
  ws.closePanel();
  assert.equal(ws.focus(), "nobody");
  assert.equal(settleSessionFocus("s1", true), "terminal");
  assert.equal(ws.focus(), "terminal");
  // Choosing the pane by its tab takes it from the tab, as with a panel.
  ws.more.focus();
  assert.equal(settleSessionFocus("s1"), "none");
  assert.equal(settleSessionFocus("s1", true), "terminal");
});

test("a program that goes full screen leaves the keyboard with Find, Assist and the palette", () => {
  ws.running = true;
  ws.terminal.focus();
  ws.closePanel();
  const { bar, field } = openBar(ws.surface);
  assert.equal(settleSessionFocus("s1", true), "none");
  assert.equal(ws.focus(), "bar");
  // Also while the field is switched off and nobody has the keyboard.
  field.setDisabled(true);
  assert.equal(settleSessionFocus("s1", true), "none");
  assert.equal(ws.focus(), "nobody");
  bar.remove();

  const palette = page.body.add("div", { role: "dialog" });
  palette.add("input", { "aria-label": "palette" }).focus();
  assert.equal(settleSessionFocus("s1", true), "none");
  assert.equal(ws.focus(), "palette");
});

test("a program that went full screen behind the palette has the keyboard once the palette closes", async () => {
  // The palette was opened at the prompt: the terminal never had the keyboard,
  // and the editor that had it is gone when the palette closes.
  const palette = page.body.add("div", { role: "dialog" });
  palette.add("input", { "aria-label": "palette" }).focus();
  ws.closePanel();
  assert.equal(settleSessionFocus("s1", true), "none");
  assert.equal(ws.focus(), "palette");
  page.key("keydown", "Escape");
  palette.remove();
  assert.equal(ws.focus(), "nobody");
  page.key("keyup", "Escape");
  assert.equal(ws.focus(), "terminal");
});
