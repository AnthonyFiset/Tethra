// Every byte the xterm side of a session writes to its PTY: typing, Enter,
// paste and insert. These are the four things HANDOFF.md says to check by hand
// after any change to inject.ts or to the onData path in registry.ts; here
// they are pinned as bytes, so a change to that path that alters what the
// shell receives fails this file.
//
// The terminal is the real xterm.js without a DOM. Keys arrive through
// terminal.input(), which fires onData exactly as a key press does. A write is
// recorded with the route it took:
//   "user"   the session's onInput callback (keys and xterm's own replies);
//            the app drops these at the IPC layer while an insert is in flight
//   "forced" a body the app sends itself (paste, insert), seen as the echo of
//            the mock backend. That it carries the mark which gets it past the
//            held-off input is checked in inputLane.test.ts.
//   "focus"  the terminal was given keyboard focus back
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import * as ipc from "../../lib/ipc";
import { bindInjectGates, injectShellText } from "../inject";
import { createInputLane, getInputLane } from "../inputLane";
import { getNotices, subscribeNotices } from "../notices";
import { answerPasteQuestion, getPasteQuestion } from "../paste";
import { applyPromptEvent } from "../promptState";
import {
  blurAllTerminals,
  createTerminal,
  disposeTerminal,
  pasteTerminalText,
  scheduleFlushBlockPhases,
  suppressAllTerminalUserInput,
} from "../registry";

const ESC = "\u001b";
const CTRL_U = "\u0015";
/** What the mock backend prints after any input that holds a line end. */
const MOCK_OUTPUT = "\r\nok\r\n$ ";

type Write = ["user", string] | ["forced", string] | ["focus"];

const logs = new Map<string, Write[]>();
const decoder = new TextDecoder();

// The click shield is a DOM element and there is no DOM here; the other gates
// are the real ones. Focus is recorded instead of performed.
bindInjectGates({
  suppressAll: suppressAllTerminalUserInput,
  armShield: () => undefined,
  blurAll: blurAllTerminals,
  focus: (sessionId) => logs.get(sessionId)?.push(["focus"]),
});

// The insert gates are module state on the wall clock. Each test starts its
// mocked clock well after the previous one, so no test inherits a gate.
let clock = 1_000_000;
let opened = 0;

interface Session {
  sessionId: string;
  terminal: Terminal;
  log: Write[];
}

async function openSession(t: TestContext): Promise<Session> {
  clock += 100_000;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: clock });
  const sessionId = `pty-writes-${++opened}`;
  const log: Write[] = [];
  logs.set(sessionId, log);
  const { terminal } = createTerminal(sessionId, {
    onInput: (data) => log.push(["user", decoder.decode(data)]),
    onResize: () => undefined,
  });
  let mockOutputDue = false;
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id !== sessionId || event.kind !== "data") return;
    const text = decoder.decode(Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
    if (mockOutputDue && text === MOCK_OUTPUT) {
      mockOutputDue = false;
      return;
    }
    mockOutputDue = /[\r\n]/.test(text);
    log.push(["forced", text]);
  });
  t.after(() => {
    unlisten();
    disposeTerminal(sessionId);
    logs.delete(sessionId);
  });
  return { sessionId, terminal, log };
}

/** Let promise callbacks that are already due run. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Move the mocked clock forward a millisecond at a time, as real time passes. */
async function advance(t: TestContext, ms: number): Promise<void> {
  for (let i = 0; i < ms; i++) {
    t.mock.timers.tick(1);
    await settled();
  }
}

/** Hand output to the terminal and wait until xterm has parsed it. */
async function output(t: TestContext, terminal: Terminal, data: string): Promise<void> {
  let parsed = false;
  terminal.write(data, () => (parsed = true));
  for (let i = 0; i < 50 && !parsed; i++) await advance(t, 1);
  assert.equal(parsed, true, "xterm parsed the output");
}

type KeyHandler = (event: KeyboardEvent) => boolean;

/**
 * xterm calls the custom key handler only from a DOM key event. Without a DOM
 * the stored function is called directly; if xterm moves it, this fails
 * instead of testing nothing.
 */
