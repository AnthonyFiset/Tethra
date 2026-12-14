// Links in a terminal: what the pointer is told about one, which click follows
// it, and what becomes of its target. The links are found in the buffer of the
// real xterm.js.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { resetPref, setPref } from "../../lib/prefs";
import {
  answerLinkQuestion,
  cancelLinkQuestion,
  copyLinkAddress,
  findNearbyLink,
  getHoveredLink,
  getLinkQuestion,
  isLinkKey,
  linkActions,
  openTerminalLink,
  subscribeLinkQuestions,
} from "../links";
import { getNotices } from "../notices";
import { disposeTerminal } from "../registry";
import { ESC, advance, openSession, output, settled, type Session } from "./ptySession";
import { openPointer, type MouseFields, type Pointer } from "./xtermPointer";

/** What the mock backend was asked to open, and what is on its clipboard. */
let opened: string[] = [];
let browserFails = false;
let clipboard: string[] = [];
let clipboardFails = false;

const page = globalThis as unknown as { open(url: string): void };
page.open = (url) => {
  if (browserFails) throw new Error("no browser");
  opened.push(url);
};
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: (text: string) => {
      if (clipboardFails) return Promise.reject(new Error("no clipboard"));
      clipboard.push(text);
      return Promise.resolve();
    },
  },
});

const CMD: MouseFields = { metaKey: true };
const hyperlink = (target: string, text: string): string => `${ESC}]8;;${target}${ESC}\\${text}${ESC}]8;;${ESC}\\`;

interface Screen extends Session {
  pointer: Pointer;
}

async function open(t: TestContext, text: string): Promise<Screen> {
  const session = await openSession(t);
  const pointer = openPointer(t, session.terminal);
  opened = [];
  clipboard = [];
  t.after(() => {
    browserFails = false;
    clipboardFails = false;
    resetPref("linkOpen");
  });
  await output(t, session.terminal, text);
  return { ...session, pointer };
}

/** Everything a program has been told, as one string. */
const told = (session: Session): string => session.log.map((write) => write[1] ?? "").join("");

/** What the notices of a session say. */
const said = (session: Session): string[] => getNotices(session.sessionId).map((notice) => notice.text);

test("the tooltip names the whole of an address that wraps over three rows, from any of them", async (t) => {
  const session = await open(t, "");
  const { terminal, pointer } = session;
  const path = `/${"a".repeat(terminal.cols)}/${"b".repeat(terminal.cols)}`;
  await output(t, terminal, `see https://example.com${path} there`);
  for (const row of [1, 2, 3]) {
    pointer.move(10, row);
    await advance(t, 350);
    const [host, rest, hint] = pointer.tooltip() ?? [];
    assert.equal(host, "example.com", `row ${row}`);
    assert.equal(rest.slice(0, 20), path.slice(0, 20));
    assert.equal(hint, "⌘ click to open");
    pointer.click(CMD);
    assert.deepEqual(opened.splice(0), [`https://example.com${path}`]);
    pointer.leave();
    await settled();
  }
});

test("the tooltip stands under the pointer's row, its text where the link begins there", async (t) => {
  const session = await open(t, "");
  const { terminal, pointer } = session;
  await output(t, terminal, `\n\nsee https://example.com/${"a".repeat(terminal.cols)} there`);
  pointer.move(10, 3);
  await advance(t, 350);
  // Cells are 8 by 16 pixels, the first one at 100, 50.
  assert.deepEqual(pointer.place(), { left: `${100 + 4 * 8 - 9}px`, top: `${50 + 3 * 16 + 6}px` });
  pointer.leave();
  await settled();
  pointer.move(10, 4);
  await advance(t, 350);
  assert.deepEqual(pointer.place(), { left: `${100 - 9}px`, top: `${50 + 4 * 16 + 6}px` });
});

test("the tooltip comes after a moment and goes with the pointer", async (t) => {
  const { pointer } = await open(t, "go to https://example.com/x now");
  pointer.move(10, 1);
  await advance(t, 349);
  assert.equal(pointer.tooltip(), undefined);
  await advance(t, 1);
  assert.deepEqual(pointer.tooltip(), ["example.com", "/x", "⌘ click to open"]);
  pointer.move(28, 1);
  await settled();
  assert.equal(pointer.tooltip(), undefined);
  assert.equal(pointer.listening(), 0, "nothing is listened to without a link under the pointer");

  // Gone before it was due.
  pointer.move(10, 1);
  await advance(t, 200);
  pointer.move(1, 1);
  await advance(t, 400);
  assert.equal(pointer.tooltip(), undefined);
});

