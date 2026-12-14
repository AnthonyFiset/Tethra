/**
 * Puts a command on a session's command line for the user: Assist, the tools
 * hint, a block's Re-run, Rerun Last Block. Pasting has its own path
 * (paste.ts).
 *
 * A button that inserts uses this, never raw `sendTerminalInput`. The click
 * that closes a dialog, and the focus that moves with it, make xterm send
 * reports that a shell takes for typing, in front of the command:
 *   `1;2c0;276;0c10;rgb:e8e8/e8e8/e8e811;rgb:0d0d/0d0d/0d0dnpm install …`
 * So the terminal's own input is held off for a moment, the line is cleared,
 * and only then is the command written. An insert that leaves the line alone
 * does none of that, or the user's next Enter would be lost. After either one
 * the terminal has the keyboard, unless the user has left it meanwhile.
 *
 * The text is not always the user's own. A block's command is what a program
 * in the terminal reported, and Assist has read the terminal's output. Text
 * that a shell could act on before the user has pressed Enter, because it
 * holds a line break or a tab, is written without a question only to a shell
 * that has said it takes it as one block. Otherwise the user is asked first,
 * with all of the text on show.
 */

import { suppressPtyUserInput } from "../lib/ipc";
import { getInputLane, sendBody } from "./inputLane";
import { isNativeMetalSession, pasteNativeMetalText } from "./nativeMetal";
import { pushNotice } from "./notices";
import {
  CONFIRM_DELAY_MS,
  askBeforeWriting,
  getPasteQuestion,
  insertReceiver,
  pasteBusy,
  pasteTarget,
  type PasteQuestionInput,
} from "./paste";
import {
  PASTE_CONFIRM_BYTES,
  PASTE_END_MARKER,
  PASTE_START_MARKER,
  countLines,
  decidePaste,
  sanitizePtyText,
  type PtyTextReport,
} from "./pure/ptyText";
import { utf8Length } from "./pure/sizeText";

const encoder = new TextEncoder();