function keyHandler(terminal: Terminal): KeyHandler {
  const core = (terminal as unknown as { _core?: { _customKeyEventHandler?: KeyHandler } })._core;
  const handler = core?._customKeyEventHandler;
  assert.equal(typeof handler, "function", "xterm keeps the custom key handler in _core");
  return handler as KeyHandler;
}

function keydown(init: Partial<Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">>): KeyboardEvent {
  return {
    type: "keydown",
    key: "",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    preventDefault: () => undefined,
    ...init,
  } as unknown as KeyboardEvent;
}

test("typed text and Enter reach the PTY unchanged, one write per key", async (t) => {
  const { terminal, log } = await openSession(t);
  for (const key of ["l", "s", " ", "-", "l", "a", "\r"]) terminal.input(key);
  assert.deepEqual(log, [
    ["user", "l"],
    ["user", "s"],
    ["user", " "],
    ["user", "-"],
    ["user", "l"],
    ["user", "a"],
    ["user", "\r"],
  ]);
});

test("a lone control key is never taken for a device report", async (t) => {
  const { terminal, log } = await openSession(t);
  const keys = ["\r", "\t", "\u0003", "\u0004", ESC, "\u007f"];
  for (const key of keys) terminal.input(key);
  assert.deepEqual(
    log,
    keys.map((key) => ["user", key]),
  );
});

test("typed text that only looks like a device report is sent as typed", async (t) => {
  const { terminal, log } = await openSession(t);
  const typed = ["1;2c", ">c", "?1;2c", "10;rgb:ffff/ffff/ffff", "echo 0;276;0c"];
  for (const text of typed) terminal.input(text);
  assert.deepEqual(
    log,
    typed.map((text) => ["user", text]),
  );
});

test("answers to identity queries are held back, and dropped at a prompt; a cursor position report is sent", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  scheduleFlushBlockPhases(sessionId, { phase: "promptStart" });
  await output(t, terminal, `${ESC}[c`); // primary device attributes
  await output(t, terminal, `${ESC}[>c`); // secondary
  await output(t, terminal, `${ESC}]4;1;?\u0007${ESC}]11;?\u0007`); // xterm would answer these, too
  assert.deepEqual(log, []);

  await output(t, terminal, `ab${ESC}[6n`);
  assert.deepEqual(log, [["user", `${ESC}[1;3R`]]);
});

test("the key handler's own chords are sent as their control bytes", async (t) => {
  const { terminal, log } = await openSession(t);
  const handle = keyHandler(terminal);

  assert.equal(handle(keydown({ key: "Enter", shiftKey: true })), false);
  assert.equal(handle(keydown({ key: "Backspace", metaKey: true })), false);
  assert.equal(handle(keydown({ key: "ArrowLeft", metaKey: true })), false);
  assert.equal(handle(keydown({ key: "ArrowRight", metaKey: true })), false);
  assert.deepEqual(log, [
    ["user", `${ESC}\r`],
    ["user", CTRL_U],
    ["user", "\u0001"],
    ["user", "\u0005"],
  ]);

  // Any other Command chord belongs to the app menu, and a plain key to xterm:
  // neither writes anything here.
  assert.equal(handle(keydown({ key: "c", metaKey: true })), false);
  assert.equal(handle(keydown({ key: "a" })), true);
  assert.equal(log.length, 4);
});

test("a paste is one forced write, and the Enter typed after it is sent at once", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  await pasteTerminalText(sessionId, "echo hi");
  terminal.input("\r");
  assert.deepEqual(log, [
    ["forced", "echo hi"],
    ["user", "\r"],
  ]);
});

test("a multi-line paste is wrapped once when the program asked for bracketed paste", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  await output(t, terminal, `${ESC}[?2004h`);
  await pasteTerminalText(sessionId, "a\r\nb\nc");
  assert.deepEqual(log, [["forced", `${ESC}[200~a\rb\rc${ESC}[201~`]]);
});

