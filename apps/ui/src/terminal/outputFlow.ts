/**
 * A session's output on its way into its terminal.
 *
 * Four things happen here that a plain `terminal.write` leaves out:
 *
 * - The output pump is told how much the terminal has parsed, so that it can
 *   make a program wait that prints faster than that.
 * - xterm refuses output while it has some 50 MB still to parse. That must
 *   not reach whoever handed the output over, and the user has to hear of it.
 * - What must happen at a certain place in the output (a prompt starts, the
 *   directory changes) happens there, and is late rather than lost when xterm
 *   refuses.
 * - A character whose bytes come in two pieces is handed over in one.
 */

import type { Terminal } from "@xterm/xterm";
import { terminalAck, terminalAckAll } from "../lib/ipc";

/** How much is acknowledged at once while output keeps coming. */
const ACK_BYTES = 256 * 1024;
/** How long a smaller rest waits for more. */
const ACK_WAIT_MS = 50;

const NOTHING = new Uint8Array(0);

/**
 * Where `bytes` ends if a character whose last bytes are still to come is
 * left out.
 *
 * xterm puts such a character together by itself, but not one that is cut
 * after a byte 0x80: it takes that byte for a missing one and drops the
 * character. Every dash, bullet and typographic quote is such a character
 * (E2 80 xx), and so are the joiner inside an emoji and the first smileys.
 */
export function endOfWholeCharacters(bytes: Uint8Array): number {
  const { length } = bytes;
  for (let back = 1; back <= 3 && back <= length; back++) {
    const byte = bytes[length - back];
    if ((byte & 0xc0) === 0x80) continue;
    const size = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return size > back ? length - back : length;
  }
  return length;
}

function joined(first: Uint8Array, second: Uint8Array): Uint8Array {
  const both = new Uint8Array(first.length + second.length);
  both.set(first);
  both.set(second, first.length);
  return both;
}

/** Ends whatever escape sequence the output before a gap left open. */
const CANCEL = "\u0018";

export interface FlowHost {
  sessionId: string;
  terminal: Pick<Terminal, "write">;
  /** Output was left out; `bytes` is how much. Said once the terminal has caught up. */
  onSkipped(bytes: number): void;
  /** The backend, which a test replaces. */
  ack?: typeof terminalAck;
  ackAll?: typeof terminalAckAll;
}

export interface OutputFlow {
  /**
   * Hand output to the terminal. `received` is how many bytes the pump sent
   * for it, which is more when something was filtered out. `onParsed` runs
   * once the terminal has parsed it, and never when it was left out.
   */
  write(output: Uint8Array, received: number, onParsed?: () => void): void;
  /** Run `then` when the terminal has parsed everything handed over so far. */
  after(then: () => void): void;
  /** A sequence of the app's own for the terminal, such as the end of a mode. */
  control(sequence: string): void;
  dispose(): void;
}

/**
 * Have the terminal parse now some of what it has queued, in a page that is
 * out of sight.
 *
 * xterm parses in timers, and WebKit gives a hidden page's timers a turn
 * about once a second: some 600 KB a second are parsed then. The pump makes
 * the program wait for that, so a build would crawl because its window is
 * minimized. The events that bring the output are not slowed down, so each
 * brings the parser a turn with it. A turn is as long as one in a timer is,
 * and what does not fit is left to the next.
 *
 * This reaches into xterm. Where the method has gone, its timers still come.
 */
function parseOutOfSight(terminal: Pick<Terminal, "write">): void {
  if (typeof document === "undefined" || !document.hidden) return;
  (
    terminal as unknown as { _core?: { _writeBuffer?: { _innerWrite?(): void } } }
  )._core?._writeBuffer?._innerWrite?.();
}

export function createOutputFlow(host: FlowHost): OutputFlow {
  const { sessionId, terminal, ack = terminalAck, ackAll = terminalAckAll } = host;
  /** Parsed and not acknowledged yet. */
  let parsed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Writes xterm has taken and not parsed. */
  let queued = 0;
  let skipped = 0;
  /** The next output follows a gap. */
  let afterGap = false;
  /** What xterm refused to put in its place. It runs when xterm has caught up. */
  let late: (() => void)[] = [];
  let disposed = false;
  /** The first bytes of a character that has not come whole yet. */
  let begun: Uint8Array = NOTHING;

  const tell = (): void => {
    clearTimeout(timer);
    timer = undefined;
    const bytes = parsed;
    parsed = 0;
    // A backend that has closed the session has nothing left to hold.
    if (bytes > 0) void ack(sessionId, bytes).catch(() => undefined);
  };
  const dealtWith = (bytes: number): void => {
    parsed += bytes;
    if (parsed >= ACK_BYTES) tell();
    else if (parsed > 0) timer ??= setTimeout(tell, ACK_WAIT_MS);
  };
  const caughtUp = (): void => {
    const due = late;
    late = [];
    for (const then of due) then();
    if (skipped === 0) return;
    const bytes = skipped;
    skipped = 0;
    host.onSkipped(bytes);
  };
  /** Whether xterm took it. */
  const push = (data: string | Uint8Array, then?: () => void): boolean => {
    // First, because right after a key xterm parses within the call.
    queued += 1;
    try {
      terminal.write(data, () => {
        queued -= 1;
        if (disposed) return;
        then?.();
        if (queued === 0) caughtUp();
      });
      return true;
    } catch {
      queued -= 1;
      return false;
    }
  };

  // The pump holds output only for a window that has acknowledged something.
  // What it sent before this terminal was there, nobody will acknowledge.
  void ackAll(sessionId).catch(() => undefined);

  return {
    write(arrived, received, onParsed) {
      const all = begun.length > 0 ? joined(begun, arrived) : arrived;
      const end = endOfWholeCharacters(all);
      const output = all.subarray(0, end);
      begun = end < all.length ? all.slice(end) : NOTHING;
      if (output.length === 0) {
        dealtWith(received);
        return;
      }
      if (afterGap && push(CANCEL)) afterGap = false;
      const taken =
        !afterGap &&
        push(output, () => {
          dealtWith(received);
          onParsed?.();
        });
      if (taken) {
        parseOutOfSight(terminal);
        return;
      }
      afterGap = true;
      skipped += received;
      dealtWith(received);
    },
    after(then) {
      // Behind one that is late, the next is late as well: they keep their order.
      if (late.length > 0 || !push("", then)) late.push(then);
    },
    control(sequence) {
      if (late.length > 0 || !push(sequence)) late.push(() => void push(sequence));
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      // What xterm had still to parse goes with it.
      void ackAll(sessionId).catch(() => undefined);
    },
  };
}
