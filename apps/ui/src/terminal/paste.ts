/**
 * One way in for every paste: the shortcut, Edit > Paste, the context menu,
 * the DOM paste event, a middle click, a drop.
 *
 * In this order: the text is cleaned (`sanitizePtyText`), the terminal is
 * asked what will receive it (`pasteTarget`), the user is asked when the text
 * could run something they have not seen (`decidePaste`), and only then is
 * anything written. Nothing here presses Enter: a receiver that does not take
 * a paste as one block never gets the trailing newline.
 *
 * Text the app inserts at the user's request puts the same question through
 * `askBeforeWriting`.
 */

import type { FeatureContext } from "./features";
import { shellCan } from "./input/shellLine";
import { isNativeMetalSession, pasteNativeMetalText } from "./nativeMetal";
import { pushNotice } from "./notices";
import type { PasteQuestionFacts, Receiver } from "./pure/pasteQuestion";
import {
  PASTE_CONFIRM_BYTES,
  PASTE_END_MARKER,
  PASTE_MAX_BYTES,
  chunkBytes,
  countLines,
  decidePaste,
  encodePaste,
  pasteBody,
  sanitizePtyText,
  type PasteReason,
  type PasteTarget,
  type PtyTextReport,
} from "./pure/ptyText";
import { countText, sizeText, utf8Length } from "./pure/sizeText";
import { setMultiplexedWidths } from "./unicode";

/** Where a paste came from. */
export type PasteSource =
  | "shortcut"
  | "menu"
  | "contextMenu"
  | "domPaste"
  | "middleClick"
  | "drop"
  | "api";

/**
 * - "sent": the text was written;
 * - "cancelled": the user said no, or stopped it while it was being sent;
 * - "rejected": nothing was written and the user was not asked (nothing to
 *   paste, too large, no such terminal, or another paste is waiting).
 */
export type PasteResult = "sent" | "cancelled" | "rejected";

export interface PasteOptions {
  source: PasteSource;
  /**
   * Runs after the user has agreed, if they had to be asked, and before the
   * first byte is written: the caller's last chance to make room for the text.
   */
  prepare?: () => Promise<void>;
}

/** A piece is one write to the PTY. */
const PIECE_BYTES = 4096;
/** Above the size that asks first, pieces go a window at a time. */
const WINDOW_PIECES = 64;

interface Port {
  ctx: FeatureContext;
  /** The app opened this session inside a terminal multiplexer. */
  multiplexed: boolean;
  /** A paste is between its first check and its first byte. */
  deciding: boolean;
  /** Stops the paste that is being sent a window at a time, if one is. */
  stopSending?: () => void;
}

const ports = new Map<string, Port>();

/** Give a session's terminal its paste path; it goes with the terminal. */
export function installPaste(ctx: FeatureContext): void {
  const { sessionId } = ctx;
  const port: Port = { ctx, multiplexed: false, deciding: false };
  ports.set(sessionId, port);
  ctx.onDispose({
    dispose: () => {
      if (ports.get(sessionId) === port) ports.delete(sessionId);
      port.stopSending?.();
      cancelPasteQuestion(sessionId);
    },
  });
}

/**
 * Say whether a session's terminal belongs to a multiplexer (tmux) that the
 * app started it in. Only the code that opened the session knows: from the
 * inside, such a terminal looks like one whose program asked for bracketed
 * paste. Ignored for a session without a terminal.
 */
export function setSessionMultiplexed(sessionId: string, on: boolean): void {
  const port = ports.get(sessionId);
  if (port) port.multiplexed = on;
  setMultiplexedWidths(sessionId, on);
}

/** Whether the app started a session inside a multiplexer, as it has said. */
export function isSessionMultiplexed(sessionId: string): boolean {
  return ports.get(sessionId)?.multiplexed ?? false;
}

/**
 * What will receive text written to the session now. Bracketed paste on the
 * terminal is the word of whatever owns the outer screen. It is the receiving
 * program's own word unless something says otherwise:
 * - the shell at the prompt reported that its line editor has bracketed paste
 *   off, so the flag is a multiplexer's and the lines would run;
 * - the session runs inside a multiplexer, which keeps the flag on for every
 *   program, and the shell at the prompt has not reported that it is on.
 */
