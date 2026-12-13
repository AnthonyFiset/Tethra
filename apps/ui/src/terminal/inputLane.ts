/**
 * One ordered path per session for everything the xterm side writes to the
 * PTY: keys, the replies xterm produces to queries, and the bodies of pastes
 * and inserts.
 *
 * The lane passes what it is given straight to its sink, in call order. It
 * exists so that the rules about that traffic have one place to live. There
 * are two: a holder (a body sent in several pieces) makes keys wait until it
 * has finished, and replies are dropped while an insert window is open.
 */

import { sendTerminalInput } from "../lib/ipc";

let inputListener: (sessionId: string, clears: boolean) => void = () => undefined;

/** Name who is told that the user typed, pasted or had something inserted, and
 * whether the last of it was Ctrl+L. */
export function bindUserInputListener(listener: (sessionId: string, clears: boolean) => void): void {
  inputListener = listener;
}

/**
 * Say that the next bytes for this session are the user's own. The lane does
 * it for everything that goes through it; a caller that writes to the PTY
 * itself says it first.
 */
export function noteUserBytes(sessionId: string, bytes?: Uint8Array | string): void {
  inputListener(sessionId, typeof bytes === "string" ? bytes.endsWith("\f") : bytes?.at(-1) === 0x0c);
}

/**
 * What a terminal says by itself, none of it typing: the cursor's position,
 * its identity, size and modes when a program asks, focus changes, the mouse.
 */