test("without bracketed paste a multi-line paste asks first, then goes out as lines ending in CR, the last one without", async (t) => {
  const { sessionId, log } = await openSession(t);
  const pasted = pasteTerminalText(sessionId, "a\r\nb\nc\n");
  await settled();
  assert.deepEqual(log, [], "nothing is written while the question is open");

  const question = getPasteQuestion(sessionId);
  assert.ok(question, "the user is asked");
  answerPasteQuestion(sessionId, question.id, { go: true });
  assert.equal(await pasted, true);
  // Each line break is an Enter. The last line is left for the user's own.
  assert.deepEqual(log, [["forced", "a\rb\rc"]]);
});

test("a paste larger than one chunk goes out as 4096-byte pieces, in order", async (t) => {
  const { sessionId, log } = await openSession(t);
  const text = Array.from({ length: 10_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
  await pasteTerminalText(sessionId, text);

  assert.deepEqual(
    log.map(([via]) => via),
    ["forced", "forced", "forced"],
  );
  const pieces = log.map((write) => write[1] ?? "");
  assert.deepEqual(
    pieces.map((piece) => piece.length),
    [4096, 4096, 1808],
  );
  assert.equal(pieces.join(""), text);
});

test("Esc in the terminal stops a paste that is still being sent, and is not typed into the program", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  await output(t, terminal, `${ESC}[?2004h`);
  const handle = keyHandler(terminal);
  const press = (init: Parameters<typeof keydown>[0]): { taken: boolean; prevented: number } => {
    let prevented = 0;
    const event = { ...keydown(init), preventDefault: () => prevented++ } as unknown as KeyboardEvent;
    return { taken: !handle(event), prevented };
  };

  // With nothing on its way, Esc is the program's key.
  assert.deepEqual(press({ key: "Escape" }), { taken: false, prevented: 0 });

  // Esc is pressed as soon as the paste says it has begun.
  const pressed: { taken: boolean; prevented: number }[] = [];
  const unsubscribe = subscribeNotices(() => {
    if (pressed.length > 0 || !getNotices(sessionId).some((notice) => notice.key === "paste-progress")) return;
    // With a modifier it is some other chord, and the paste goes on.
    pressed.push(press({ key: "Escape", shiftKey: true }), press({ key: "Escape" }), press({ key: "Escape" }));
  });
  t.after(unsubscribe);

  const text = "x".repeat(1.5 * 1024 * 1024);
  const pasted = pasteTerminalText(sessionId, text);
  await settled();
  const question = getPasteQuestion(sessionId);
  assert.ok(question, "a paste of this size asks first");
  answerPasteQuestion(sessionId, question.id, { go: true });

  assert.equal(await pasted, false, "the paste reports that it was not sent");
  assert.deepEqual(pressed, [
    { taken: false, prevented: 0 },
    { taken: true, prevented: 1 },
    // Until the paste has ended, a second Esc is still about the paste.
    { taken: true, prevented: 1 },
  ]);

  const sent = log.map((write) => write[1] ?? "").join("");
  assert.equal(log.every(([via]) => via === "forced"), true, "no Esc was typed into the program");
  // What had been handed over is closed properly: the program is told that the paste ended.
  assert.equal(sent, `${ESC}[200~${"x".repeat(64 * 4096 - 6)}${ESC}[201~`);
  assert.deepEqual(getNotices(sessionId), []);

  // Afterwards Esc is an ordinary key again.
  assert.deepEqual(press({ key: "Escape" }), { taken: false, prevented: 0 });
});

test("Insert clears the line, clears it again with the command, then returns focus", async (t) => {
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "npm install -g @scope/tool", { run: false });
  assert.deepEqual(log, [], "nothing is written before the dialog has gone");

  await advance(t, 10);
  assert.deepEqual(log, [["forced", CTRL_U]]);

  await advance(t, 35);
  assert.equal(log.length, 1, "the second write waits 50 ms for late replies to land");

  await advance(t, 20);
  assert.deepEqual(log, [
    ["forced", CTRL_U],
    ["forced", `${CTRL_U}npm install -g @scope/tool`],
    ["focus"],
  ]);
});

