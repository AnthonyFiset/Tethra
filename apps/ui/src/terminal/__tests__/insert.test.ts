// inject.ts: the bytes an insert writes to the PTY (Assist, the tools hint,
// Re-run), and when it writes none until the user has agreed. Inserts go into
// a terminal made the way the app makes one: the real xterm.js, without a DOM,
// and the mock backend. The timing of the sequence itself is pinned in
// ptyWrites.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import * as ipc from "../../lib/ipc";
import { mockNativePaste } from "../../lib/ipc.mock";
import { resetPref, setPref } from "../../lib/prefs";
import {
  bindInjectGates,
  injectShellText,
  insertCommandText,
  sanitizeShellPayload,
  withholdKeyboard,
  type InsertResult,
} from "../inject";
import { createInputLane } from "../inputLane";
import { disposeNativeMetalSession, registerNativeMetalSession } from "../nativeMetal";
import { dismissNotice, getNotices } from "../notices";
import {
  answerPasteQuestion,
  cancelPasteQuestion,
  getPasteQuestion,
  setSessionMultiplexed,
  type PasteQuestion,
} from "../paste";
import { applyPromptEvent } from "../promptState";
import {
  blurAllTerminals,
  disposeTerminal,
  focusTerminal,
  pasteTerminalText,
  suppressAllTerminalUserInput,
} from "../registry";
import {
  ESC,
  PASTE_END,
  PASTE_START,
  advance,
  forced,
  openSession,
  output,
  settled,
  type Session,
  type Write,
} from "./ptySession";

const CTRL_U = "\u0015";
/** Longer than the insert sequence takes from the click to the last byte. */
const SEQUENCE_MS = 100;

/** How long each click shield was asked to stay up. */
const shields: number[] = [];
/** How often an insert took the keyboard from every terminal. */
let blurs = 0;

// The real gates, except the click shield, which is a DOM element.
bindInjectGates({
  suppressAll: suppressAllTerminalUserInput,
  armShield: (ms) => shields.push(ms),
  blurAll: () => {
    blurs += 1;
    blurAllTerminals();
  },
  focus: focusTerminal,
});

/** The writes of an insert that clears the line first. */
const cleared = (body: string): Write[] => [
  ["forced", CTRL_U],
  ["forced", `${CTRL_U}${body}`],
  ["focus"],
];

function question(sessionId: string): PasteQuestion {
  const asked = getPasteQuestion(sessionId);
  assert.ok(asked, "the user is asked");
  return asked;
}

async function answer(
  t: TestContext,
  sessionId: string,
  go: boolean,
  thenMs = SEQUENCE_MS,
): Promise<void> {
  answerPasteQuestion(sessionId, question(sessionId).id, go ? { go: true } : { go: false });
  await advance(t, thenMs);
}

/** The shell is at its prompt and said whether its line editor takes a bracketed paste. */
function atPrompt(sessionId: string, bracketedPaste: boolean | null): void {
  applyPromptEvent(sessionId, {
    phase: "promptStart",
    integration: { bracketed_paste: bracketedPaste },
  });
}

/** A terminal whose shell has bracketed paste on and has said so at its prompt. */
async function openBracketing(t: TestContext): Promise<Session> {
  const session = await openSession(t);
  await output(t, session.terminal, `${ESC}[?2004h`);
  atPrompt(session.sessionId, true);
  return session;
}

test("a command is inserted character for character, also where it looks like a terminal's reply", async (t) => {
  const commands = [
    "npm ls >config.txt",
    "git log --oneline >changes.md",
    "make 2>compile.log",
    "curl -s https://x.test/a?c=1",
    'psql -c "select 1;commit"',
    "echo 1;2c",
    "echo hi >copy.txt",
    "ls ?1;2c",
    'printf "10;rgb:e8e8/e8e8/e8e8"',
  ];
  for (const command of commands) {
    const { sessionId, log } = await openSession(t);
    injectShellText(sessionId, command);
    await advance(t, SEQUENCE_MS);
    assert.deepEqual(log, cleared(command));
    assert.equal(sanitizeShellPayload(command), command, "as it is copied");
    t.mock.timers.reset();
  }
});

test("several lines for a shell without bracketed paste wait for the user, who sees all of them", async (t) => {
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "echo one\r\necho two\necho three\n");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, [], "not one byte before the answer");

  const { kind, reasons, receiver, text, lines, lastLineWaits, canStopAsking } = question(sessionId);
  assert.deepEqual(
    { kind, reasons, receiver, text, lines, lastLineWaits, canStopAsking },
    {
      kind: "insert",
      reasons: ["multiline"],
      receiver: "lines",
      text: "echo one\necho two\necho three",
      lines: 3,
      lastLineWaits: true,
      canStopAsking: false,
    },
  );

  await answer(t, sessionId, true);
  // Each line break is an Enter; the last line is left for the user's own.
  // There are no markers, which this shell would take as text.
  assert.deepEqual(log, cleared("echo one\recho two\recho three"));
  assert.equal(getPasteQuestion(sessionId), undefined);
});