function receiverOf(port: Port): { wrap: boolean; receiver: Receiver } {
  const wrap = port.ctx.terminal.modes.bracketedPasteMode;
  if (!wrap) return { wrap, receiver: "lines" };
  const { phase, shellBracketedPaste } = port.ctx.prompt();
  // The marker would be taken for the rest of another key, and the lines run.
  if (escapeWait(port) > 0) return { wrap, receiver: "lines" };
  const shellSays = phase === "prompt" ? shellBracketedPaste : undefined;
  if (shellSays === false) return { wrap, receiver: "lines" };
  if (port.multiplexed && shellSays !== true) return { wrap, receiver: "pane" };
  return { wrap, receiver: "block" };
}

/** Added to the time that a shell says it waits for the rest of a key: the way to it is not even. */
const ESCAPE_SPARE_MS = 100;

/**
 * How long until the shell does not take what comes for a part of the Escape
 * key that was sent last. 0 when it does not now. Infinite when nobody has said
 * that it ever stops.
 */
function escapeWait({ ctx }: Port): number {
  const since = ctx.lane.escapeHangs();
  // A program reads keys in its own way.
  const programReads =
    ctx.prompt().phase === "running" || ctx.terminal.buffer.active.type === "alternate";
  if (since === null || programReads) return 0;
  const wait = shellCan(ctx.sessionId)?.escape ?? 0;
  return wait === 0 ? Infinity : Math.max(0, since + wait + ESCAPE_SPARE_MS - Date.now());
}

/**
 * Whether a paste into the session is wrapped in markers, and whether the
 * program that receives it takes it as one block. A session without an xterm
 * terminal reads as neither.
 */
export function pasteTarget(sessionId: string): PasteTarget {
  const port = ports.get(sessionId);
  if (!port) return { wrap: false, lineSafe: false };
  const { wrap, receiver } = receiverOf(port);
  return { wrap, lineSafe: receiver === "block" };
}

/**
 * Whether a middle click on the session's terminal pastes the clipboard. A
 * program that asked for mouse reports gets the click itself.
 */
export function middleClickPastes(sessionId: string): boolean {
  const port = ports.get(sessionId);
  return port !== undefined && port.ctx.terminal.modes.mouseTrackingMode === "none";
}

/**
 * What is known about the program that would receive text the app puts on the
 * command line. The rule is stricter than for a paste, because that text may
 * have come out of the terminal: a block's command is whatever a program
 * reported, and a program can switch bracketed paste on as well. So the text
 * goes out as one block ("block") only to a shell that has said itself, at
 * the prompt it is at now, that it takes one. Undefined for a session without
 * a terminal, which has no place for a question either.
 */
export function insertReceiver(sessionId: string): Receiver | undefined {
  // The mode of the native engine's terminal cannot be read from here.
  if (isNativeMetalSession(sessionId)) return "unverified";
  const port = ports.get(sessionId);
  if (!port) return undefined;
  const { receiver } = receiverOf(port);
  if (receiver !== "block") return receiver;
  const { phase, shellBracketedPaste } = port.ctx.prompt();
  return phase === "prompt" && shellBracketedPaste === true ? "block" : "unverified";
}

// ------------------------------------------------------------ the question

/**
 * How long a question has to be on show before a yes counts: the Enter of a
 * paste-then-Enter habit lands on it before anyone has read a word.
 */
export const CONFIRM_DELAY_MS = 350;

/** A question that is waiting for the user's answer. The object never changes. */
export interface PasteQuestion extends PasteQuestionFacts {
  /** A new number for every question put, also for one that replaces another. */
  id: number;
  sessionId: string;
  /** The text as it will be written, with LF line ends. */
  text: string;
  /** The user may switch the question about line breaks off from here. */
  canStopAsking: boolean;
}

/** What is asked: the facts the question states and the text it shows. */
export type PasteQuestionInput = PasteQuestionFacts & {
  text: string;
  canStopAsking: boolean;
};

export type PasteAnswer = { go: false } | { go: true; stopAsking?: boolean };

interface Waiting {
  question: PasteQuestion;
  resolve(answer: PasteAnswer): void;
  /**
   * The user said yes. The question stays on show until whoever asked has
   * looked at the terminal again: it is then either taken away or replaced
   * by a new one, without the dialog closing in between.
   */
  answered: boolean;
}

