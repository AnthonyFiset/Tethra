// Choosing blocks with the keyboard and the pointer: the keys
// (../blockKeys.ts), the list (../blockChrome.ts) and what reaches the
// clipboard and the prompt, over a real terminal with sessions recorded from
// real shells. The page and the session's prompt box are stand-ins.
import assert from "node:assert/strict";
import { beforeEach, test, type TestContext } from "node:test";

import { setTerminalBlocksUi } from "../../lib/prefs";
import { createBlockLayer, type BlockLayer } from "../blockChrome";
import { listKey, pressBlockKey, pressFocusedButton, promptKey, toolKey, type BlockKeyPlace } from "../blockKeys";
import { copyBlocks, copyChosen, setBlockMenuListener, type BlockMenuRequest } from "../blockMenuBridge";
import {
  chosenBlocks,
  endChoice,
  getBlockChromeView,
  getBlocksText,
  noteUserInput,
  sessionFullScreen,
  setBlockRerunHandler,
} from "../blocks";
import { registerEditor } from "../input/focus";
import { getNotices } from "../notices";
import { FakeElement, Page, rowsAt, sameElement } from "./blockPage";
import { RECORDING_KEY, SHELL_RECORDINGS } from "./blockRecordingsShell";
import { TMUX_RESIZED } from "./blockRecordingsTmuxRepaint";
import { openMarkedReplay, type MarkedRecording, type MarkedReplay } from "./blockReplay";

const ROW = 17;
const copied: string[] = [];
Object.defineProperty(globalThis.navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text: string) => void copied.push(text) },
});
beforeEach(() => void copied.splice(0));

const mark = (letter: string, rest = ""): string => `\x1b]133;${letter}${rest};k=${RECORDING_KEY}\x07`;
const PROMPT = "rig % ";
const prompt = `${mark("A", ";v=2;sh=zsh")}${PROMPT}${mark("B")}`;
const start = (line: string): string =>
  `${line.replaceAll("\n", "\r\n> ")}\r\n${mark("C", `;cmdline_url=${encodeURIComponent(line)}`)}`;
const command = (line: string, output: string, status = 0): string =>
  `${start(line)}${output}${mark("D", `;${status}`)}${prompt}`;
const SEVEN =
  prompt +
  command("echo one", "one\r\n") +
  command("true", "") +
  command("seq 3", "1\r\n2\r\n3\r\n") +
  command("ls nowhere", "no such directory\r\n", 2) +
  command("printf foo", "\x1b[31mfoo\x1b[0m\r\n");

const EMPTY: MarkedRecording = { shell: "zsh", cols: 80, rows: 12, key: RECORDING_KEY, steps: [] };

/** What a key on a Mac's keyboard is, from a name like "Shift+Meta+ArrowUp". */
function keyOf(name: string): Record<string, unknown> {
  const parts = name.split("+");
  const key = parts.pop() as string;
  const held = (modifier: string): boolean => parts.includes(modifier);
  return {
    key: key === "Space" ? " " : key,
    code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
    keyCode: 0,
    isComposing: false,
    repeat: held("Repeat"),
    shiftKey: held("Shift"),
    metaKey: held("Meta"),
    ctrlKey: held("Ctrl"),
    altKey: held("Alt"),
  };
}

interface Desk {
  page: Page;
  replay: MarkedReplay;
  layer: BlockLayer;
  /** The prompt box, and the keys that were typed in it. */
  box: FakeElement;
  typed: string[];
  inserted: string[];
  selection: boolean;
  /** Whether the pane can be seen, and is not behind another one. */
  seen: boolean;
  /** Presses keys where the keyboard is. Says whether the last was used. */
  press(...names: string[]): boolean;
  /** The commands that are chosen, and the one the keyboard is at. */
  chosen(): { ids: string[]; at: string } | null;
  /** Names of the options over the rows on screen. */
  options(): string[];
}

/** An element that takes the key-downs the keyboard sends on. */
class Box extends FakeElement {
  offsetParent = {};
  isConnected = true;
  constructor(
    private readonly owner: Page,
    private readonly typed: string[],
  ) {
    super(owner, "textarea");
  }
  get ownerDocument(): { activeElement: FakeElement } {
    return this.owner;
  }
  dispatchEvent(event: { key: string }): boolean {
    this.typed.push(event.key);
    return true;
  }
}