const OWN_REPORTS =
  /^(?:\x1b\[(?:[?>=]?[\d;]*(?:[Rnct]|\$y)|[IO]|<[\d;]*[Mm])|\x1bP[^\x1b]*\x1b\\|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** Whether xterm sent `data` on its own account, not because of a key. */
export function isTerminalReport(data: string): boolean {
  return OWN_REPORTS.test(data);
}

/** A mouse report in its first form, `ESC [ M` and three bytes, which comes as raw bytes. */
function isMouseReport(bytes: Uint8Array): boolean {
  return bytes.length === 6 && bytes[0] === 0x1b && bytes[1] === 0x5b && bytes[2] === 0x4d;
}

/**
 * Write a body the app sends itself, a paste or an insert, to a session's
 * PTY. While an insert is in flight the app drops every write that is not
 * marked as its own; the mark is made here and nowhere else. A test passes
 * its own `send`.
 */
export function sendBody(
  sessionId: string,
  bytes: Uint8Array,
  send: typeof sendTerminalInput = sendTerminalInput,
): Promise<void> {
  noteUserBytes(sessionId, bytes);
  return send(sessionId, bytes, { force: true });
}

/** Where a lane's writes go. Both routes end in the session's PTY. */
export interface LaneSink {
  /**
   * Keys and terminal replies. The app may drop these while an insert is in
   * flight.
   */
  user(bytes: Uint8Array): void;
  /**
   * How a body the app sends itself reaches the PTY. Left out, it is the
   * app's own write; a test passes one that records.
   */
  send?: typeof sendTerminalInput;
}

export interface InputLane {
  /**
   * What the user typed, and what xterm sends on the user's behalf: keys,
   * mouse and focus reports, answers to status queries.
   */
  user(data: string): void;
  /** The same for input xterm delivers as raw bytes. */
  userBytes(bytes: Uint8Array): void;
  /**
   * An answer the terminal gives a program about itself (identity, colours,
   * size, clipboard). Dropped while an insert window is open.
   */
  reply(data: string): void;
  /**
   * What the user typed in the app's own prompt box. It waits like any other
   * key while a body is on its way, so that it cannot land inside a paste. The
   * app's guard against stray terminal input does not apply to it. Resolves
   * when the write has been handed to the PTY, or when the session is gone.
   */
  typed(bytes: Uint8Array): Promise<void>;
  /**
   * A paste or insert body. Never queued and never dropped; resolves when the
   * write has been handed to the PTY.
   */
  payload(bytes: Uint8Array): Promise<void>;
  /** Resolves when the lane holds no reply back. */
  whenIdle(): Promise<void>;
  /**
   * Hold the lane for a body sent in several pieces: until the returned
   * function is called, keys and replies wait and then leave in order, those
   * typed in the prompt box among them.
   */
  beginExclusive(): () => void;
  /** Drop replies that arrive before `deadlineMs` (a `Date.now()` time). */
  dropRepliesUntil(deadlineMs: number): void;
  /**
   * When the Escape key was sent, if nothing the user typed has come after it.
   * Other keys begin with the same character, so whoever reads it may take what
   * comes next for a part of it. Null otherwise.
   */
  escapeHangs(): number | null;
  /** It is known to have been read by a program that is gone. */
  escapeTaken(): void;
  dispose(): void;
}

/** Input that waits for a body to end. */
interface Held {
  write(): void;
  /** The session is gone: it will not be written. */
  drop(): void;
}

const lanes = new Map<string, InputLane>();
const encoder = new TextEncoder();

/** The lane of a session's xterm terminal, if it has one. */
export function getInputLane(sessionId: string): InputLane | undefined {
  return lanes.get(sessionId);
}

export function createInputLane(sessionId: string, sink: LaneSink): InputLane {
  lanes.get(sessionId)?.dispose();

  let holders = 0;
  let waiting: Held[] = [];
  let dropRepliesBefore = 0;
  let disposed = false;
  let escaped: number | null = null;

  const inTurn = (held: Held): void => {
    if (holders > 0) waiting.push(held);
    else held.write();
  };
  const send = (bytes: Uint8Array): void => {
    if (disposed || bytes.length === 0) return;
    inTurn({ write: () => sink.user(bytes), drop: () => undefined });
  };

  /** Two of them are a key of their own. */
  const noteEscape = (bytes: Uint8Array): void => {
    const hangs = bytes.at(-1) === 0x1b && bytes.at(-2) !== 0x1b;
    if (bytes.length > 0) escaped = hangs ? Date.now() : null;
  };

  const lane: InputLane = {
    user: (data) => {
      const bytes = encoder.encode(data);
      if (data !== "" && !isTerminalReport(data)) {
        noteUserBytes(sessionId, data);
        noteEscape(bytes);
      }
      send(bytes);
    },
    userBytes: (bytes) => {
      if (!isMouseReport(bytes)) {
        noteUserBytes(sessionId, bytes);
        noteEscape(bytes);
      }
      send(bytes);
    },
    reply: (data) => {
      if (Date.now() < dropRepliesBefore) return;
      send(encoder.encode(data));
    },
    typed: (bytes) => {
      if (disposed || bytes.length === 0) return Promise.resolve();
      noteUserBytes(sessionId, bytes);
      noteEscape(bytes);
      return new Promise((resolve, reject) => {
        inTurn({
          write: () => void sendBody(sessionId, bytes, sink.send).then(resolve, reject),
          drop: resolve,
        });
      });
    },
    payload: (bytes) => {
      noteEscape(bytes);
      return sendBody(sessionId, bytes, sink.send);
    },
    whenIdle: () => Promise.resolve(),
    beginExclusive: () => {
      holders += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders -= 1;
        if (holders > 0 || disposed) return;
        const queued = waiting;
        waiting = [];
        for (const held of queued) held.write();
      };
    },
    dropRepliesUntil: (deadlineMs) => {
      dropRepliesBefore = Math.max(dropRepliesBefore, deadlineMs);
    },
    escapeHangs: () => escaped,
    escapeTaken: () => {
      escaped = null;
    },
    dispose: () => {
      disposed = true;
      for (const held of waiting) held.drop();
      waiting = [];
      if (lanes.get(sessionId) === lane) lanes.delete(sessionId);
    },
  };
  lanes.set(sessionId, lane);
  return lane;
}
