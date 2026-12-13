// File paths in the output of a local terminal: which become links, what they
// look like with and without the key, what opens them, and how often the file
// system is asked.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { mockFileCalls, mockFiles } from "../../lib/ipc.mock";
import { resetPref, setPref } from "../../lib/prefs";
import { learnEditors, refreshEditors } from "../fileLinks";
import { findNearbyLink, getHoveredLink, linkActions } from "../links";
import { getNotices } from "../notices";
import { deliverPlace } from "../registry";
import { setSessionHome, setSessionLocal } from "../sessionPlace";
import { advance, openSession, output, settled, type Session } from "./ptySession";
import { openPointer, type MouseFields, type Pointer } from "./xtermPointer";

const CMD: MouseFields = { metaKey: true };
const { asked, opened } = mockFileCalls;

interface Screen extends Session {
  pointer: Pointer;
}

/** A local tab in /w, which holds these files. */
async function open(t: TestContext, text: string, { local = true, signed = true } = {}): Promise<Screen> {
  await learnEditors();
  mockFiles.clear();
  for (const path of ["/w/src/app.ts", "/w/b.txt", "/w/x.html", "/Users/me/notes.md"]) mockFiles.set(path, false);
  mockFiles.set("/w/src", true);
  const session = await openSession(t);
  setSessionLocal(session.sessionId, local);
  setSessionHome(session.sessionId, ["/Users/me"]);
  deliverPlace(session.sessionId, { kind: "cwd", host: "", path: "/w", verified: signed });
  const pointer = openPointer(t, session.terminal);
  asked.length = 0;
  opened.length = 0;
  t.after(() => resetPref("fileEditor"));
  await output(t, session.terminal, text);
  return { ...session, pointer };
}

test("with the key held a path is underlined, says which file it is, and a click opens it", async (t) => {
  const { pointer, log } = await open(t, "src/app.ts:12:5 - error TS2304");
  pointer.move(3, 1);
  await advance(t, 400);
  assert.deepEqual([pointer.underlined(), pointer.hand()], [false, false], "plain text until the key is held");
  assert.deepEqual(pointer.tooltip(), ["app.ts", "/w/src", "⌘ click to open in the text editor"]);
  pointer.key("keydown", "Meta", CMD);
  assert.deepEqual([pointer.underlined(), pointer.hand()], [true, true]);
  pointer.move(30, 1, CMD);
  await settled();
  assert.deepEqual([pointer.underlined(), pointer.hand()], [false, false], "beside it");
  pointer.move(3, 1, CMD);
  await settled();
  assert.deepEqual([pointer.underlined(), pointer.hand()], [true, true]);
  pointer.key("keyup", "Meta");
  assert.deepEqual([pointer.underlined(), pointer.hand()], [false, false]);
  pointer.click();
  assert.deepEqual(opened, [], "a plain click is the program's");
  pointer.click(CMD);
  assert.deepEqual(opened, [{ path: "/w/src/app.ts", editor: "textEditor", line: 12, column: 5 }]);
  assert.ok(log.every(([kind]) => kind !== "user"), "the program sees nothing of it");
});

test("a plain click never opens a file, whatever the choice for web addresses", async (t) => {
  const { pointer } = await open(t, "src/app.ts https://example.com/");
  setPref("linkOpen", "click");
  t.after(() => resetPref("linkOpen"));
  pointer.move(3, 1);
  await settled();
  assert.equal(pointer.hand(), false);
  pointer.click();
  assert.deepEqual(opened, []);
  pointer.move(3, 1, CMD);
  assert.deepEqual([pointer.underlined(), pointer.hand()], [true, true]);
});

test("what is not there is no link, and a line is asked about once and in one question", async (t) => {
  const { pointer } = await open(t, "src/none.ts src/app.ts and more words\r\n12 3.4 --- ...\r\nhttps://example.com/b.txt");
  pointer.move(3, 1, CMD);
  await advance(t, 400);
  assert.equal(pointer.tooltip(), undefined);
  for (let column = 1; column < 40; column++) pointer.move(column, 1, CMD);
  await settled();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].folder, "/w");
  pointer.move(3, 2, CMD);
  await settled();
  pointer.move(3, 1, CMD);
  await settled();
  assert.equal(asked.length, 1, "nothing on this line reads like a path");
  pointer.move(22, 3, CMD);
  await advance(t, 400);
  assert.equal(pointer.tooltip()?.[0], "example.com", "an address keeps the path in it");
});

test("an answer about a line the pointer has left is dropped", async (t) => {
  // The pointer's stand-in fails when one arrives, as xterm would mix it up.
  const { pointer } = await open(t, "src/app.ts\r\nb.txt\r\nsrc");
  pointer.move(2, 1, CMD);
  pointer.move(2, 2, CMD);
  pointer.move(2, 3, CMD);
  await advance(t, 400);
  assert.deepEqual(pointer.tooltip(), ["src", "/w", "⌘ click to show in the Finder"]);
});

test("on a host no path is a link", async (t) => {
  const remote = await open(t, "src/app.ts /w/b.txt", { local: false });
  remote.pointer.move(3, 1, CMD);
  await settled();
  assert.deepEqual([asked.length, remote.pointer.underlined()], [0, false]);
  assert.equal(await findNearbyLink(remote.sessionId), undefined);
  assert.equal(asked.length, 0);
});