const waiting = new Map<string, Waiting>();
const listeners = new Set<() => void>();
let nextQuestionId = 0;

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** The question a session has on show, if any. */
export function getPasteQuestion(sessionId: string): PasteQuestion | undefined {
  return waiting.get(sessionId)?.question;
}

/** Call `listener` whenever any session's question appears, changes or goes. */
export function subscribePasteQuestions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Put a question on show. It takes the place of the session's own answered
 * question, if that is still up, without the dialog closing in between.
 */
function put(
  sessionId: string,
  input: PasteQuestionInput,
): { id: number; answer: Promise<PasteAnswer> } {
  const id = ++nextQuestionId;
  const answer = new Promise<PasteAnswer>((resolve) => {
    const question: PasteQuestion = Object.freeze({
      ...input,
      reasons: Object.freeze([...input.reasons]),
      id,
      sessionId,
    });
    waiting.set(sessionId, { question, resolve, answered: false });
    changed();
  });
  return { id, answer };
}

/** Take a question off the screen, if it is still the one on show. */
function closeQuestion(sessionId: string, id: number): void {
  if (waiting.get(sessionId)?.question.id !== id) return;
  waiting.delete(sessionId);
  changed();
}

/**
 * Answer a session's question. `id` names the question that was read: an
 * answer to one that has since been replaced, or that already has its
 * answer, is dropped, so a click can never agree to text or to a reason that
 * was not on screen.
 */
export function answerPasteQuestion(
  sessionId: string,
  id: number,
  answer: PasteAnswer,
): void {
  const entry = waiting.get(sessionId);
  if (!entry || entry.answered || entry.question.id !== id) return;
  if (answer.go) {
    entry.answered = true;
  } else {
    waiting.delete(sessionId);
    changed();
  }
  entry.resolve(answer);
}

/**
 * Say no to whatever the session is asking, and take it off the screen:
 * nobody is left to answer it.
 */
export function cancelPasteQuestion(sessionId: string): void {
  const entry = waiting.get(sessionId);
  if (!entry) return;
  waiting.delete(sessionId);
  changed();
  if (!entry.answered) entry.resolve({ go: false });
}

/**
 * Whether the session has a question on show or a paste on its way. Nothing
 * else is written to its PTY for the user meanwhile: the bytes would land
 * inside the paste, or under a question about text the user has not agreed
 * to yet.
 */
export function pasteBusy(sessionId: string): boolean {
  if (waiting.has(sessionId)) return true;
  const port = ports.get(sessionId);
  return port !== undefined && (port.deciding || port.stopSending !== undefined);
}

/**
 * Put a question to the user and wait for the answer. A session has one
 * question at a time: while one is on show, or a paste is on its way,
 * another is answered no at once.
 */
export async function askBeforeWriting(
  sessionId: string,
  input: PasteQuestionInput,
): Promise<PasteAnswer> {
  if (pasteBusy(sessionId)) return { go: false };
  const { id, answer } = put(sessionId, input);
  try {
    return await answer;
  } finally {
    closeQuestion(sessionId, id);
  }
}

// ----------------------------------------------------------------- pasting

const PROGRESS_KEY = "paste-progress";

/**
 * Stop the paste that is being sent to the session, if one is. Returns
 * whether there was one: the key that asks for this is then not the
 * program's to see.
 */
export function stopPasteInFlight(sessionId: string): boolean {
  const stop = ports.get(sessionId)?.stopSending;
  if (!stop) return false;
  stop();
  return true;
}

/** Write a paste that is small enough to hand over whole. */
async function sendWhole(port: Port, pieces: Uint8Array[]): Promise<PasteResult> {
  const { lane } = port.ctx;
  // All in the same turn: nothing typed can land between two pieces.
  await Promise.all(pieces.map((piece) => lane.payload(piece)));
  return "sent";
}

/**
 * Write a large paste a window at a time, so that it can be stopped: by the
 * user, or because the program it was meant for has ended.
 */