async function open(t: TestContext, stream = SEVEN, recording = EMPTY): Promise<Desk> {
  const sessionId = `keyboard-${Math.random()}`;
  const replay = await openMarkedReplay(recording, sessionId);
  if (stream) await replay.feed(stream);
  const page = new Page().enter();
  class SentOn {
    constructor(
      readonly type: string,
      init: object,
    ) {
      Object.assign(this, init);
    }
  }
  Object.defineProperty(globalThis, "KeyboardEvent", { value: SentOn, configurable: true });
  const typed: string[] = [];
  const box = new Box(page, typed);
  page.body.insertBefore(box, null);
  const inserted: string[] = [];
  setBlockRerunHandler(sessionId, (line) => inserted.push(line));
  // Without a page the focus net is not installed: this one would not hold it.
  const before = Object.getOwnPropertyDescriptor(globalThis, "document") as PropertyDescriptor;
  Reflect.deleteProperty(globalThis, "document");
  const free = registerEditor(sessionId, box as unknown as HTMLTextAreaElement, () => true);
  Object.defineProperty(globalThis, "document", before);
  const layer = createBlockLayer({
    root: page.host,
    terminal: replay.terminal,
    snapshot: (first, last) => getBlockChromeView(sessionId, first, last),
    fullScreen: () => sessionFullScreen(sessionId),
    request: () => {},
    shown: () => desk.seen,
    sticky: () => true,
    measure: () => rowsAt(replay.terminal.rows, ROW),
    leave: () => box.focus(),
  });
  box.focus();
  t.after(() => {
    free();
    layer.dispose();
    replay.close();
  });
  const desk: Desk = {
    page,
    replay,
    layer,
    box,
    typed,
    inserted,
    selection: false,
    seen: true,
    press(...names) {
      let used = false;
      for (const name of names) {
        const on = page.activeElement;
        const at: BlockKeyPlace["at"] = on.matches(".tethra-block-list")
          ? "list"
          : on === box
            ? "prompt"
            : "tools";
        used = false;
        const event = {
          ...keyOf(name),
          target: on,
          preventDefault: () => (used = true),
          stopImmediatePropagation: () => {},
        } as unknown as KeyboardEvent;
        pressBlockKey(event, { sessionId, surface: layer, at, mac: true, selection: desk.selection });
        layer.draw();
      }
      return used;
    },
    chosen() {
      const found = chosenBlocks(sessionId);
      if (!found) return null;
      const name = (id: string): string =>
        getBlockChromeView(sessionId, 0, 100_000)?.blocks.find((block) => block.id === id)?.commandText ?? id;
      return { ids: found.ids.map(name), at: name(found.focus) };
    },
    options: () => page.all(".tethra-block-option").map((el) => el.getAttribute("aria-label") ?? ""),
  };
  layer.draw();
  return desk;
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test("the keys that blocks take, and the ones they leave alone", () => {
  const at = (name: string): Parameters<typeof listKey>[0] =>
    keyOf(name) as unknown as Parameters<typeof listKey>[0];
  const prompt_ = (name: string, chosen: boolean): unknown => promptKey(at(name), true, chosen);
  // With nothing chosen one chord means something, and no other does.
  assert.deepEqual(prompt_("Meta+ArrowUp", false), { do: "step", to: "previous", extend: false });
  const chords = ["Meta+ArrowDown", "Shift+Meta+ArrowUp", "Meta+c", "Shift+Meta+c", "Escape", "Enter"];
  for (const name of [...chords, "ArrowUp", "a", "Ctrl+c", "Meta+Alt+ArrowUp", "Ctrl+Meta+ArrowUp"]) {
    assert.equal(prompt_(name, false), null, name);
  }
  // With a choice on show, what is typed goes where it would and ends it.
  for (const name of ["Enter", "a", "Backspace"]) assert.deepEqual(prompt_(name, true), { do: "drop" }, name);
  // What else the prompt and the app have is still theirs.
  for (const name of ["ArrowUp", "Ctrl+c", "Tab", "Meta+v", "Meta+k", "Meta+a", "Alt+Escape"]) {
    assert.equal(prompt_(name, true), null, name);
  }
  assert.deepEqual(prompt_("Escape", true), { do: "letGo" });
  assert.deepEqual(prompt_("Shift+Meta+ArrowUp", true), { do: "step", to: "previous", extend: true });

  const list = (name: string, mac = true): unknown => listKey(at(name), mac)?.do ?? null;
  for (const name of ["a", "Space", "Backspace", "Ctrl+c", "Ctrl+m", "Alt+b", "F5", "Meta+Backspace"]) {
    assert.equal(list(name), "type", name);
  }
  for (const name of ["Meta+a", "Meta+k", "Meta+f", "Meta+w", "Meta+1", "Shift+Meta+k", "Shift", "Shift+Tab"]) {
    assert.equal(list(name), null, name);
  }
  assert.deepEqual(listKey(at("Alt+Shift+Meta+c"), true), { do: "copy", what: "copyOutput" });
  assert.deepEqual(listKey(at("Shift+Meta+c"), true), { do: "copy", what: "copyCommand" });
  // With Option the key says another character.
  assert.deepEqual(
    listKey({ ...at("Alt+Shift+Meta+c"), key: "Ç", code: "KeyC" }, true),
    { do: "copy", what: "copyOutput" },
  );
  for (const name of ["Shift+F10", "ContextMenu", "Ctrl+Enter"]) assert.equal(list(name), "menu", name);
  // An input method goes on in the prompt box.
  assert.deepEqual(listKey({ ...at("a"), keyCode: 229 }, true), { do: "release" });
  assert.equal(list("Dead"), "release");
  // Elsewhere the app's chords are Control with Shift, and Control is the shell's.
  assert.equal(list("Ctrl+Shift+ArrowUp", false), "step");
  assert.equal(list("Ctrl+Shift+c", false), "copy");
  assert.equal(list("Ctrl+c", false), "type");
  assert.equal(promptKey(at("Ctrl+ArrowUp"), false, true), null);
  assert.deepEqual(toolKey(at("ArrowRight"), true), { do: "move", by: 1 });
  assert.equal(toolKey(at("Space"), true), null);
  assert.deepEqual(toolKey(at("x"), true), { do: "type" });
});

test("from the prompt into the list, along it and back", async (t) => {
  const { press, chosen, page, box, typed } = await open(t);
  assert.equal(press("ArrowUp"), false);
  assert.equal(press("Meta+ArrowDown"), false);
  assert.equal(chosen(), null);

  assert.ok(press("Meta+ArrowUp"));
  assert.deepEqual(chosen(), { ids: ["printf foo"], at: "printf foo" });
  const list = page.one(".tethra-block-list");
  sameElement(page.activeElement, list);
  const current = page.one(".is-current");
  assert.equal(list.getAttribute("aria-activedescendant"), current.getAttribute("id"));
  assert.equal(current.getAttribute("aria-label"), "printf foo, finished, 1 line of output");

  press("Meta+ArrowUp", "ArrowUp");
  assert.equal(chosen()?.at, "seq 3");
  press("Shift+ArrowUp", "Shift+Meta+ArrowUp");
  assert.deepEqual(chosen(), { ids: ["echo one", "true", "seq 3"], at: "echo one" });
  assert.equal(page.one(".tethra-block-spoken").textContent, "3 blocks chosen");
  press("Shift+ArrowDown");
  assert.deepEqual(chosen(), { ids: ["true", "seq 3"], at: "true" });
  press("End");
  assert.equal(chosen()?.at, "printf foo");
  press("Home");
  assert.deepEqual(chosen(), { ids: ["echo one"], at: "echo one" });

  assert.ok(press("Escape"));
  assert.equal(chosen(), null);
  sameElement(page.activeElement, box);

  // Below the newest one is the prompt.
  press("Meta+ArrowUp", "Meta+ArrowDown");
  assert.equal(chosen(), null);
  sameElement(page.activeElement, box);
  assert.deepEqual(typed, []);
});

test("what is typed at the list goes to the prompt, and the choice stays on show", async (t) => {
  const { press, chosen, page, box, typed } = await open(t);
  press("Meta+ArrowUp");
  assert.ok(press("g"));
  sameElement(page.activeElement, box);
  assert.deepEqual(typed, ["g"]);
  assert.equal(chosen()?.at, "printf foo");
  for (const [at, name] of ["Space", "Backspace", "Ctrl+c", "Alt+b", "Tab"].entries()) {
    press("Meta+ArrowUp");
    const sent = typed.length;
    press(name);
    // Tab has a use in the list: it goes to the buttons.
    assert.equal(typed.length - sent, name === "Tab" ? 0 : 1, `${at} ${name}`);
    if (name === "Tab") press("x");
  }
  assert.equal(typed.at(-1), "x");
  // Escape only ends the choice: a shell would take the next letter with it.
  press("Meta+ArrowUp", "y");
  assert.notEqual(chosen(), null);
  assert.equal(press("Escape"), true);
  assert.equal(chosen(), null);
  assert.equal(press("Escape"), false, "nothing is chosen, and it is the shell's");
});

test("Enter puts the command at the prompt, once, and runs nothing", async (t) => {
  const { press, page, box, inserted, typed, chosen, replay } = await open(t);
  press("Meta+ArrowUp", "ArrowUp", "ArrowUp");
  assert.ok(press("Enter"));
  assert.deepEqual(inserted, ["seq 3"]);
  sameElement(page.activeElement, box);
  assert.deepEqual(typed, []);
  // Held from before it came to the list, it was not meant for the list.
  press("Meta+ArrowUp", "Repeat+Enter");
  assert.deepEqual(inserted, ["seq 3"]);

  // While a command runs it cannot be inserted: the list keeps the keyboard and
  // the terminal says why.
  await replay.feed(start("sleep 9"));
  press("Meta+ArrowUp", "ArrowUp");
  assert.equal(chosen()?.at, "printf foo");
  press("Enter");
  assert.deepEqual(inserted, ["seq 3"]);
  assert.match(getNotices(replay.sessionId)[0].text, /not at a prompt/);
  assert.ok(page.activeElement.matches(".tethra-block-list"));
});

test("one block is copied as its buttons copy it, several as plain text in their order", async (t) => {
  const { press } = await open(t);
  const desk = async (...names: string[]): Promise<string | undefined> => {
    assert.ok(press(...names));
    await settled();
    return copied.pop();
  };
  press("Meta+ArrowUp");
  assert.equal(await desk("Meta+c"), "printf foo\n\nfoo");
  assert.equal(await desk("Shift+Meta+c"), "printf foo");
  assert.equal(await desk("Alt+Shift+Meta+c"), "foo");
  // Held it copies once, and the key still goes nowhere else.
  assert.equal(await desk("Repeat+Meta+c"), undefined);

  press("Shift+Home");
  const all =
    "echo one\none\n\ntrue\n\nseq 3\n1\n2\n3\n\nls nowhere\nno such directory\n\nprintf foo\nfoo";
  assert.equal(await desk("Meta+c"), all);
  assert.equal(await desk("Shift+Meta+c"), "echo one\ntrue\nseq 3\nls nowhere\nprintf foo");
  assert.equal(await desk("Alt+Shift+Meta+c"), "one\n\n1\n2\n3\n\nno such directory\n\nfoo");
  // At the prompt with the choice still on show.
  press("x");
  assert.equal(await desk("Meta+c"), all);
});

test("selected text is what copying means, and the blocks keep out of it", async (t) => {
  const desk = await open(t);
  desk.press("Meta+ArrowUp");
  desk.selection = true;
  assert.equal(desk.press("Meta+c"), false);
  await settled();
  assert.deepEqual(copied, []);
});

test("a choice stays on its blocks while the terminal scrolls and changes its width", async (t) => {
  const { press, chosen, replay, layer, page } = await open(t);
  press("Meta+ArrowUp", "ArrowUp", "Shift+ArrowUp");
  const wanted = { ids: ["seq 3", "ls nowhere"], at: "seq 3" };
  replay.terminal.scrollToTop();
  layer.draw();
  assert.deepEqual(chosen(), wanted);
  replay.terminal.scrollToBottom();
  for (const cols of [9, 40, 80]) {
    replay.terminal.resize(cols, 12);
    await replay.feed("");
    layer.draw();
    assert.deepEqual(chosen(), wanted, `${cols} columns`);
  }
  // Scrolled off the screen there is no entry to point at, and the list is
  // still there with the keyboard on it.
  await replay.feed("\r\n".repeat(30));
  replay.terminal.scrollToBottom();
  layer.draw();
  const list = page.one(".tethra-block-list");
  sameElement(page.activeElement, list);
  assert.equal(list.getAttribute("aria-activedescendant"), null);
  assert.deepEqual(chosen(), wanted);
  // The next key brings it back into view.
  press("ArrowDown");
  assert.equal(page.one(".is-current").getAttribute("aria-label"), "ls nowhere, failed with exit status 2, 1 line of output");
});

test("a chosen block has no edge where the screen cuts it off", async (t) => {
  const rows = Array.from({ length: 30 }, (_, row) => `${row}\r\n`).join("");
  const { press, replay, layer, page } = await open(t, prompt + command("true", "") + command("count", rows));
  press("Meta+ArrowUp");
  const cut = (): string[] => {
    layer.draw();
    return page.one(".is-current").getAttribute("class")?.split(" ").filter((name) => name.startsWith("is-cut")) ?? [];
  };
  assert.deepEqual(cut(), ["is-cut-below"]);
  replay.terminal.scrollLines(5);
  assert.deepEqual(cut(), ["is-cut-above", "is-cut-below"]);
  replay.terminal.scrollToBottom();
  assert.deepEqual(cut(), ["is-cut-above"]);
  press("ArrowUp");
  assert.deepEqual(cut(), []);
});

test("a choice stays on its blocks when tmux draws its screen again", async (t) => {
  const { steps, ...rest } = TMUX_RESIZED;
  const { press, replay, layer, page } = await open(t, "", { ...rest, steps: [] });
  const { terminal, sessionId } = replay;
  let drawnAgain = 0;
  let onScreen = 0;
  for (const [keys, output, to] of steps) {
    const redraws = typeof to === "object" && !output.includes("]133;C");
    if (redraws) press("Meta+ArrowUp", "Shift+ArrowUp");
    const before = redraws ? chosenBlocks(sessionId) : null;
    if (typeof to === "object") terminal.resize(to.cols, to.rows);
    if (keys !== "") noteUserInput(sessionId);
    await replay.feed(output);
    if (!before) continue;
    layer.draw();
    drawnAgain += 1;
    assert.equal(before.ids.length, 2);
    const entries = getBlockChromeView(sessionId, 0, 100_000)?.blocks ?? [];
    assert.deepEqual(chosenBlocks(sessionId), before);
    // Whichever is on screen is drawn over the row of its own command.
    const top = terminal.buffer.active.viewportY;
    for (const id of before.ids) {
      const entry = entries.find((block) => block.id === id);
      if (!entry || entry.promptLine < top) continue;
      const option = page.all(".is-chosen").find((el) => el.getAttribute("aria-posinset") === String((entry.place?.at ?? 0)));
      assert.ok(option, `${entry.commandText} is drawn`);
      const row = terminal.buffer.active.getLine(entry.promptLine)?.translateToString(true) ?? "";
      assert.ok(row.endsWith(`% ${entry.commandText}`), row);
      onScreen += 1;
    }
    endChoice(sessionId);
  }
  assert.ok(drawnAgain >= 3 && onScreen >= 3, `${drawnAgain} redraws, ${onScreen} on screen`);
});

test("a choice ends with the next command, with its block and with a full-screen program", async (t) => {
  for (const [what, stream] of [
    ["a command", start("date")],
    ["clear", "\x1b[H\x1b[2J\x1b[3J"],
    ["a program", "\x1b[?1049h"],
  ]) {
    const { press, chosen, replay, layer, page, box } = await open(t);
    press("Meta+ArrowUp");
    assert.ok(chosen());
    await replay.feed(stream);
    layer.draw();
    assert.equal(chosen(), null, what);
    // The keyboard is not left on a list that is gone.
    sameElement(page.activeElement, box);
    if (what === "a program") assert.equal(press("Meta+ArrowUp"), false);
  }
});

test("a press on a header chooses its block, with Shift all up to it", async (t) => {
  const { page, chosen, press } = await open(t);
  const header = (line: string): FakeElement => {
    const found = page
      .all(".tethra-block-chrome-group")
      .find((el) => el.textContent.includes(line) && el.getAttribute("data-entry") === "command");
    assert.ok(found, line);
    return found;
  };
  header("seq 3").click();
  assert.deepEqual(chosen(), { ids: ["seq 3"], at: "seq 3" });
  assert.ok(page.activeElement.matches(".tethra-block-list"));
  page.fire(header("printf foo"), "click", { shiftKey: true });
  assert.deepEqual(chosen(), { ids: ["seq 3", "ls nowhere", "printf foo"], at: "printf foo" });
  press("Escape");
  // A press in the text of the terminal leaves the blocks.
  header("seq 3").click();
  const screen = new FakeElement(page, "div");
  screen.setAttribute("class", "xterm-screen");
  page.surface.insertBefore(screen, null);
  page.fire(screen, "pointerdown", { button: 2 });
  assert.ok(chosen());
  page.fire(screen, "pointerdown");
  assert.equal(chosen(), null);
});

test("the menu opens from the keyboard at the block, and for several it has what several can do", async (t) => {
  const { press, page } = await open(t);
  let menu: BlockMenuRequest | null = null;
  setBlockMenuListener((request) => (menu = request));
  t.after(() => setBlockMenuListener(null));
  const labels = (): string[] | undefined => menu?.several?.items.map((item) => item.label);
  press("Meta+ArrowUp");
  assert.ok(press("Shift+F10"));
  assert.equal(menu!.block.commandText, "printf foo");
  assert.equal(labels(), undefined);
  page.focus(null);
  menu!.returnFocus?.();
  assert.ok(page.activeElement.matches(".tethra-block-list"));

  press("Shift+ArrowUp", "Shift+F10");
  assert.deepEqual(labels(), ["Copy 2 commands", "Copy 2 outputs", "Copy 2 blocks"]);
  // Of a block that is not among them the menu is its own, and it is chosen.
  const other = page
    .all(".tethra-block-chrome-group")
    .find((el) => el.textContent.includes("seq 3")) as FakeElement;
  assert.ok(page.fire(other, "contextmenu", { clientX: 5, clientY: 6 }).prevented);
  assert.equal(menu!.block.commandText, "seq 3");
  assert.equal(labels(), undefined);
});

test("the menu of several blocks copies those it was opened for, whatever started since", async (t) => {
  const { press, replay } = await open(t);
  let menu: BlockMenuRequest | null = null;
  setBlockMenuListener((request) => (menu = request));
  t.after(() => setBlockMenuListener(null));
  press("Meta+ArrowUp", "Shift+ArrowUp", "Shift+F10");
  const { several } = menu! as BlockMenuRequest;
  await replay.feed(start("sleep 5"));
  // The command that started ended the choice.
  assert.equal(chosenBlocks(replay.sessionId), null);
  assert.equal(await copyChosen(replay.sessionId, "copyCommand"), false);
  assert.equal(await copyBlocks(replay.sessionId, several!.ids, "copyCommand"), true);
  await settled();
  assert.deepEqual(copied, ["ls nowhere\nprintf foo"]);
});

test("Tab goes to the buttons of the chosen block, the arrows along them, and Tab to the prompt", async (t) => {
  const { press, page, box, inserted } = await open(t);
  press("Meta+ArrowUp", "ArrowUp");
  // The pointer is at another block.
  page.fire(page.surface, "pointermove", { clientY: 101 + 8 + ROW });
  const on = (): string | null => page.activeElement.getAttribute("data-tool");
  press("Tab");
  assert.equal(on(), "copyCommand");
  assert.match(page.one(".tethra-block-tools").getAttribute("aria-label") ?? "", /ls nowhere/);
  assert.deepEqual(
    page.one(".tethra-block-tools").children.map((el) => el.getAttribute("tabindex")),
    ["0", "-1", "-1", "-1"],
  );
  press("ArrowRight", "ArrowRight");
  assert.equal(on(), "rerun");
  press("ArrowLeft", "ArrowLeft", "ArrowLeft");
  assert.equal(on(), "more");
  press("Escape");
  assert.ok(page.activeElement.matches(".tethra-block-list"));
  press("Tab", "Tab");
  sameElement(page.activeElement, box);
  assert.deepEqual(inserted, []);
});

test("the list for who hears it: one stop for Tab, every block by name", async (t) => {
  const { page, options, press, replay, layer } = await open(t);
  replay.terminal.resize(80, 40);
  layer.draw();
  assert.deepEqual(options(), [
    "echo one, finished, 1 line of output",
    "true, finished, no output",
    "seq 3, finished, 3 lines of output",
    "ls nowhere, failed with exit status 2, 1 line of output",
    "printf foo, finished, 1 line of output",
  ]);
  assert.deepEqual(
    page.all(".tethra-block-option").map((el) => `${el.getAttribute("aria-posinset")}/${el.getAttribute("aria-setsize")}`),
    ["1/5", "2/5", "3/5", "4/5", "5/5"],
  );
  const stops = (el: FakeElement): string[] => [
    ...(el.getAttribute("tabindex") === "0" || (el.tag === "button" && el.getAttribute("tabindex") === null)
      ? [el.toString()]
      : []),
    ...el.children.flatMap(stops),
  ];
  assert.deepEqual(stops(page.root), ["<div tethra-block-list>"]);
  // Nothing says the same a second time.
  for (const el of page.all(".tethra-block-overlay-header")) assert.equal(el.getAttribute("aria-hidden"), "true");
  // Tab from elsewhere on the page comes to the newest one.
  page.focus(null);
  page.one(".tethra-block-list").focus();
  assert.match(page.one(".is-current").getAttribute("aria-label") ?? "", /^printf foo/);
  press("Escape");

  // A command that failed is said, one that went well is seen.
  const said = (): string => page.one(".tethra-block-spoken").textContent;
  for (const [line, status, words] of [
    ["make", 2, "make. Failed with exit status 2"],
    ["true", 0, ""],
    ["make", 2, "make. Failed with exit status 2"],
  ] as const) {
    await replay.feed(start(line));
    layer.draw();
    assert.match(options().at(-1) ?? "", new RegExp(`^${line}, running$`));
    await replay.feed(`${mark("D", `;${status}`)}${prompt}`);
    layer.draw();
    assert.equal(said(), words);
  }
});

test("a command of which nothing is known can be chosen, and only its output copied", async (t) => {
  const plain = { ...SHELL_RECORDINGS.z24_failed_then_ok, key: "0".repeat(32) };
  const { press, options, replay, layer, inserted } = await open(t, "", plain);
  await replay.play();
  layer.draw();
  assert.ok(options().every((name) => name.startsWith("Command not known, ")), options().join("\n"));
  press("Meta+ArrowUp", "Enter");
  assert.deepEqual(inserted, []);
  assert.match(getNotices(replay.sessionId)[0].text, /did not say which command/);
  press("Shift+Meta+c");
  await settled();
  assert.deepEqual(copied, []);
  endChoice(replay.sessionId);
});

test("a step goes past a block that is drawn nowhere", async (t) => {
  // `clear` wiped the row its own command was typed on.
  const wiped = command("clear; ls", "\x1b[H\x1b[2Ja\r\nb\r\n");
  const { press, chosen } = await open(t, prompt + command("echo one", "one\r\n") + wiped);
  assert.equal(press("Meta+ArrowUp"), false);
  assert.equal(chosen(), null);
  const { press: next, chosen: now, replay, layer } = await open(t, prompt + wiped + command("seq 2", "1\r\n2\r\n"));
  next("Meta+ArrowUp");
  assert.equal(now()?.at, "seq 2");
  next("ArrowUp");
  assert.equal(now()?.at, "seq 2");
  // One that clears the screen while it runs keeps the keyboard where it is.
  await replay.feed(start("clear; make") + "\x1b[H\x1b[2Jbuilding\r\n");
  layer.draw();
  assert.equal(next("Meta+ArrowUp"), false);
});

test("blocks that are turned off take no key", async (t) => {
  const { press, chosen, box, page } = await open(t);
  setTerminalBlocksUi(false);
  t.after(() => setTerminalBlocksUi(true));
  assert.equal(press("Meta+ArrowUp"), false);
  assert.equal(chosen(), null);
  sameElement(page.activeElement, box);
});

test("a command that was drawn while it ran says what it printed once it ended", async (t) => {
  const { options, replay, layer } = await open(t, prompt);
  for (const [line, output, said] of [
    ["sleep 1", "", "no output"],
    ["printf foo", "foo", "1 line of output"],
  ]) {
    await replay.feed(start(line) + output);
    layer.draw();
    assert.equal(options().at(-1), `${line}, running`);
    await replay.feed(`${mark("D", ";0")}\r\n${prompt}`);
    layer.draw();
    assert.equal(options().at(-1), `${line}, finished, ${said}`);
  }
});

test("many empty lines in an output do not hold up copying it", async (t) => {
  const { replay } = await open(t, "");
  replay.terminal.options.scrollback = 100_000;
  await replay.feed(prompt + command("a", `${"\r\n".repeat(50_000)}x\r\n\r\n`) + command("b", ""));
  const ids = ["block-1", "block-2"];
  const since = performance.now();
  const { text } = getBlocksText(replay.sessionId, ids, "both");
  assert.equal(text, `a\n${"\n".repeat(50_000)}x\n\nb`);
  assert.ok(performance.now() - since < 700, `${performance.now() - since} ms`);
});

test("blocks behind the home view or another tab do not keep the keyboard", async (t) => {
  const desk = await open(t);
  const { press, layer, page } = desk;
  assert.equal(layer.letGoUnseen(), false);
  for (const way of [["Meta+ArrowUp"], ["Meta+ArrowUp", "Tab"]]) {
    press(...way);
    assert.equal(layer.letGoUnseen(), false);
    desk.seen = false;
    assert.ok(layer.letGoUnseen(), way.join());
    sameElement(page.activeElement, page.body);
    assert.equal(layer.letGoUnseen(), false);
    desk.seen = true;
    desk.box.focus();
  }
});

test("a key that inserted a command is not typed at the prompt while it is held", async (t) => {
  const { press, inserted, page, box } = await open(t);
  press("Meta+ArrowUp", "Enter");
  sameElement(page.activeElement, box);
  let stopped = 0;
  const still = { ...keyOf("Repeat+Enter"), target: box, preventDefault() {}, stopImmediatePropagation: () => (stopped += 1) };
  pressFocusedButton(still as unknown as KeyboardEvent);
  assert.equal(stopped, 1);
  // Pressed anew it is the prompt's.
  pressFocusedButton({ ...still, repeat: false } as unknown as KeyboardEvent);
  pressFocusedButton(still as unknown as KeyboardEvent);
  assert.equal(stopped, 1);
  assert.deepEqual(inserted, ["printf foo"]);
});

test("the places in the list have no gap, whatever blocks have gone", async (t) => {
  let seed = 7;
  const any = (n: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  let most = 0;
  for (let session = 0; session < 25; session += 1) {
    const { replay } = await open(t, prompt, { ...EMPTY, cols: 20 + any(60), rows: 5 + any(10) });
    replay.terminal.options.scrollback = [0, 10, 60, 1000][any(4)];
    for (let turn = 0; turn < 40; turn += 1) {
      const what = [
        command(`run ${turn}`, "out\r\n".repeat(any(9)), any(2)),
        start(`left ${turn}`) + prompt,
        "\x1b[H\x1b[2J\x1b[3J",
        "\x1b[H\x1b[2J",
        `\r\n${prompt}`,
        `typed^C\r\n${prompt}`,
        `\x1b[H${"z\r\n".repeat(any(5))}`,
      ];
      const next = any(what.length + 2);
      if (next < what.length) await replay.feed(what[next]);
      else if (next === what.length) replay.terminal.resize(15 + any(70), 4 + any(12));
      else replay.terminal.clear();
      const { blocks } = getBlockChromeView(replay.sessionId, -1e9, 1e9)!;
      const listed = blocks.filter((block) => block.place);
      most = Math.max(most, listed.length);
      assert.deepEqual(
        listed.map(({ place }) => `${place!.at}/${place!.of}`),
        listed.map((_, at) => `${at + 1}/${listed.length}`),
        `session ${session}, turn ${turn}`,
      );
    }
  }
  assert.ok(most > 3, String(most));
});