test("a key, the wheel, a press and another window take the tooltip away until the link is left", async (t) => {
  const { pointer } = await open(t, "go to https://example.com/x now");
  const ways: Array<[string, () => void]> = [
    ["a key", () => pointer.key("keydown", "a")],
    ["the wheel", () => pointer.wheel()],
    ["the right button", () => pointer.press({ button: 2 })],
    ["another window", () => pointer.blur()],
  ];
  for (const [name, go] of ways) {
    pointer.move(10, 1);
    await advance(t, 350);
    assert.ok(pointer.tooltip(), name);
    go();
    assert.equal(pointer.tooltip(), undefined, name);
    pointer.move(12, 1);
    await advance(t, 400);
    assert.equal(pointer.tooltip(), undefined, `${name}: not again for the same link`);
    pointer.leave();
    await settled();
  }

  // The key that opens the link is pressed with the tooltip in view. The end
  // of a key that went down before says nothing about the link either.
  pointer.move(10, 1);
  await advance(t, 350);
  pointer.key("keyup", "Enter");
  pointer.key("keydown", "Meta", CMD);
  assert.ok(pointer.tooltip());
});

test("a row that is drawn again keeps its tooltip, and output that moves under the pointer brings none", async (t) => {
  const { sessionId, terminal, pointer } = await open(t, "\r\n".repeat(60));
  await output(t, terminal, "https://first.test/\r\nhttps://second.test/ \r\n");
  const row = terminal.rows - 2;
  pointer.move(5, row);
  await advance(t, 350);
  assert.equal(pointer.tooltip()?.[0], "first.test");
  pointer.redraw();
  await settled();
  assert.equal(pointer.tooltip()?.[0], "first.test", "the same link in the same place");

  // One more line: the second address is now where the first one was.
  await output(t, terminal, "more\r\n");
  pointer.redraw();
  await settled();
  assert.equal(pointer.tooltip(), undefined);
  assert.equal(getHoveredLink(sessionId)?.target, "https://second.test/");
  await advance(t, 1000);
  assert.equal(pointer.tooltip(), undefined, "nobody has moved the mouse");
  pointer.key("keydown", "a");
  pointer.move(6, row);
  await advance(t, 350);
  assert.equal(pointer.tooltip()?.[0], "second.test", "now somebody has, whatever was typed before");
});

test("a tooltip goes when its link scrolls on, also when the pointer is still on that link", async (t) => {
  const { terminal, pointer } = await open(t, "\r\n".repeat(60));
  await output(t, terminal, `https://example.com/${"a".repeat(5 * terminal.cols)}\r\n`);
  pointer.move(5, terminal.rows - 3);
  await advance(t, 350);
  assert.ok(pointer.tooltip());
  terminal.scrollLines(-1);
  pointer.redraw();
  await settled();
  assert.equal(pointer.tooltip(), undefined, "it named another row");
  pointer.move(6, terminal.rows - 3);
  await advance(t, 350);
  assert.ok(pointer.tooltip());
});

test("a drag that comes over a link brings no tooltip, nor does the end of it", async (t) => {
  const { pointer } = await open(t, "go to https://example.com/x now");
  pointer.move(10, 1, { buttons: 1 });
  await advance(t, 1000);
  assert.equal(pointer.tooltip(), undefined);
  pointer.release();
  pointer.move(11, 1);
  await advance(t, 1000);
  assert.equal(pointer.tooltip(), undefined, "the selection has just been made there");
  pointer.leave();
  await settled();
  pointer.move(10, 1);
  await advance(t, 350);
  assert.equal(pointer.tooltip()?.[0], "example.com");
});

test("Cmd+click opens the address once, and neither a selection nor the program sees the click", async (t) => {
  const session = await open(t, `${ESC}[?1000h${ESC}[?1006hgo to https://EXAMPLE.com/a_(b). now`);
  const { pointer } = session;
  pointer.move(10, 1);
  assert.deepEqual(pointer.press(CMD), { prevented: true, stopped: true });
  assert.deepEqual(opened, [], "not before the button comes up");
  assert.deepEqual(pointer.release(CMD), { prevented: true, stopped: true });
  assert.deepEqual(opened, ["https://example.com/a_(b)"], "as the URL parser writes it");
  assert.equal(told(session), "");

  // A plain click is the program's, as it always was.
  assert.deepEqual(pointer.press(), { prevented: false, stopped: false });
  assert.deepEqual(pointer.release(), { prevented: false, stopped: false });
  assert.equal(told(session), `${ESC}[<0;10;1M${ESC}[<0;10;1m`);
  assert.equal(opened.length, 1);

  // Beside the link Cmd+click is nobody's but xterm's.
  pointer.move(2, 1);
  await settled(); // as between any two events of a page
  assert.deepEqual(pointer.press(CMD), { prevented: false, stopped: false });
  pointer.release(CMD);
  assert.equal(opened.length, 1);
});