test("after a no nothing is written, and the keyboard goes back to the terminal", async (t) => {
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "echo one\necho two");
  await advance(t, SEQUENCE_MS);
  await answer(t, sessionId, false);
  assert.deepEqual(log, [["focus"]]);
  assert.equal(getPasteQuestion(sessionId), undefined);
});

test("the keyboard is not taken from a terminal the user has gone to meanwhile", async (t) => {
  const { sessionId, log } = await openSession(t);
  // They leave an open question. The view takes it away as it goes.
  injectShellText(sessionId, "echo one\necho two");
  await advance(t, SEQUENCE_MS);
  let back = withholdKeyboard(sessionId);
  cancelPasteQuestion(sessionId);
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, [], "what they type now is for the other terminal");
  back();

  // They leave while a command is being inserted. It arrives all the same,
  // and takes the keyboard from nobody.
  injectShellText(sessionId, "ls");
  await advance(t, 10);
  assert.ok(blurs > 0, "until then no terminal had it");
  back = withholdKeyboard(sessionId);
  blurs = 0;
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, [["forced", CTRL_U], ["forced", `${CTRL_U}ls`]]);
  assert.equal(blurs, 0, "the terminal they have gone to keeps it");
  back();

  log.length = 0;
  injectShellText(sessionId, "ls");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, cleared("ls"), "back in this terminal, all is as before");
  assert.equal(blurs, 4);

  // The word about one terminal says nothing about another.
  back = withholdKeyboard(sessionId);
  t.mock.timers.reset();
  const other = await openSession(t);
  withholdKeyboard(other.sessionId)();
  injectShellText(other.sessionId, "ls");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(other.log, cleared("ls"));
  log.length = 0;
  injectShellText(sessionId, "ls");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, [["forced", CTRL_U], ["forced", `${CTRL_U}ls`]]);
  back();
});

test("a shell that said at its prompt that it takes a block gets several lines as one, without a question", async (t) => {
  const { sessionId, log } = await openBracketing(t);
  injectShellText(sessionId, "for f in *\ndo echo $f\ndone\n");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, cleared(`${PASTE_START}for f in *\ndo echo $f\ndone${PASTE_END}`));
  assert.equal(getPasteQuestion(sessionId), undefined);
});

test("the terminal's flag alone is no proof that the shell takes a block", async (t) => {
  // Any program can switch the flag on, and the text may be one a program chose.
  const { sessionId, terminal, log } = await openSession(t);
  await output(t, terminal, `${ESC}[?2004h`);
  const refuse = async (receiver: PasteQuestion["receiver"], why: string): Promise<void> => {
    injectShellText(sessionId, "echo one\necho two");
    await advance(t, SEQUENCE_MS);
    assert.equal(question(sessionId).receiver, receiver, why);
    await answer(t, sessionId, false);
  };
  await refuse("unverified", "no word from the shell");
  atPrompt(sessionId, null);
  await refuse("unverified", "the prompt does not say");
  atPrompt(sessionId, true);
  applyPromptEvent(sessionId, { phase: "outputStart" });
  await refuse("unverified", "a program is running: the shell's word was for its prompt");
  atPrompt(sessionId, false);
  await refuse("lines", "the shell said that it does not");
  setSessionMultiplexed(sessionId, true);
  atPrompt(sessionId, null);
  await refuse("pane", "the flag is the multiplexer's");
  assert.equal(log.some(([via]) => via === "forced"), false, "nothing was written");

  // With the user's agreement the markers follow the flag: a shell that does
  // take a block then gets one.
  injectShellText(sessionId, "echo one\necho two");
  await advance(t, SEQUENCE_MS);
  log.length = 0;
  await answer(t, sessionId, true);
  assert.deepEqual(log, cleared(`${PASTE_START}echo one\necho two${PASTE_END}`));
});

test("a tab asks as well: a shell that does not take a block completes at it", async (t) => {
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "echo $(id)\tx");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, []);
  assert.deepEqual(question(sessionId).reasons, ["tab"]);
  await answer(t, sessionId, true);
  assert.deepEqual(log, cleared("echo $(id)\tx"));
});