/** xterm OSC 10/11/12 color payload: rgb:rrrr/gggg/bbbb (1–4 hex digits each). */
const RGB = "rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}";
const OSC_RGB = new RegExp(`\\u001b\\](?:1[012]|4;\\d+);${RGB}(?:\\u0007|\\u001b\\\\)?`, "g");
const BARE_OSC_RGB = new RegExp(`1[012];${RGB}`, "g");
/** CSI DA / DA secondary and their ESC-stripped leftovers. */
const CSI_DA = /\u001b\[\??[\d;]*c/g;
const CSI_DA_SEC = /\u001b\[>[\d;]*c/g;
const BARE_DA = /(?:\?[\d;]*c|>[\d;]*c|(?:\d+;){1,8}\d*c)+/g;

/** Drop pure device-report onData for a window after UI inject. */
let dropDeviceReportsUntil = 0;

/** Module-level suppress + shield live in registry; avoid circular import. */
type Gates = {
  suppressAll: (ms: number) => void;
  armShield: (ms: number) => void;
  blurAll?: () => void;
  focus?: (sessionId: string) => void;
};

let gates: Gates | null = null;

/** Called once from registry so inject can arm the xterm onData gate. */
export function bindInjectGates(next: Gates): void {
  gates = next;
}

/** Sessions whose view is there while the user works in another terminal. */
const leftAlone = new Set<string>();

/**
 * A session's view says that the user works elsewhere: in another tab, in the
 * pane beside, on the home screen. That holds until the returned function is
 * called.
 */
export function withholdKeyboard(sessionId: string): () => void {
  leftAlone.add(sessionId);
  return () => {
    leftAlone.delete(sessionId);
  };
}

/**
 * Give a terminal the keyboard once an insert is over, unless the user has
 * gone to another one meanwhile: what they type next is not for this one.
 */
function giveKeyboard(sessionId: string): void {
  if (!leftAlone.has(sessionId)) gates?.focus?.(sessionId);
}

export function deviceReportDropActive(): boolean {
  return Date.now() < dropDeviceReportsUntil;
}

/**
 * Strip ONLY real ESC-prefixed Primary/Secondary DA and OSC 10–12 color query
 * replies (xterm → PTY). Safe for arbitrary user input — never touches normal
 * typed text containing digits/semicolons/letters like `1;2c` or `>c`.
 */
export function stripEscDeviceReports(data: string): string {
  return data
    .replace(CSI_DA, "")
    .replace(CSI_DA_SEC, "")
    .replace(OSC_RGB, "");
}

/**
 * Strip Primary/Secondary DA and OSC 10–12 rgb color replies, including
 * ESC-stripped mash produced during modal teardown. Use only during gated UI
 * injection — never on regular user paste or normal typing.
 */
export function stripDeviceReports(data: string): string {
  return (
    stripEscDeviceReports(data)
      // ESC-stripped mash: 1;2c0;276;0c10;rgb:e8e8/e8e8/e8e811;rgb:0d0d/…
      .replace(BARE_DA, "")
      .replace(BARE_OSC_RGB, "")
      .replace(/\u0007/g, "")
  );
}

/**
 * True when this chunk is only terminal device reports — DA replies and
 * OSC 10–12 color query responses — not user typing.
 *
 * Important: Enter (`\r`), Tab, Ctrl-C, and other lone C0 keystrokes must
 * never match. Stripping whitespace/C0 from `\r` leaves `""`, which used to
 * be treated as a report and silently dropped Enter.
 */
export function looksLikeDeviceReport(data: string): boolean {
  if (!data) return false;

  // Outside a modal-inject gate, only classify real ESC-prefixed DA/OSC replies
  // so ordinary user typing/paste is never dropped.
  const withoutReports = deviceReportDropActive()
    ? stripDeviceReports(data)
    : stripEscDeviceReports(data);
  if (withoutReports === data) return false;

  const rest = withoutReports.replace(/[\s\u0000-\u001f\u007f]/g, "");
  if (rest.length === 0) return true;
  if (deviceReportDropActive() && rest.length <= 8 && /^[\d;c?>/]+$/.test(rest)) {
    return true;
  }
  return false;
}

/**
 * The text of a command as an insert writes it: line ends as LF, no escape
 * sequence, no control character but TAB and LF, and every printable
 * character as it was. `ls >config.txt` and `echo 1;2c` are commands,
 * however much their ends look like a terminal's reply.
 */
export function sanitizeShellPayload(text: string): string {
  return sanitizePtyText(text).text;
}

function armGates(suppressMs: number, sessionId?: string): void {
  suppressPtyUserInput(suppressMs);
  gates?.suppressAll(suppressMs);
  // Keep the full-screen click shield for most of the suppress window so
  // dialog close cannot click-through into xterm and re-fire DA replies.
  gates?.armShield(Math.min(1200, suppressMs));
  // The terminal a user has gone to meanwhile keeps the keyboard.
  if (sessionId === undefined || !leftAlone.has(sessionId)) gates?.blurAll?.();
  dropDeviceReportsUntil = Math.max(
    dropDeviceReportsUntil,
    Date.now() + suppressMs,
  );
}

/**
 * Write bytes the app itself sends; they are never suppressed. A session with
 * an xterm terminal has an input lane, and the write goes through it so it
 * stays in order with what is typed there. Any other session is written
 * directly.
 */
function forceInput(sessionId: string, payload: string): Promise<void> {
  const bytes = encoder.encode(payload);
  const lane = getInputLane(sessionId);
  return lane ? lane.payload(bytes) : sendBody(sessionId, bytes);
}

export interface InjectShellOptions {
  /** Press Enter after the text. */
  run?: boolean;
  /**
   * Clear the line before the command (default), with the terminal's own
   * input held off meanwhile. False writes the text where the cursor is, at
   * once, and drops no key.
   */
  clearLine?: boolean;
}

/** How an insert ended. Only "inserted" put the text on the command line. */
export type InsertOutcome =
  | { kind: "inserted" }
  /** The user was asked and said no. */
  | { kind: "declined" }
  /**
   * Nothing was written, and there is nothing to ask: no text is left to
   * insert, it is too large, a paste or another question is in the way, or
   * the session has no terminal.
   */
  | { kind: "refused"; reason: "empty" | "tooLarge" | "busy" | "noSession" };

export type InsertResult =
  | InsertOutcome
  /**
   * The text could run something before the user has pressed Enter, so none of
   * it was written. `question` holds all of it and the reasons. `ask` puts
   * the question to the user and, on a yes, inserts.
   */
  | {
      kind: "needsConfirm";
      question: PasteQuestionInput;
      ask(): Promise<InsertOutcome>;
    };

/** One request to insert, from the click to the last byte. */
interface Insert {
  sessionId: string;
  /** The cleaned text, without line breaks before or after it. */
  report: PtyTextReport;
  run: boolean;
  clearLine: boolean;
}

const CTRL_U = "\u0015";
/** How long the terminal's own input is held off around an insert. */
const SUPPRESS_MS = 2500;

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

/** `text` without the line breaks before and after it. */
function withoutOuterBreaks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "\n") start += 1;
  while (end > start && text[end - 1] === "\n") end -= 1;
  return text.slice(start, end);
}