async function sendInWindows(
  port: Port,
  pieces: Uint8Array[],
  total: number,
  wrap: boolean,
): Promise<PasteResult> {
  const { ctx } = port;
  const { lane, sessionId } = ctx;
  const start = ctx.prompt();
  let stopped = false;
  let done = 0;
  const live = (): boolean => ports.get(sessionId) === port;
  // Text meant for a running program must not go on to the shell once that
  // program has ended: there, outside any paste, its lines would run. Text
  // pasted at a prompt is the shell's own, whatever it runs meanwhile.
  //
  // Where no shell reports its commands, a program that was told of a paste
  // still shows that it has let go: it switches bracketed paste off. The mode
  // itself does not tell, since a shell may have it on again at once.
  let letGo = false;
  const watch = ctx.terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
    if (wrap && params.includes(2004)) letGo = true;
    return false;
  });
  const programEnded = (): boolean =>
    letGo || (start.phase === "running" && ctx.prompt().commandEpoch !== start.commandEpoch);
  // A multiplexer reads the markers itself and outlives the program in its
  // pane. Until it hears that the paste is over it obeys none of its own keys.
  // One the user started shows by the alternate screen, which the shell that
  // takes over from a program does not have.
  const multiplexerWaits = (): boolean =>
    !letGo && (port.multiplexed || ctx.terminal.buffer.active.type === "alternate");

  // Keys typed meanwhile wait, and leave in order once the paste is over.
  const release = lane.beginExclusive();
  port.stopSending = () => {
    stopped = true;
  };
  try {
    for (let first = 0; first < pieces.length; first += WINDOW_PIECES) {
      const over = programEnded();
      if (stopped || over) {
        // Whoever was told that a paste began must be told that it ended,
        // unless the terminal is gone: that is one of the ways a paste stops.
        if ((!over || multiplexerWaits()) && live() && wrap) {
          await lane.payload(new TextEncoder().encode(PASTE_END_MARKER));
        }
        // The user stopped the one kind; the other happened to them.
        if (!stopped) {
          ctx.notify({
            key: "paste-stopped",
            tone: "warning",
            text: `The paste stopped after ${sizeText(done)} of ${sizeText(total)}: its program has ended.`,
          });
        }
        return "cancelled";
      }
      ctx.notify({
        key: PROGRESS_KEY,
        tone: "info",
        text: `Pasting ${sizeText(done)} of ${sizeText(total)}. Esc stops it.`,
        action: { label: "Cancel", run: () => port.stopSending?.() },
        progress: { done, total },
      });
      const window = pieces.slice(first, first + WINDOW_PIECES);
      await Promise.all(window.map((piece) => lane.payload(piece)));
      for (const piece of window) done += piece.length;
    }
    return "sent";
  } finally {
    watch.dispose();
    port.stopSending = undefined;
    ctx.dismissNotice(PROGRESS_KEY);
    release();
  }
}

/**
 * Paste `text` into a session. Resolves when the text has been handed to the
 * PTY, or when it is clear that it will not be.
 */