test("a press that ends elsewhere, with another button or with another key opens nothing", async (t) => {
  const { pointer } = await open(t, "https://first.test/ https://second.test/");
  const onFirst = (): void => pointer.move(5, 1);

  onFirst();
  pointer.press(CMD);
  pointer.move(25, 1, CMD); // the second link
  assert.equal(pointer.release(CMD).stopped, true, "xterm has not seen the press");
  onFirst();
  pointer.press(CMD);
  assert.equal(pointer.release({ ...CMD, outside: true }).stopped, false, "the rest of the page is left alone");
  onFirst();
  pointer.press();
  pointer.release(CMD); // the key came after the button
  for (const fields of [{ button: 1 }, { button: 2 }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }]) {
    onFirst();
    assert.equal(pointer.press({ ...CMD, ...fields }).stopped, false, JSON.stringify(fields));
    pointer.release({ ...CMD, ...fields });
  }
  onFirst();
  pointer.click({ ctrlKey: true }); // on a Mac, the context menu
  onFirst();
  pointer.press(CMD);
  pointer.release({ ...CMD, button: 2 }); // not the button that went down on the link
  assert.deepEqual(opened, []);
  pointer.release(CMD);
  assert.deepEqual(opened.splice(0), ["https://first.test/"]);

  onFirst();
  pointer.press(CMD);
  pointer.press(CMD); // the first release was lost
  pointer.release(CMD);
  assert.deepEqual(opened, ["https://first.test/"], "once");
});

test("a double click opens the link once", async (t) => {
  const { pointer } = await open(t, "https://example.com/");
  pointer.move(5, 1);
  pointer.click(CMD);
  assert.equal(pointer.press({ ...CMD, detail: 2 }).stopped, true, "nor does it select a word");
  pointer.release({ ...CMD, detail: 2 });
  assert.deepEqual(opened, ["https://example.com/"]);
});

test("the pointer is a hand only while a click would open the link", async (t) => {
  const { terminal, pointer } = await open(t, `https://example.com/ ${hyperlink("https://other.test/", "here")}`);
  for (const column of [5, 23]) {
    pointer.move(column, 1);
    assert.equal(pointer.hand(), false, "a plain click selects or goes to the program");
    pointer.key("keydown", "Meta", CMD);
    assert.equal(pointer.hand(), true);
    pointer.redraw();
    assert.equal(pointer.hand(), true, "also when the row was drawn again");
    pointer.key("keyup", "Meta");
    pointer.redraw();
    assert.equal(pointer.hand(), false);
    pointer.move(column + 1, 1, CMD);
    assert.equal(pointer.hand(), true, "the key was pressed while another window was in use");
    pointer.blur();
    assert.equal(pointer.hand(), false);
    pointer.leave();
    await settled();
  }
  setPref("linkOpen", "click");
  pointer.move(5, 1);
  assert.equal(pointer.hand(), true);
  pointer.leave();
  await settled();
  await output(t, terminal, `${ESC}[?1000h`);
  pointer.move(5, 1);
  assert.equal(pointer.hand(), false, "the click is the program's");
});