function newInsert(sessionId: string, text: string, options: InjectShellOptions): Insert {
  const cleaned = sanitizePtyText(text);
  const command = withoutOuterBreaks(cleaned.text);
  return {
    sessionId,
    report: {
      ...cleaned,
      text: command,
      lines: countLines(command),
      endsWithNewline: false,
      bytes: utf8Length(command),
    },
    run: options.run === true,
    clearLine: options.clearLine !== false,
  };
}

/**
 * Why `insert` may not be written to the session as it is now, or undefined
 * when it may. `agreed` says that the user has said yes to this text. The
 * reasons to ask lie in the text, so that yes holds whatever the terminal
 * does meanwhile.
 */
function objectionTo(insert: Insert, agreed: boolean): InsertResult | undefined {
  const { sessionId, report } = insert;
  // It would land inside the paste, or under a question about other text.
  if (pasteBusy(sessionId)) return { kind: "refused", reason: "busy" };
  // An insert is one write. A text that a paste would send in pieces, after
  // a question about its size, is no command line.
  if (report.bytes > PASTE_CONFIRM_BYTES) return { kind: "refused", reason: "tooLarge" };
  const receiver = insertReceiver(sessionId);
  const decision = decidePaste(report, {
    lineSafe: receiver === "block",
    // The preference is about what the user copied. This text came another
    // way, so it asks whatever was chosen there.
    confirmMultiline: true,
  });
  if (decision.action === "reject") return { kind: "refused", reason: decision.reason };
  if (decision.action === "send") return undefined;
  if (!receiver) return { kind: "refused", reason: "noSession" };
  if (agreed) return undefined;
  const question: PasteQuestionInput = {
    kind: "insert",
    reasons: decision.reasons,
    receiver,
    text: report.text,
    lines: report.lines,
    removed: report.removed,
    bytes: report.bytes,
    lastLineWaits: !insert.run,
    changed: false,
    canStopAsking: false,
  };
  return { kind: "needsConfirm", question, ask: () => askThenInsert(insert, question) };
}

async function askThenInsert(
  insert: Insert,
  question: PasteQuestionInput,
): Promise<InsertOutcome> {
  const { sessionId } = insert;
  if (pasteBusy(sessionId)) return { kind: "refused", reason: "busy" };
  // The button that was clicked may have put a shield over the window. It is
  // cut short: from then on a click on the question is an answer to it.
  gates?.armShield(CONFIRM_DELAY_MS);
  const answer = await askBeforeWriting(sessionId, question);
  if (!answer.go) {
    giveKeyboard(sessionId);
    return { kind: "declined" };
  }
  return insertNow(insert, true);
}

/**
 * Carry out an insert unless something speaks against it. Up to the closed
 * gates, or up to the first byte of an insert that leaves the line alone,
 * this runs at once: no key typed after the call gets in between.
 */
