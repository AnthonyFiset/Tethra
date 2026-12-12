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
   * A paste or insert body. Never queued and never dropped; resolves when the
   * write has been handed to the PTY.
   */
  payload(bytes: Uint8Array): Promise<void>;
  /** Resolves when the lane holds no reply back. */
  whenIdle(): Promise<void>;
  /**
   * Hold the lane for a body sent in several pieces: until the returned
   * function is called, keys and replies wait and then leave in order.
   */
  beginExclusive(): () => void;
  /** Drop replies that arrive before `deadlineMs` (a `Date.now()` time). */
  dropRepliesUntil(deadlineMs: number): void;
  dispose(): void;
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
  let waiting: Uint8Array[] = [];
  let dropRepliesBefore = 0;
  let disposed = false;

  const send = (bytes: Uint8Array): void => {
    if (disposed || bytes.length === 0) return;
    if (holders > 0) waiting.push(bytes);
    else sink.user(bytes);
  };

  const lane: InputLane = {
    user: (data) => send(encoder.encode(data)),
    userBytes: (bytes) => send(bytes),
    reply: (data) => {
      if (Date.now() < dropRepliesBefore) return;
      send(encoder.encode(data));
    },
    payload: (bytes) => sendBody(sessionId, bytes, sink.send),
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
        for (const bytes of queued) sink.user(bytes);
      };
    },
    dropRepliesUntil: (deadlineMs) => {
      dropRepliesBefore = Math.max(dropRepliesBefore, deadlineMs);
    },
    dispose: () => {
      disposed = true;
      waiting = [];
      if (lanes.get(sessionId) === lane) lanes.delete(sessionId);
    },
  };
  lanes.set(sessionId, lane);
  return lane;
}
