/**
 * A session's output on its way into its terminal.
 *
 * Three things happen here that a plain `terminal.write` leaves out:
 *
 * - The output pump is told how much the terminal has parsed, so that it can
 *   make a program wait that prints faster than that.
 * - xterm refuses output while it has some 50 MB still to parse. That must
 *   not reach whoever handed the output over, and the user has to hear of it.
 * - What must happen at a certain place in the output (a prompt starts, the
 *   directory changes) happens there, and is late rather than lost when xterm
 *   refuses.
 */

import type { Terminal } from "@xterm/xterm";
import { terminalAck, terminalAckAll } from "../lib/ipc";

/** How much is acknowledged at once while output keeps coming. */
const ACK_BYTES = 256 * 1024;
/** How long a smaller rest waits for more. */
const ACK_WAIT_MS = 50;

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
    write(output, received, onParsed) {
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