test("with linkOpen at click a plain click opens, unless it belongs to a selection or to the program", async (t) => {
  const session = await open(t, "https://example.com/");
  const { terminal, pointer } = session;
  let selected = false;
  terminal.hasSelection = () => selected;

  pointer.move(5, 1);
  pointer.click();
  assert.deepEqual(opened, [], "not until the user has asked for it");

  setPref("linkOpen", "click");
  pointer.move(6, 1);
  await advance(t, 350);
  pointer.click();
  assert.deepEqual(opened.splice(0), ["https://example.com/"]);
  pointer.click({ detail: 2 });
  pointer.click({ button: 1 });
  pointer.click({ button: 2 });
  pointer.click({ ctrlKey: true });
  pointer.click({ shiftKey: true });
  assert.deepEqual(opened, []);

  pointer.press();
  selected = true; // dragged along the address
  pointer.release();
  pointer.press();
  selected = false; // this click has ended the selection
  pointer.release();
  assert.deepEqual(opened, []);
  pointer.click();
  assert.deepEqual(opened.splice(0), ["https://example.com/"]);
  pointer.click(CMD);
  assert.deepEqual(opened.splice(0), ["https://example.com/"], "Cmd+click does as well, and once");

  await output(t, terminal, `${ESC}[?1000h${ESC}[?1006h`);
  session.log.length = 0;
  pointer.click();
  assert.deepEqual(opened, []);
  assert.equal(told(session), `${ESC}[<0;6;1M${ESC}[<0;6;1m`);
  pointer.click(CMD);
  assert.deepEqual(opened, ["https://example.com/"]);
});

test("the hint names the click that opens the link now", async (t) => {
  const { terminal, pointer } = await open(t, "https://example.com/");
  const hint = async (): Promise<string | undefined> => {
    pointer.move(5, 1);
    await advance(t, 350);
    const last = pointer.tooltip()?.at(-1);
    pointer.leave();
    await settled();
    return last;
  };
  assert.equal(await hint(), "⌘ click to open");
  setPref("linkOpen", "click");
  assert.equal(await hint(), "Click to open");
  await output(t, terminal, `${ESC}[?1003h`);
  assert.equal(await hint(), "⌘ click to open");
});

test("away from a Mac the key is Ctrl", async (t) => {
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Linux x86_64" });
  t.after(() => {
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else Reflect.deleteProperty(navigator, "platform");
  });
  const { pointer } = await open(t, "https://example.com/");
  pointer.move(5, 1);
  await advance(t, 350);
  assert.equal(pointer.tooltip()?.at(-1), "Ctrl+click to open");
  pointer.click(CMD);
  pointer.click({ ...CMD, ctrlKey: true });
  assert.deepEqual(opened, []);
  pointer.click({ ctrlKey: true });
  assert.deepEqual(opened, ["https://example.com/"]);
});

test("a hyperlink leads to its target, and one whose text shows another host says so and asks", async (t) => {
  const { pointer, sessionId } = await open(
    t,
    `${hyperlink("https://other.test/x", "click here")}\r\n${hyperlink("https://other.test/x", "https://example.com/login")}`,
  );
  pointer.move(3, 1);
  await advance(t, 350);
  assert.deepEqual(pointer.tooltip(), ["other.test", "/x", "⌘ click to open"]);
  pointer.click(CMD);
  assert.deepEqual(opened.splice(0), ["https://other.test/x"]);

  pointer.move(3, 2);
  await advance(t, 350);
  assert.deepEqual(pointer.tooltip(), [
    "other.test",
    "/x",
    "The text shows example.com, but the link goes to other.test.",
    "⌘ click to open",
  ]);
  // Whoever is quicker than the tooltip is asked, with the target and not the text.
  pointer.move(3, 1);
  pointer.move(3, 2);
  pointer.click(CMD);
  await settled();
  assert.deepEqual(opened, [], "not before a yes");
  const question = getLinkQuestion(sessionId);
  assert.deepEqual([question?.target.host, question?.shownHost], ["other.test", "example.com"]);
  answerLinkQuestion(sessionId, question!.id, true);
  await settled();
  assert.deepEqual(opened, ["https://other.test/x"]);
});

test("a hyperlink to a file or to another scheme is copied and not opened", async (t) => {
  const session = await open(
    t,
    `${hyperlink("file:///etc/passwd", "one")} ${hyperlink("vscode://file/x", "two")}`,
  );
  const { pointer } = session;
  pointer.move(2, 1);
  await advance(t, 350);
  assert.deepEqual(pointer.tooltip(), ["file:///etc/passwd", "Not a web link. ⌘ click copies the address."]);
  pointer.click(CMD);
  await settled();
  assert.deepEqual(clipboard, ["file:///etc/passwd"]);
  assert.deepEqual(said(session), ["Tethra opens web links only. The address was copied."]);

  clipboardFails = true;
  pointer.move(6, 1);
  pointer.click(CMD);
  await settled();
  assert.deepEqual(said(session), ["Tethra opens web links only, and the address could not be copied."]);
  assert.deepEqual(opened, []);
});