function insertNow(insert: Insert, agreed: true): Promise<InsertOutcome>;
function insertNow(insert: Insert, agreed: false): Promise<InsertResult>;
async function insertNow(insert: Insert, agreed: boolean): Promise<InsertResult> {
  const objection = objectionTo(insert, agreed);
  if (objection) return objection;
  const { sessionId } = insert;
  try {
    if (!insert.clearLine) {
      await writeCommand(insert);
      return { kind: "inserted" };
    }

    armGates(SUPPRESS_MS, sessionId);
    // Wait for the dialog to go, and for the focus and the reports that go
    // with it. The gates stay closed the whole time, so none of that reaches
    // the PTY.
    await nextFrame();
    await nextFrame();
    armGates(SUPPRESS_MS, sessionId);
    // Clears what is already on the line.
    await forceInput(sessionId, CTRL_U);
    await delay(50);
    armGates(SUPPRESS_MS - 300, sessionId);
    // The shell may have left its prompt meanwhile, or switched bracketed
    // paste off. Nothing is awaited between this look and the write.
    const late = objectionTo(insert, agreed);
    if (late) return late;
    await writeCommand(insert);
    // The focus that comes back is reported too.
    armGates(1200, sessionId);
    return { kind: "inserted" };
  } catch {
    // The session went away under the write.
    return { kind: "refused", reason: "noSession" };
  } finally {
    giveKeyboard(sessionId);
  }
}

/** Write the command itself, after one more Ctrl-U when the line is cleared. */
async function writeCommand({ sessionId, report, run, clearLine }: Insert): Promise<void> {
  const { text } = report;
  // A second Ctrl-U: whatever landed on the line since the first goes too.
  const clear = clearLine ? CTRL_U : "";
  const enter = run ? "\n" : "";
  const asBlock = /[\n\t]/.test(text);
  if (asBlock && isNativeMetalSession(sessionId)) {
    // Only the native engine knows its terminal's mode, so it writes the
    // text as it writes a paste.
    if (clear) await forceInput(sessionId, clear);
    // The user has seen this text and agreed to it (`objectionTo`).
    const outcome = await pasteNativeMetalText(sessionId, text, ["multiline", "tab"]);
    // Nothing was written: an Enter now would run what is on the line instead.
    if (outcome.kind !== "sent") throw new Error("the native engine did not write the text");
    if (enter) await forceInput(sessionId, enter);
    return;
  }
  // Markers only for a terminal that is bracketing: a shell that never asked
  // for them takes them as text. Without them each line break is an Enter.
  const command =
    asBlock && pasteTarget(sessionId).wrap
      ? `${PASTE_START_MARKER}${text}${PASTE_END_MARKER}`
      : text.replace(/\n/g, "\r");
  await forceInput(sessionId, `${clear}${command}${enter}`);
}

/**
 * Put `text` on the session's command line, without an Enter after it. When
 * that could run something by itself, none of it is written and the result
 * says so (`needsConfirm`); the caller decides whether to put its question.
 * The line can be empty by then: the shell is looked at again after it was
 * cleared.
 */
export function insertCommandText(
  sessionId: string,
  text: string,
  options: Pick<InjectShellOptions, "clearLine"> = {},
): Promise<InsertResult> {
  return insertNow(newInsert(sessionId, text, { clearLine: options.clearLine }), false);
}

/** Why nothing came of a button, when there is something to say about it. */
function refusalText(
  { sessionId, report }: Insert,
  reason: Extract<InsertOutcome, { kind: "refused" }>["reason"],
): string | undefined {
  switch (reason) {
    case "tooLarge":
      return "the text is larger than 1 MB.";
    case "busy":
      return getPasteQuestion(sessionId)
        ? "a question in this terminal is still open."
        : "a paste into this terminal is still on its way.";
    case "empty":
      return report.removed > 0 ? "the text held only hidden control characters." : undefined;
    case "noSession":
      return undefined;
  }
}

/**
 * Insert `text` and, when that takes a question, put it to the user at once.
 * When it is refused, the terminal says why. This is what a button calls; on
 * pointerdown it should also have called {@link armShellInjectGate}.
 */
export async function injectShellText(
  sessionId: string,
  text: string,
  options: InjectShellOptions = {},
): Promise<InsertOutcome> {
  const insert = newInsert(sessionId, text, options);
  const result = await insertNow(insert, false);
  const outcome = result.kind === "needsConfirm" ? await result.ask() : result;
  const why = outcome.kind === "refused" ? refusalText(insert, outcome.reason) : undefined;
  if (why) {
    pushNotice({
      sessionId,
      key: "insert-refused",
      tone: "warning",
      text: `Nothing was inserted: ${why}`,
    });
  }
  return outcome;
}

/** Arm suppression early (button pointerdown) before the click handler. */
export function armShellInjectGate(durationMs = 2500): void {
  armGates(durationMs);
}