test("Insert with run ends the command with a line feed", async (t) => {
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "ls -la", { run: true });
  await advance(t, 80);
  assert.deepEqual(log, [["forced", CTRL_U], ["forced", `${CTRL_U}ls -la\n`], ["focus"]]);
});

test("a multi-line insert is wrapped in paste markers for a shell that said it takes them", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  await output(t, terminal, `${ESC}[?2004h`);
  applyPromptEvent(sessionId, { phase: "promptStart", integration: { bracketed_paste: true } });
  injectShellText(sessionId, "for f in *\ndo echo $f\ndone\n", { run: false });
  await advance(t, 80);
  assert.deepEqual(log, [
    ["forced", CTRL_U],
    ["forced", `${CTRL_U}${ESC}[200~for f in *\ndo echo $f\ndone${ESC}[201~`],
    ["focus"],
  ]);
});

test("keys typed while an insert is in flight are dropped, and typing works again afterwards", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  injectShellText(sessionId, "ls", { run: false });
  terminal.input("x");
  await advance(t, 80);
  terminal.input("x");
  await advance(t, 2_300);
  terminal.input("x");
  assert.deepEqual(log, [["forced", CTRL_U], ["forced", `${CTRL_U}ls`], ["focus"]]);

  await advance(t, 200);
  terminal.input("y");
  assert.deepEqual(log.at(-1), ["user", "y"]);
});

test("an insert that does not clear the line is one forced write, then focus, and blocks no key", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  injectShellText(sessionId, "echo hi", { clearLine: false });
  terminal.input("\r");
  await settled();
  assert.deepEqual(log, [["forced", "echo hi"], ["user", "\r"], ["focus"]]);
});

test("keys and chords go through the session's lane: while it is held they wait, and paste and insert bodies pass", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  const lane = getInputLane(sessionId);
  assert.ok(lane, "a terminal has an input lane");

  const release = lane.beginExclusive();
  terminal.input("x");
  keyHandler(terminal)(keydown({ key: "Enter", shiftKey: true }));
  keyHandler(terminal)(keydown({ key: "Backspace", metaKey: true }));
  keyHandler(terminal)(keydown({ key: "ArrowLeft", metaKey: true }));
  keyHandler(terminal)(keydown({ key: "ArrowRight", metaKey: true }));
  await pasteTerminalText(sessionId, "pasted");
  injectShellText(sessionId, "inserted", { clearLine: false });
  await settled();
  assert.deepEqual(log, [["forced", "pasted"], ["forced", "inserted"], ["focus"]]);

  release();
  assert.deepEqual(log.slice(3), [
    ["user", "x"],
    ["user", `${ESC}\r`],
    ["user", CTRL_U],
    ["user", "\u0001"],
    ["user", "\u0005"],
  ]);
});

test("an insert is written through the lane registered for its session", async (t) => {
  const { sessionId, log } = await openSession(t);
  // Replace the terminal's lane with one that records what it is handed.
  const viaLane: string[] = [];
  const lane = createInputLane(sessionId, {
    user: () => undefined,
    send: (_sessionId, bytes) => {
      viaLane.push(decoder.decode(bytes));
      return Promise.resolve();
    },
  });
  t.after(() => lane.dispose());

  injectShellText(sessionId, "echo hi", { clearLine: false });
  await settled();
  assert.deepEqual(viaLane, ["echo hi"]);
  assert.deepEqual(log, [["focus"]], "nothing went around the lane");
});

test("a terminal's lane goes when the terminal is disposed", async (t) => {
  const { sessionId } = await openSession(t);
  assert.ok(getInputLane(sessionId));
  disposeTerminal(sessionId);
  assert.equal(getInputLane(sessionId), undefined);
});

test("an insert into a session without an xterm terminal is still written", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: (clock += 100_000) });
  const sessionId = "pty-writes-no-xterm";
  const bodies: string[] = [];
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id === sessionId && event.kind === "data") bodies.push(atob(event.data));
  });
  t.after(unlisten);
  assert.equal(getInputLane(sessionId), undefined);

  injectShellText(sessionId, "echo hi", { clearLine: false });
  await settled();
  assert.deepEqual(bodies, ["echo hi"]);
});