test("an address that signs in opens only after a yes to that very question", async (t) => {
  const session = await open(t, "https://anna@example.com/a https://bert@example.com/b");
  const { sessionId, pointer } = session;
  let changes = 0;
  t.after(subscribeLinkQuestions(() => (changes += 1)));
  const ask = async (column: number): Promise<number> => {
    pointer.move(column, 1);
    pointer.click(CMD);
    await settled();
    const question = getLinkQuestion(sessionId);
    assert.ok(question);
    return question.id;
  };

  const first = await ask(5);
  assert.equal(getLinkQuestion(sessionId)?.target.user, "anna");
  assert.equal(changes, 1);
  assert.deepEqual(opened, []);
  answerLinkQuestion(sessionId, first, false);
  await settled();
  assert.equal(getLinkQuestion(sessionId), undefined);
  assert.equal(changes, 2);

  // The user has gone on to the other link: a late answer is not for it.
  const replaced = await ask(5);
  const second = await ask(35);
  assert.equal(getLinkQuestion(sessionId)?.target.user, "bert");
  answerLinkQuestion(sessionId, replaced, true);
  await settled();
  assert.deepEqual(opened, []);
  assert.equal(getLinkQuestion(sessionId)?.id, second);
  answerLinkQuestion(sessionId, second, true);
  await settled();
  assert.deepEqual(opened, ["https://bert@example.com/b"]);

  await ask(5);
  cancelLinkQuestion(sessionId);
  await ask(5);
  disposeTerminal(sessionId);
  await settled();
  assert.equal(getLinkQuestion(sessionId), undefined, "the terminal is gone");
  assert.equal(opened.length, 1);
});

test("when the browser cannot be started the user is told and can copy the address", async (t) => {
  const session = await open(t, "https://example.com/x");
  browserFails = true;
  session.pointer.move(5, 1);
  session.pointer.click(CMD);
  await settled();
  const [notice] = getNotices(session.sessionId);
  assert.equal(notice.text, "The link could not be opened in the browser.");
  assert.equal(notice.action?.label, "Copy address");
  notice.action?.run();
  await settled();
  assert.deepEqual(clipboard, ["https://example.com/x"]);
});

test("the link under the pointer can be asked for, and its address copied", async (t) => {
  const session = await open(t, `https://EXAMPLE.com ${hyperlink("ssh://host/", "there")}`);
  const { sessionId, pointer } = session;
  assert.equal(getHoveredLink(sessionId), undefined);
  pointer.move(5, 1);
  const address = getHoveredLink(sessionId);
  assert.equal(address?.source, "detected");
  assert.equal(address?.verdict.kind, "open");
  pointer.move(22, 1);
  const other = getHoveredLink(sessionId);
  assert.deepEqual([other?.source, other?.target, other?.verdict.kind], ["osc8", "ssh://host/", "copyOnly"]);
  assert.ok(address && other);
  await copyLinkAddress(address, sessionId);
  await copyLinkAddress(other, sessionId);
  assert.deepEqual(clipboard.splice(0), ["https://example.com/", "ssh://host/"]);

  // The same from a menu, which offers to open web addresses only. The user
  // has asked for it there, so it needs no key.
  linkActions(address, sessionId).openLink?.();
  assert.deepEqual(opened, ["https://example.com/"]);
  assert.equal(linkActions(other, sessionId).openLink, undefined);
  for (const link of [address, other]) linkActions(link, sessionId).copyLink();
  await settled();
  assert.deepEqual(clipboard, ["https://example.com/", "ssh://host/"]);
  assert.deepEqual(said(session), []);
  clipboardFails = true;
  linkActions(address, sessionId).copyLink();
  await settled();
  assert.deepEqual(said(session), ["The address could not be copied."]);

  // A menu opened beside the link is not about it.
  pointer.leave();
  await settled();
  assert.equal(getHoveredLink(sessionId), undefined);
  assert.equal(pointer.listening(), 0);

  pointer.move(5, 1);
  pointer.press(CMD);
  disposeTerminal(sessionId);
  assert.equal(getHoveredLink(sessionId), undefined);
  assert.equal(pointer.listening(), 0);
});

