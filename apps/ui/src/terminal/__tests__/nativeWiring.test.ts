// nativeWiring.ts: the native engine connected to the settings, to the paste
// question and to the notices. The engine itself is the mock backend, which
// gives the answers a test has lined up.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { mockNativePaste, type NativeClipboardNotice, type NativePasteOutcome } from "../../lib/ipc.mock";
import { getPref, resetPref, setPref } from "../../lib/prefs";
import {
  currentNativeTerminalConfig,
  disposeNativeMetalSession,
  handleNativeTerminalEvent,
  registerNativeMetalSession,
} from "../nativeMetal";
import { wireNativeEngine } from "../nativeWiring";
import { getNotices, installNotices } from "../notices";
import {
  answerPasteQuestion,
  getPasteQuestion,
  pasteText,
  type PasteQuestion,
  type PasteResult,
} from "../paste";
import { pasteQuestionCopy } from "../pure/pasteQuestion";
import { disposeTerminal } from "../registry";
import { settled } from "./ptySession";

wireNativeEngine();

const HELD: NativePasteOutcome = {
  kind: "needsConfirm",
  text: "id\nwhoami",
  lines: 2,
  bytes: 9,
  removed: 1,
  reasons: ["multiline", "controlsRemoved"],
};
const LINES: NativePasteOutcome = { ...HELD, removed: 0, reasons: ["multiline"] };
const SENT: NativePasteOutcome = { kind: "sent", bytes: 21 };

/** A native session with a place for notices, whose engine gives `answers`. */
function native(t: TestContext, sessionId: string, ...answers: NativePasteOutcome[]): string {
  registerNativeMetalSession(sessionId, { onInput: () => undefined, onResize: () => undefined });
  const ends: Array<() => void> = [];
  installNotices({ sessionId, onDispose: (d) => ends.push(() => d.dispose()) });
  t.after(() => {
    for (const end of ends) end();
    disposeNativeMetalSession(sessionId);
  });
  mockNativePaste.calls.length = 0;
  mockNativePaste.answers.length = 0;
  mockNativePaste.answers.push(...answers);
  return sessionId;
}

/** Give a paste the turns it needs to reach its question or its end. */
async function turns(): Promise<void> {
  for (let i = 0; i < 10; i++) await settled();
}

function question(sessionId: string): PasteQuestion {
  const asked = getPasteQuestion(sessionId);
  assert.ok(asked, "the user is asked");
  return asked;
}

test("a paste goes to the engine as it was copied, and what it holds back is asked about", async (t) => {
  const id = native(t, "wiring-paste", HELD, SENT);
  let result: PasteResult | undefined;
  void pasteText(id, "id\u0003\nwhoami\n", { source: "shortcut" }).then((end) => (result = end));
  await turns();
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId: id, text: "id\u0003\nwhoami\n", confirmed: [] },
  ]);
  const { kind, reasons, receiver, text, lines, removed, canStopAsking } = question(id);
  assert.deepEqual(
    { kind, reasons, receiver, text, lines, removed, canStopAsking },
    {
      kind: "paste",
      reasons: ["multiline", "controlsRemoved"],
      receiver: "unverified",
      text: "id\nwhoami",
      lines: 2,
      removed: 1,
      canStopAsking: false,
    },
  );

  // A second paste while the question is open does nothing.
  assert.equal(await pasteText(id, "rm", { source: "menu" }), "rejected");
  assert.equal(mockNativePaste.calls.length, 1);

  answerPasteQuestion(id, question(id).id, { go: true });
  await turns();
  assert.equal(result, "sent");
  assert.deepEqual(mockNativePaste.calls[1], {
    sessionId: id,
    text: "id\nwhoami",
    confirmed: ["multiline", "controlsRemoved"],
  });
  assert.equal(getPasteQuestion(id), undefined);
});

test("a no writes nothing, and a text that is too large is said to be", async (t) => {
  const id = native(t, "wiring-no", HELD);
  let result: PasteResult | undefined;
  void pasteText(id, "id\nwhoami", { source: "shortcut" }).then((end) => (result = end));
  await turns();
  answerPasteQuestion(id, question(id).id, { go: false });
  await turns();
  assert.equal(result, "cancelled");
  assert.equal(mockNativePaste.calls.length, 1);

  mockNativePaste.answers.push({ kind: "tooLarge", bytes: 70 * 1024 * 1024 });
  assert.equal(await pasteText(id, "x", { source: "shortcut" }), "rejected");
  assert.deepEqual(
    getNotices(id).map((notice) => notice.text),
    ["That is 70 MB. Tethra pastes at most 64 MB."],
  );
});

