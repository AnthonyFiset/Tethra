/**
 * Keeps the number of rows while a full-screen program takes the screen or
 * gives it back.
 *
 * The app's input box goes when such a program starts and returns when it has
 * ended, so the terminal gets other room just as the program draws its first
 * screen. The program has read its size before that, and what it sends first
 * is made for that size. Above all it sets the scroll region to the rows it
 * knows of. In a terminal that has grown meanwhile the region ends above the
 * last rows; it stays there when the program draws again for its new size, and
 * the screen loses its top rows to the scrolling at the region's end.
 *
 * So the rows change only when the program has drawn its screen and has been
 * quiet for a moment. On the way back the size waits in the same way, because
 * the next program may start at once.
 */

import type { IBuffer, Terminal } from "@xterm/xterm";

/** Output that has stopped for this long is complete. */
const QUIET_MS = 50;
/** The longest wait for output to stop: some programs draw all the time. */
const BUSY_MS = 300;
/** The longest wait in all, for a program that takes long to start or shows nothing. */
const START_MS = 2000;

/** What happens to the screen: a full-screen program takes it, or gives it back. */
export type Handover = "taken" | "givenBack";

export interface SizeHold {
  /** Whether the number of rows has to stay for now. */
  active(): boolean;
  begin(handover: Handover): void;
  dispose(): void;
}

/** What a program has shown so far: at most some lines below its command, or a screen. */
type Output = "nothing" | "lines" | "screen";

/** `released` is called at the end of each hold, when the rows may change. */
export function createSizeHold(terminal: Terminal, released: () => void): SizeHold {
  let hold:
    | {
        /** Ends at this time at the latest. A later handover does not move it. */
        last: number;
        /** Set while the program has yet to draw its screen. */
        output?: () => Output;
        /** Set once the output counts: the latest end for a busy program. */
        busyUntil?: number;
      }
    | undefined;
  let timer: number | undefined;

  const releaseIn = (ms: number): void => {
    if (!hold) return;
    const until = Math.min(hold.last, hold.busyUntil ?? hold.last);
    window.clearTimeout(timer);
    timer = window.setTimeout(
      () => {
        hold = undefined;
        released();
      },
      Math.max(0, Math.min(ms, until - Date.now())),
    );
  };

  const parsed = terminal.onWriteParsed(() => {
    if (!hold) return;
    const output = hold.output?.() ?? "screen";
    if (output === "nothing") return;
    hold.busyUntil ??= Date.now() + BUSY_MS;
    if (output === "screen") {
      hold.output = undefined;
      releaseIn(QUIET_MS);
    } else {
      // A command that only prints may be over in a moment, and then the size
      // is right as it is.
      releaseIn(BUSY_MS);
    }
  });

  return {
    active: () => hold !== undefined,
    begin(handover) {
      const now = Date.now();
      const last = hold?.last ?? now + START_MS;
      if (handover === "taken") {
        hold = { last, output: outputSince(terminal) };
        releaseIn(START_MS);
      } else {
        hold = { last, busyUntil: now + BUSY_MS };
        releaseIn(QUIET_MS);
      }
    },
    dispose() {
      window.clearTimeout(timer);
      parsed.dispose();
    },
  };
}

/** A look at what the program has shown from here on. */
function outputSince(terminal: Terminal): () => Output {
  const { normal } = terminal.buffer;
  const line = normal.baseY + normal.cursorY;
  const column = normal.cursorX;
  // The cursor is below the command now.
  const command = textOf(normal, line - 1);
  return () => {
    const { active } = terminal.buffer;
    // The alternate screen is empty at first.
    if (active.type === "alternate") {
      return screenText(active, terminal.rows).some((text) => text) ? "screen" : "nothing";
    }
    // Inside tmux a program draws on the normal screen, over the command and
    // all the rest. One that only prints leaves the command above its lines.
    if (
      textOf(normal, line - 1) !== command &&
      !screenText(normal, terminal.rows).includes(command)
    ) {
      return "screen";
    }
    const now = normal.baseY + normal.cursorY;
    return now > line || (now === line && normal.cursorX > column) ? "lines" : "nothing";
  };
}

function screenText(buffer: IBuffer, rows: number): string[] {
  return Array.from({ length: rows }, (_, y) => textOf(buffer, buffer.baseY + y));
}

function textOf(buffer: IBuffer, line: number): string {
  return buffer.getLine(line)?.translateToString(true) ?? "";
}
