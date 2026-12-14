// What a terminal shows goes to another window, into the real xterm.js.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createTerminal, disposeTerminal, getTerminalInstance, writeTerminal } from "../../terminal/registry";
import { mockKeptRows } from "../../lib/ipc.mock";
import { rowsMissing, rowsSettled, setSessionMux, takePlaces } from "../../terminal/missingRows";
import { terminalTexts } from "../terminalTexts";

const ESC = "\u001b";
const put = async (id: string, text: string): Promise<void> => {
  writeTerminal(id, new TextEncoder().encode(text));
  await new Promise<void>((resolve) => getTerminalInstance(id)!.write("", resolve));
};
/** Every row with the colour of its first cell, from the top of the scrollback. */
function cells(id: string): string[] {
  const { active } = getTerminalInstance(id)!.buffer;
  return Array.from({ length: active.length }, (_, at) => {
    const line = active.getLine(at)!;
    return `${line.translateToString(true)}|${line.getCell(0)!.getFgColor()}|${line.isWrapped}`;
  });
}

test("a terminal arrives with its scrollback, colours, cursor and modes, and with nothing else", async (t) => {
  const callbacks = { onInput: () => undefined, onResize: () => undefined };
  for (const id of ["old", "new"]) {
    createTerminal(id, callbacks);
    t.after(() => disposeTerminal(id));
  }
  getTerminalInstance("old")!.resize(40, 10);
  const rows = Array.from({ length: 300 }, (_, at) => `${ESC}[3${at % 8}mrow ${at}${ESC}[0m`);
  rows.push("x".repeat(95), `${ESC}]0;a title${ESC}\\${ESC}]52;c;aGk=${ESC}\\typed ${ESC}[?2004h$ `);
  // Handed over and not drawn yet: it belongs to what it shows.
  writeTerminal("old", new TextEncoder().encode(rows.join("\r\n")));
  const texts = await terminalTexts(["old", "not there"]);
  assert.deepEqual(Object.keys(texts), ["old"]);
  const { text, cols, rows: height } = texts.old;
  assert.deepEqual([cols, height], [40, 10]);
  assert.ok(!text.includes(`${ESC}]`), "no title, no clipboard, no mark");
  const there = getTerminalInstance("new")!;
  there.resize(cols, height);
  await put("new", text);
  assert.deepEqual(cells("new"), cells("old"));
  assert.equal(cells("new").filter((row) => row.startsWith("row ")).length, 300);
  const from = getTerminalInstance("old")!;
  assert.deepEqual(
    [there.buffer.active.cursorX, there.buffer.active.cursorY, there.modes.bracketedPasteMode],
    [from.buffer.active.cursorX, from.buffer.active.cursorY, true],
  );
  // What comes after it goes on where it ended.
  for (const id of ["old", "new"]) await put(id, "ls\r\nfile\r\n");
  assert.deepEqual(cells("new"), cells("old"));
});

test("where rows are missing goes with it, and they are asked for there", async (t) => {
  const callbacks = { onInput: () => undefined, onResize: () => undefined };
  for (const id of ["from", "to"]) {
    createTerminal(id, callbacks);
    t.after(() => disposeTerminal(id));
    getTerminalInstance(id)!.resize(40, 12);
    setSessionMux(id, "rig");
  }
  const all = Array.from({ length: 200 }, (_, at) => `line ${at}`);
  // What tmux sends of them: the last twelve, and only the way there.
  const screen = all.slice(-12).map((row) => `${row}${ESC}[K`);
  await put("from", `${all.slice(0, 60).join("\r\n")}${ESC}[12;1H${"\n".repeat(60)}${ESC}[H${screen.join("\r\n")}`);
  mockKeptRows(() => null);
  const { text, places } = (await terminalTexts(["from"])).from;
  assert.equal(places?.length, 1);
  await put("to", text);
  assert.equal(rowsMissing("to", 0, Infinity), false);
  takePlaces("to", structuredClone(places!));
  assert.deepEqual([rowsMissing("to", 0, 40), rowsMissing("to", 0, Infinity)], [false, true]);
  const kept = { cols: 40, rows: 12, above: 188, history: 188, whole: true, fullScreen: false };
  mockKeptRows(() => ({ ...kept, text: all.join("\r\n") }));
  await rowsSettled("to");
  assert.deepEqual(cells("to").map((row) => row.split("|")[0]), all);
  assert.equal(rowsMissing("to", 0, Infinity), false);
});