test("a question goes with its terminal", async (t) => {
  const id = native(t, "wiring-closed", HELD, SENT);
  let result: PasteResult | undefined;
  void pasteText(id, "id\nwhoami", { source: "shortcut" }).then((end) => (result = end));
  await turns();
  question(id);
  disposeTerminal(id);
  await turns();
  assert.equal(getPasteQuestion(id), undefined);
  assert.equal(result, "cancelled");
  assert.equal(mockNativePaste.calls.length, 1);
});

test("a large native paste does not promise that it can be cancelled", async (t) => {
  const id = native(t, "wiring-large", { ...LINES, reasons: ["large"], bytes: 2 * 1024 * 1024 });
  void pasteText(id, "x", { source: "shortcut" });
  await turns();
  assert.deepEqual(pasteQuestionCopy(question(id)).sentences, [
    "It is sent in pieces, and it cannot be stopped once it is on its way.",
  ]);
  answerPasteQuestion(id, question(id).id, { go: false });
  await turns();
});

test("\"do not ask again\" holds for the engine as well", async (t) => {
  t.after(() => resetPref("confirmMultilinePaste"));
  const id = native(t, "wiring-stop", LINES, SENT);
  assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, true);
  void pasteText(id, "id\nwhoami", { source: "shortcut" });
  await turns();
  assert.equal(question(id).canStopAsking, true);
  answerPasteQuestion(id, question(id).id, { go: true, stopAsking: true });
  await turns();
  assert.equal(getPref("confirmMultilinePaste"), false);
  assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, false);
});

test("the clipboard setting reaches the engine", (t) => {
  t.after(() => resetPref("osc52"));
  for (const value of ["off", "readWrite", "write"] as const) {
    setPref("osc52", value);
    assert.equal(currentNativeTerminalConfig().osc52, value);
  }
});

test("a paste from the view's own menu is asked about like any other", async (t) => {
  const id = native(t, "wiring-menu", LINES, SENT);
  handleNativeTerminalEvent({ kind: "action", sessionId: id, action: { kind: "paste" } });
  await turns();
  answerPasteQuestion(id, question(id).id, { go: true });
  await turns();
  assert.deepEqual(
    mockNativePaste.calls.map((call) => [call.text, call.confirmed]),
    [
      [null, []],
      ["id\nwhoami", ["multiline"]],
    ],
  );
});

test("input that did not reach the program is said once, with the reason", (t) => {
  const id = native(t, "wiring-input-lost");
  handleNativeTerminalEvent({
    kind: "inputError",
    sessionId: id,
    message: "the session has ended",
  });
  const shown = getNotices(id);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].tone, "warning");
  assert.equal(shown[0].text, "Input did not reach the program: the session has ended");
});

test("what a program did with the clipboard is said in the words of the other terminal", (t) => {
  const id = native(t, "wiring-notices");
  const said: Array<[NativeClipboardNotice, string, string, string]> = [
    [{ kind: "written", chars: 1, bytes: 4 }, "osc52-write", "success", "A program copied 1 character to the clipboard"],
    [{ kind: "writeFailed", bytes: 4 }, "osc52-write-failed", "warning", "A program tried to copy to the clipboard, but the clipboard could not be changed."],
    [{ kind: "writeRefused", bytes: 4 }, "osc52-write-off", "warning", "A program tried to copy to the clipboard. Clipboard access for programs is off."],
    [{ kind: "writeTooLarge", bytes: 10_000_000 }, "osc52-write-large", "warning", "A program tried to copy 9.5 MB to the clipboard. The limit is 1 MB."],
    [{ kind: "read", bytes: 4 }, "osc52-read", "info", "A program read the clipboard"],
    [{ kind: "readTooLarge", bytes: 2_000_000 }, "osc52-read-large", "warning", "The clipboard is larger than 1 MB, so the program got an empty answer."],
    [{ kind: "readRefused" }, "osc52-read-refused", "warning", "A program asked to read the clipboard. Tethra did not allow it."],
  ];
  for (const [notice, key, tone, text] of said) {
    handleNativeTerminalEvent({ kind: "clipboard", sessionId: id, notice });
    const row = getNotices(id).find((shown) => shown.key === key);
    assert.deepEqual([row?.tone, row?.text], [tone, text]);
  }
});