test("the rules are the same for a link that another engine found", async () => {
  // No terminal of this name exists here: the native engine draws it.
  const sessionId = "links-native";
  opened = [];
  clipboard = [];
  openTerminalLink("HTTPS://Example.com/x", { sessionId, source: "osc8" });
  assert.deepEqual(opened.splice(0), ["https://example.com/x"]);
  openTerminalLink("file:///etc/passwd", { sessionId, source: "detected" });
  openTerminalLink("https://anna@example.com/", { sessionId });
  openTerminalLink("https://example.com/plain", { sessionId, modifier: false });
  await settled();
  assert.deepEqual(clipboard, ["file:///etc/passwd"]);
  assert.deepEqual(opened, []);
  assert.equal(getLinkQuestion(sessionId)?.target.url, "https://anna@example.com/");
  cancelLinkQuestion(sessionId);
  setPref("linkOpen", "click");
  openTerminalLink("https://example.com/plain", { sessionId, modifier: false });
  resetPref("linkOpen");
  assert.deepEqual(opened, ["https://example.com/plain"]);
});

// ------------------------------------------------------------ the keyboard

/** The target of the link a key would offer. */
const nearby = async (session: Session): Promise<string | undefined> =>
  (await findNearbyLink(session.sessionId))?.link.target;

test("without a pointer, the link nearest to the cursor is offered, the one above it first", async (t) => {
  const session = await open(t, "https://a.example/ x https://b.example/ tail\r\nplain\r\n$ ");
  assert.equal(await nearby(session), "https://a.example/");
  await output(t, session.terminal, `\r\nhttps://below.example/${ESC}[A\r${ESC}[40C`);
  assert.equal(await nearby(session), "https://below.example/", "one row away beats two");
  await output(t, session.terminal, `${ESC}[A\r${ESC}[40C`);
  assert.equal(await nearby(session), "https://b.example/", "as near as the one below: the upper one, at the cursor's column");
});

test("the link nearest to a selection is offered, and only what is on screen", async (t) => {
  const session = await open(t, "https://one.example/\r\n\r\n\r\nhttps://two.example/\r\n$ ");
  assert.equal(await nearby(session), "https://two.example/");
  // xterm selects nothing without a DOM.
  let selection: { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  session.terminal.getSelectionPosition = () => selection;
  selection = { start: { x: 0, y: 1 }, end: { x: 3, y: 1 } };
  assert.equal(await nearby(session), "https://one.example/");
  selection = undefined;
  await output(t, session.terminal, "\r\n".repeat(session.terminal.rows + 5));
  assert.equal(await nearby(session), undefined);
  session.terminal.scrollToTop();
  assert.equal(await nearby(session), "https://two.example/", "scrolled back, from the bottom of the screen");
});

test("a hyperlink found without a pointer says where it leads, and follows the same rules", async (t) => {
  const session = await open(t, `see ${hyperlink("https://evil.example/x", "https://good.example/")} now`);
  const near = await findNearbyLink(session.sessionId);
  assert.ok(near);
  assert.deepEqual([near.row, near.column, near.link.source], [0, 4, "osc8"]);
  assert.deepEqual(near.about.map(({ kind }) => kind), ["host", "rest", "warning"]);
  assert.equal(near.about[0].text, "evil.example");
  linkActions(near.link, session.sessionId).openLink?.();
  await settled();
  assert.deepEqual(opened, []);
  answerLinkQuestion(session.sessionId, getLinkQuestion(session.sessionId)!.id, true);
  await settled();
  assert.deepEqual(opened, ["https://evil.example/x"]);

  await output(t, session.terminal, `\r\n${hyperlink("file:///etc/passwd", "a file")}`);
  const file = await findNearbyLink(session.sessionId);
  assert.ok(file);
  assert.equal(linkActions(file.link, session.sessionId).openLink, undefined, "copied, never opened");
});

test("the key for a link is the letter O of the layout, with Shift and one modifier", () => {
  const mac = /mac/i.test(navigator.platform);
  const press = (key: string, code: string, more = {}): boolean =>
    isLinkKey({ key, code, shiftKey: true, altKey: false, metaKey: mac, ctrlKey: !mac, ...more } as KeyboardEvent);
  assert.equal(press("O", "KeyO"), true);
  assert.equal(press("o", "KeyO"), true);
  // On a Dvorak keyboard O is where S is, and R is where O is.
  assert.equal(press("O", "KeyS"), true);
  assert.equal(press("R", "KeyO"), false);
  assert.equal(press("\u0429", "KeyO"), true, "a Cyrillic layout");
  assert.equal(press("O", "KeyO", { shiftKey: false }), false);
  assert.equal(press("O", "KeyO", { altKey: true }), false);
  assert.equal(press("O", "KeyO", { metaKey: true, ctrlKey: true }), false);
});