export async function pasteText(
  sessionId: string,
  text: string,
  opts: PasteOptions,
): Promise<PasteResult> {
  if (isNativeMetalSession(sessionId)) return pasteNative(sessionId, text, opts);
  const port = ports.get(sessionId);
  if (!port || text.length === 0) return "rejected";
  // One at a time: a second request while a question is open, or while a
  // paste is still on its way, is ignored.
  if (pasteBusy(sessionId)) return "rejected";
  const { ctx } = port;

  const refuseSize = (bytes: number): PasteResult => {
    ctx.notify({
      key: "paste-too-large",
      tone: "warning",
      text: `That is ${sizeText(bytes)}. Tethra pastes at most 64 MB.`,
    });
    return "rejected";
  };
  // Every UTF-16 unit is at least one byte, so this is too large before any
  // of it has been looked at.
  if (text.length > PASTE_MAX_BYTES) return refuseSize(utf8Length(text));

  let deciding = true;
  port.deciding = true;
  const decided = (): void => {
    if (!deciding) return;
    deciding = false;
    port.deciding = false;
  };
  /** The question this paste has on show, answered or not. */
  let onShow: number | undefined;
  const closeOwn = (): void => {
    if (onShow === undefined) return;
    closeQuestion(sessionId, onShow);
    onShow = undefined;
  };

  try {
    const report = sanitizePtyText(text);
    const agreed = new Set<PasteReason>();
    let asked = false;
    let prepared = false;
    let idle = false;

    for (;;) {
      if (ports.get(sessionId) !== port) return asked ? "cancelled" : "rejected";
      const wait = escapeWait(port);
      if (wait > 0 && wait < Infinity) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        continue;
      }
      const { wrap, receiver } = receiverOf(port);
      const target: PasteTarget = { wrap, lineSafe: receiver === "block" };
      const decision = decidePaste(report, {
        lineSafe: target.lineSafe,
        confirmMultiline: ctx.pref("confirmMultilinePaste"),
      });

      if (decision.action === "reject") {
        if (decision.reason === "tooLarge") return refuseSize(report.bytes);
        if (report.removed > 0) {
          ctx.notify({
            key: "paste-controls",
            tone: "warning",
            text: "Nothing was pasted: the text held only hidden control characters.",
          });
        }
        return "rejected";
      }

      if (decision.action === "confirm" && decision.reasons.some((reason) => !agreed.has(reason))) {
        const onlyLines = decision.reasons.length === 1 && decision.reasons[0] === "multiline";
        const body = pasteBody(report, target.lineSafe);
        const question = put(sessionId, {
          kind: "paste",
          reasons: decision.reasons,
          receiver,
          text: body,
          lines: countLines(body),
          removed: report.removed,
          bytes: report.bytes,
          lastLineWaits: true,
          // Asked again after a yes: the terminal changed under the question.
          changed: asked,
          canStopAsking: onlyLines,
        });
        onShow = question.id;
        const answer = await question.answer;
        if (!answer.go) return "cancelled";
        asked = true;
        idle = false;
        for (const reason of decision.reasons) agreed.add(reason);
        if (answer.stopAsking && onlyLines) ctx.setPref("confirmMultilinePaste", false);
        // The answer was for the terminal as it was. It is read again, and
        // the question stays on show until that is done.
        continue;
      }
      closeOwn();

      if (!prepared && opts.prepare) {
        prepared = true;
        await opts.prepare();
        continue;
      }
      if (!idle) {
        idle = true;
        await ctx.lane.whenIdle();
        continue;
      }

      // From the reading of the terminal above to the first write, nothing
      // is awaited: the bytes are made for the state that was read.
      decided();
      return await write(port, report, target);
    }
  } finally {
    decided();
    closeOwn();
  }
}

/**
 * Paste into a session drawn by the native engine. That engine knows its own
 * terminal's mode, so it cleans the text, decides whether the user has to
 * agree, and writes it; what it holds back is asked about through
 * `askBeforeWriting`. It is handed the text as it was copied: what has to be
 * taken out of it is one of the reasons to ask.
 */
async function pasteNative(
  sessionId: string,
  text: string,
  opts: PasteOptions,
): Promise<PasteResult> {
  // One at a time, as into any other terminal.
  if (text.length === 0 || pasteBusy(sessionId)) return "rejected";
  const refuseSize = (bytes: number): PasteResult => {
    pushNotice({
      sessionId,
      key: "paste-too-large",
      tone: "warning",
      text: `That is ${sizeText(bytes)}. Tethra pastes at most 64 MB.`,
    });
    return "rejected";
  };
  if (text.length > PASTE_MAX_BYTES) return refuseSize(utf8Length(text));
  // Nothing is left of it, so there is nothing to make room for either.
  if (sanitizePtyText(text).text.length === 0) return "rejected";
  await opts.prepare?.();
  const outcome = await pasteNativeMetalText(sessionId, text);
  switch (outcome.kind) {
    case "sent":
      return "sent";
    case "needsConfirm":
      return "cancelled";
    case "tooLarge":
      return refuseSize(outcome.bytes);
    default:
      return "rejected";
  }
}

async function write(
  port: Port,
  report: PtyTextReport,
  target: PasteTarget,
): Promise<PasteResult> {
  const { ctx } = port;
  const bytes = encodePaste(report, target);
  const pieces = chunkBytes(bytes, PIECE_BYTES);
  try {
    const result =
      report.bytes > PASTE_CONFIRM_BYTES
        ? await sendInWindows(port, pieces, bytes.length, target.wrap)
        : await sendWhole(port, pieces);
    if (result === "sent" && target.lineSafe && report.removed > 0) {
      ctx.notify({
        key: "paste-controls",
        tone: "info",
        text: `Removed ${countText(report.removed, "hidden control character")} from the pasted text`,
      });
    }
    return result;
  } catch {
    // The session went away under the write.
    return "rejected";
  } finally {
    if (ports.get(ctx.sessionId) === port) ctx.afterPaste();
  }
}