test("a shell that takes a block gets a tab inside one, as text", async (t) => {
  const { sessionId, log } = await openBracketing(t);
  injectShellText(sessionId, "printf 'a\tb'");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, cleared(`${PASTE_START}printf 'a\tb'${PASTE_END}`));
});

test("the user's choice not to be asked about pastes does not cover inserts", async (t) => {
  setPref("confirmMultilinePaste", false);
  t.after(() => resetPref("confirmMultilinePaste"));
  const { sessionId, log } = await openSession(t);
  injectShellText(sessionId, "echo one\necho two");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(question(sessionId).reasons, ["multiline"]);
  assert.deepEqual(log, []);
});

test("Insert and run: Enter follows the last line, and the question says so", async (t) => {
  const plain = await openSession(t);
  injectShellText(plain.sessionId, "echo one\necho two", { run: true });
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(plain.log, []);
  assert.equal(question(plain.sessionId).lastLineWaits, false);
  await answer(t, plain.sessionId, true);
  assert.deepEqual(plain.log, cleared("echo one\recho two\n"));
  t.mock.timers.reset();

  const bracketing = await openBracketing(t);
  injectShellText(bracketing.sessionId, "echo one\necho two", { run: true });
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(bracketing.log, cleared(`${PASTE_START}echo one\necho two${PASTE_END}\n`));
});

test("text that held control characters is cleaned, and the user sees what is left of it first", async (t) => {
  const { sessionId, log } = await openSession(t);
  // The end marker is nested in another: taking one out must not leave one.
  injectShellText(sessionId, `echo a${ESC}[20${ESC}[201~1~\u0003b`);
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, []);
  const { reasons, text } = question(sessionId);
  assert.deepEqual({ reasons, text }, { reasons: ["controlsRemoved"], text: "echo ab" });
  await answer(t, sessionId, true);
  assert.deepEqual(log, cleared("echo ab"));
});

test("text with nothing left to insert writes nothing, asks nothing and leaves the keys alone", async (t) => {
  for (const text of ["", "\n\r\n", `${ESC}[31m\u0003`]) {
    const { sessionId, terminal, log } = await openSession(t);
    injectShellText(sessionId, text);
    terminal.input("x");
    await advance(t, SEQUENCE_MS);
    assert.deepEqual(log, [["user", "x"]]);
    assert.equal(getPasteQuestion(sessionId), undefined);
    t.mock.timers.reset();
  }
});

test("a question can be clicked as soon as a click on it counts", async (t) => {
  // The button that inserts has put a shield over the whole window.
  const { sessionId } = await openSession(t);
  shields.length = 0;
  injectShellText(sessionId, "echo one\necho two");
  await settled();
  question(sessionId);
  assert.deepEqual(shields, [350]);
});

// ------------------------------------------- the result, for other callers

/** Keep what a promise resolves to, without waiting for it. */
function kept<T>(promise: Promise<T>): { value?: T } {
  const box: { value?: T } = {};
  void promise.then((value) => (box.value = value));
  return box;
}

/** Every body the app writes to a session, seen as the echo of the mock backend. */
async function record(t: TestContext, sessionId: string): Promise<string[]> {
  const bodies: string[] = [];
  const unlisten = await ipc.onTerminalEvent((id, event) => {
    if (id === sessionId && event.kind === "data") bodies.push(atob(event.data));
  });
  t.after(unlisten);
  return bodies;
}

test("insertCommandText writes not one byte of text that could run by itself, and hands the question to the caller", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  shields.length = 0;
  const result = await insertCommandText(sessionId, "echo one\necho two\n");
  terminal.input("x");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, [["user", "x"]], "nothing was written, and typing goes on");
  assert.deepEqual(shields, []);
  assert.equal(getPasteQuestion(sessionId), undefined, "it is the caller who asks");

  assert.ok(result.kind === "needsConfirm");
  assert.deepEqual(result.question, {
    kind: "insert",
    reasons: ["multiline"],
    receiver: "lines",
    text: "echo one\necho two",
    lines: 2,
    removed: 0,
    bytes: 17,
    lastLineWaits: true,
    changed: false,
    canStopAsking: false,
  });

  log.length = 0;
  const no = kept(result.ask());
  await answer(t, sessionId, false);
  assert.deepEqual(no.value, { kind: "declined" });
  assert.deepEqual(log, [["focus"]]);

  log.length = 0;
  const yes = kept(result.ask());
  await answer(t, sessionId, true);
  assert.deepEqual(yes.value, { kind: "inserted" });
  assert.deepEqual(log, cleared("echo one\recho two"));
});