test("a path is never looked up in a folder that only a program has named", async (t) => {
  // Any program can print a report of a folder. Only a path that needs none is looked up.
  const unsigned = await open(t, "\r\nsrc/app.ts /w/b.txt", { signed: false });
  unsigned.pointer.move(3, 2, CMD);
  await settled();
  assert.equal(asked[0].folder, undefined);
  assert.equal(unsigned.pointer.underlined(), false);
  unsigned.pointer.move(14, 2, CMD);
  await settled();
  assert.equal(unsigned.pointer.underlined(), true);
});

test("a row that is drawn again keeps the tooltip, however long ago the files were asked about", async (t) => {
  const { pointer } = await open(t, "src/app.ts");
  pointer.move(3, 1, CMD);
  await advance(t, 400);
  const shown = pointer.tooltip();
  assert.equal(shown?.[0], "app.ts");
  for (const pause of [10, 3000]) {
    await advance(t, pause);
    pointer.redraw();
    assert.deepEqual(pointer.tooltip(), shown);
    await settled();
    assert.deepEqual(pointer.tooltip(), shown);
    assert.equal(pointer.underlined(), true);
  }
  assert.equal(asked.length, 1);
});

test("what a program prints under a pointer at rest brings no tooltip", async (t) => {
  const { pointer, terminal } = await open(t, "src/app.ts");
  pointer.move(3, 1);
  await settled();
  await output(t, terminal, "\rb.txt b.txt");
  pointer.redraw();
  await advance(t, 400);
  assert.equal(pointer.tooltip(), undefined);
  pointer.move(4, 1);
  await advance(t, 400);
  assert.equal(pointer.tooltip()?.[0], "b.txt", "until it moves");
});

test("the tooltip and the menu speak of the editor that is chosen", async (t) => {
  const { pointer, sessionId } = await open(t, "src/app.ts:12 ~/notes.md /Users/me/notes.md");
  setPref("fileEditor", "vscode");
  pointer.move(3, 1, CMD);
  await advance(t, 400);
  assert.equal(pointer.tooltip()?.[2], "⌘ click to open in Visual Studio Code at line 12");
  const menu = () => {
    const link = getHoveredLink(sessionId);
    assert.ok(link);
    const { openLinkLabel, openLink, showLink, copyLinkLabel } = linkActions(link, sessionId);
    return { openLinkLabel, openLink, showLink, copyLinkLabel };
  };
  const { openLinkLabel, openLink, showLink, copyLinkLabel } = menu();
  assert.deepEqual([openLinkLabel, copyLinkLabel], ["Open file", "Copy path"]);
  openLink?.();
  showLink?.();
  assert.deepEqual(
    opened.map(({ path, editor, line }) => [path, editor, line]),
    [["/w/src/app.ts", "vscode", 12], ["/w/src/app.ts", "finder", 12]],
  );
  setPref("fileEditor", "finder");
  assert.equal(menu().openLinkLabel, "Show in Finder");
  assert.equal(menu().showLink, undefined, "the same line is not offered twice");
  // Chosen once, and removed since.
  setPref("fileEditor", "zed");
  openLink?.();
  assert.equal(opened.at(-1)?.editor, "textEditor");
});

test("a web page is not said to open in the text editor, which would draw it", async (t) => {
  const { pointer } = await open(t, "x.html");
  pointer.move(3, 1, CMD);
  await advance(t, 400);
  assert.equal(pointer.tooltip()?.[2], "⌘ click to show in the Finder");
  setPref("fileEditor", "vscode");
  pointer.leave();
  await settled();
  pointer.move(3, 1, CMD);
  await advance(t, 400);
  assert.equal(pointer.tooltip()?.[2], "⌘ click to open in Visual Studio Code");
});

test("a file that is gone by the time of the click is said to be", async (t) => {
  const { pointer, sessionId } = await open(t, "src/app.ts");
  pointer.move(3, 1, CMD);
  await settled();
  mockFiles.clear();
  pointer.click(CMD);
  await settled();
  assert.match(getNotices(sessionId).at(-1)?.text ?? "", /could not be opened/);
});

test("without a pointer the nearest file in the output is offered, in one question for the screen", async (t) => {
  const session = await open(t, "https://example.com/\r\nsee src/app.ts:3\r\nwords and src\r\n$ ");
  const near = await findNearbyLink(session.sessionId);
  assert.ok(near);
  assert.deepEqual([near.link.target, near.row, near.column], ["/w/src/app.ts:3", 1, 4]);
  assert.deepEqual(near.about, [
    { kind: "host", text: "app.ts" },
    { kind: "rest", text: "/w/src" },
  ]);
  assert.equal(asked.length, 1);
  mockFiles.clear();
  await advance(t, 2500);
  assert.equal((await findNearbyLink(session.sessionId))?.link.target, "https://example.com/");
});

test("where nothing can open a file, nothing is asked and no path is a link", async (t) => {
  const { pointer, sessionId } = await open(t, "src/app.ts");
  const { editors } = mockFileCalls;
  mockFileCalls.editors = [];
  await refreshEditors();
  t.after(async () => {
    mockFileCalls.editors = editors;
    await refreshEditors();
  });
  pointer.move(3, 1, CMD);
  await settled();
  assert.equal(await findNearbyLink(sessionId), undefined);
  assert.deepEqual([asked.length, pointer.underlined()], [0, false]);
});