test("insertCommandText writes a command and never an Enter after it", async (t) => {
  const { sessionId, log } = await openBracketing(t);
  const one = kept(insertCommandText(sessionId, "ls -la\n"));
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(one.value, { kind: "inserted" });
  assert.deepEqual(log, cleared("ls -la"));

  log.length = 0;
  const several = kept(insertCommandText(sessionId, "echo one\necho two\n", { clearLine: false }));
  await settled();
  assert.deepEqual(several.value, { kind: "inserted" });
  assert.deepEqual(log, [["forced", `${PASTE_START}echo one\necho two${PASTE_END}`], ["focus"]]);
});

test("a shell that stops taking a block while its line is being cleared does not get the lines", async (t) => {
  for (const change of ["the flag goes", "a command starts"] as const) {
    const { sessionId, terminal, log } = await openBracketing(t);
    const result = kept(insertCommandText(sessionId, "echo one\necho two"));
    await advance(t, 10);
    assert.deepEqual(log, [["forced", CTRL_U]], "between the two writes");
    if (change === "the flag goes") await output(t, terminal, `${ESC}[?2004l`);
    else applyPromptEvent(sessionId, { phase: "outputStart" });
    await advance(t, SEQUENCE_MS);
    assert.equal(result.value?.kind, "needsConfirm", change);
    assert.deepEqual(log, [["forced", CTRL_U], ["focus"]], change);
    t.mock.timers.reset();
  }
});

test("lines the user agreed to are not written once their terminal has gone", async (t) => {
  const { sessionId, log } = await openSession(t);
  const result = kept(injectShellText(sessionId, "echo one\necho two"));
  await settled();
  await answer(t, sessionId, true, 10);
  assert.deepEqual(log, [["forced", CTRL_U]], "between the two writes");
  disposeTerminal(sessionId);
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(result.value, { kind: "refused", reason: "noSession" });
  assert.deepEqual(log, [["forced", CTRL_U]]);
});

test("an insert waits for nobody: with a question or a paste in the way it is refused", async (t) => {
  const { sessionId, log } = await openSession(t);
  const pasted = pasteTerminalText(sessionId, "one\ntwo");
  await advance(t, 1);
  const asked = question(sessionId);
  assert.deepEqual(await insertCommandText(sessionId, "ls"), { kind: "refused", reason: "busy" });
  assert.deepEqual(await injectShellText(sessionId, "a\nb"), { kind: "refused", reason: "busy" });
  assert.equal(getPasteQuestion(sessionId), asked, "the question is still the paste's");
  await answer(t, sessionId, false);
  assert.equal(await pasted, false);
  assert.deepEqual(log, []);

  // A question the caller kept, put while another is open.
  const held = await insertCommandText(sessionId, "a\nb");
  assert.ok(held.kind === "needsConfirm");
  const other = kept(injectShellText(sessionId, "c\nd"));
  await settled();
  assert.deepEqual(await held.ask(), { kind: "refused", reason: "busy" });
  assert.equal(question(sessionId).text, "c\nd");
  await answer(t, sessionId, false);
  assert.deepEqual(other.value, { kind: "declined" });
});

test("a text too large for a command line is refused", async (t) => {
  const { sessionId, log } = await openSession(t);
  const result = await insertCommandText(sessionId, "x".repeat(1024 * 1024 + 1));
  assert.deepEqual(result, { kind: "refused", reason: "tooLarge" });
  assert.deepEqual(log, []);
});

test("a button whose insert is refused says why in the terminal; a caller that gets the result is left to say it", async (t) => {
  const { sessionId, terminal, log } = await openSession(t);
  /** What the strip says since it was last looked at. */
  const said = (): string[] => {
    const rows = getNotices(sessionId);
    for (const row of rows) dismissNotice(sessionId, row.key);
    return rows.map((row) => `${row.tone}: ${row.text}`);
  };

  await injectShellText(sessionId, "x".repeat(1024 * 1024 + 1));
  assert.deepEqual(said(), ["warning: Nothing was inserted: the text is larger than 1 MB."]);
  await injectShellText(sessionId, `${ESC}[31m\u0003`);
  assert.deepEqual(said(), ["warning: Nothing was inserted: the text held only hidden control characters."]);

  const other = kept(injectShellText(sessionId, "c\nd"));
  await settled();
  await injectShellText(sessionId, "ls");
  assert.deepEqual(said(), ["warning: Nothing was inserted: a question in this terminal is still open."]);
  await answer(t, sessionId, false);
  assert.deepEqual(other.value, { kind: "declined" });
  assert.deepEqual(said(), [], "a no needs no word");

  // A paste that is being prepared, or sent in pieces.
  await output(t, terminal, `${ESC}[?2004h`);
  let ready = (): void => undefined;
  const pasted = pasteTerminalText(sessionId, "echo hi", {
    prepare: () => new Promise((resolve) => (ready = resolve)),
  });
  await settled();
  await injectShellText(sessionId, "ls");
  assert.deepEqual(said(), ["warning: Nothing was inserted: a paste into this terminal is still on its way."]);
  ready();
  assert.equal(await pasted, true);

  await injectShellText(sessionId, "\n");
  assert.deepEqual(said(), [], "nothing was asked for, so nothing is said");
  await insertCommandText(sessionId, "x".repeat(1024 * 1024 + 1));
  assert.deepEqual(said(), []);
  assert.deepEqual(forced(log), `${PASTE_START}echo hi${PASTE_END}`);
});

test("line breaks around a command are dropped, and a text full of them costs no time", async (t) => {
  const { sessionId, log } = await openSession(t);
  insertCommandText(sessionId, "\r\n\n  ls -la \n\n");
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(log, cleared("  ls -la "));

  // Looking from every line break for the end of its run took twelve seconds
  // for this text. An insert is often a model's answer, so it can be anything.
  const started = performance.now();
  const result = await insertCommandText(sessionId, `a${"\n".repeat(120_000)}b`);
  assert.equal(result.kind, "needsConfirm");
  assert.ok(performance.now() - started < 2000, `${Math.round(performance.now() - started)} ms`);
});

test("a session without a terminal takes one line; several have nobody to ask and are not written", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000_000 });
  const sessionId = "insert-no-terminal";
  const bodies = await record(t, sessionId);
  const several = await injectShellText(sessionId, "echo one\necho two", { clearLine: false });
  assert.deepEqual(several, { kind: "refused", reason: "noSession" });
  assert.deepEqual(bodies, []);
  assert.equal(getPasteQuestion(sessionId), undefined, "no question is left behind");

  const one = await injectShellText(sessionId, "echo 1;2c", { clearLine: false });
  assert.deepEqual(one, { kind: "inserted" });
  assert.deepEqual(bodies, ["echo 1;2c"]);
});

test("a Metal session is always asked about several lines, and the native engine writes them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 51_000_000 });
  const sessionId = "insert-metal";
  registerNativeMetalSession(sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeNativeMetalSession(sessionId));
  const bodies = await record(t, sessionId);

  const one = kept(injectShellText(sessionId, "ls >config.txt"));
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(one.value, { kind: "inserted" });
  assert.deepEqual(bodies.splice(0), [CTRL_U, `${CTRL_U}ls >config.txt`]);

  mockNativePaste.calls.length = 0;
  mockNativePaste.answers.push({ kind: "sent", bytes: 17 });
  const several = kept(injectShellText(sessionId, "echo one\necho two", { run: true }));
  await advance(t, SEQUENCE_MS);
  assert.deepEqual(bodies, []);
  assert.equal(question(sessionId).receiver, "unverified");
  await answer(t, sessionId, true);
  assert.deepEqual(several.value, { kind: "inserted" });
  // The lines themselves go through the engine's own paste, which wraps them
  // by its own mode; the Enter follows once that is done. The engine is told
  // what the user has agreed to, so it does not have them asked again.
  assert.deepEqual(bodies.slice(0, 3), [CTRL_U, CTRL_U, "\n"]);
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId, text: "echo one\necho two", confirmed: ["multiline", "tab"] },
  ]);

  // The engine did not write them: no Enter follows, which would run whatever
  // else is on the line.
  bodies.length = 0;
  mockNativePaste.answers.push({ kind: "noSession" });
  const lost = kept(injectShellText(sessionId, "echo one\necho two", { run: true }));
  await advance(t, SEQUENCE_MS);
  await answer(t, sessionId, true);
  assert.deepEqual(lost.value, { kind: "refused", reason: "noSession" });
  assert.deepEqual(bodies.filter((body) => body === "\n"), []);
});

test("an insert into a session that has gone ends quietly", async (t) => {
  const { sessionId, log } = await openSession(t);
  const gone = createInputLane(sessionId, {
    user: () => undefined,
    send: () => Promise.reject(new Error("session closed")),
  });
  t.after(() => gone.dispose());
  const results: Array<InsertResult | undefined> = [];
  for (const clearLine of [true, false]) {
    const result = kept(injectShellText(sessionId, "ls", { clearLine }));
    await advance(t, SEQUENCE_MS);
    results.push(result.value);
  }
  assert.deepEqual(results, [
    { kind: "refused", reason: "noSession" },
    { kind: "refused", reason: "noSession" },
  ]);
  assert.deepEqual(log, [["focus"], ["focus"]]);
});
