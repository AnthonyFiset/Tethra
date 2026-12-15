// A shell with no hook (cmd, fish, dash, …) is still a terminal. It says so
// once, with a mark the screen does not show, and the tab shows one hint
// instead of command blocks that never arrive.

export const PLAIN_SHELL_KEY = "blocks-unavailable";

export const PLAIN_SHELL_HINT = "Command blocks are unavailable for this shell.";

const INTRO = "\x1b]133;U;sh=";
const NAME = /^[a-z0-9]{1,16}$/;

/** Sessions whose shell has said it has no hook, before the tab can show that. */
const waiting = new Set<string>();

export function rememberPlainShell(sessionId: string): void {
  waiting.add(sessionId);
}

/** True once, when a hint is still waiting for the terminal to be on screen. */
export function consumePlainShell(sessionId: string): boolean {
  return waiting.delete(sessionId);
}

export function clearPlainShell(sessionId: string): void {
  waiting.delete(sessionId);
}

const scans = new Map<string, PlainShellMarks>();

/** True when this chunk carries a plain-shell mark. */
export function notePlainOutput(sessionId: string, bytes: Uint8Array): boolean {
  let scan = scans.get(sessionId);
  if (!scan) scans.set(sessionId, (scan = new PlainShellMarks()));
  return scan.feed(bytes) !== null;
}

/**
 * Finds `OSC 133 ; U ; sh=<name>` in a session's output. The name is what the
 * host launcher sanitized. A mark split across chunks is kept until it ends.
 */
export class PlainShellMarks {
  private held = "";

  feed(bytes: Uint8Array): string | null {
    this.held += latin1(bytes);
    const shell = this.take();
    if (shell === null && this.held.length > 64) {
      const at = this.held.lastIndexOf("\x1b");
      this.held = at >= 0 ? this.held.slice(at) : "";
    }
    return shell;
  }

  private take(): string | null {
    const at = this.held.indexOf(INTRO);
    if (at < 0) return null;
    const from = at + INTRO.length;
    const rest = this.held.slice(from);
    const bel = rest.indexOf("\x07");
    const st = rest.indexOf("\x1b\\");
    let end = -1;
    let width = 0;
    if (bel >= 0 && (st < 0 || bel < st)) {
      end = bel;
      width = 1;
    } else if (st >= 0) {
      end = st;
      width = 2;
    }
    if (end < 0) {
      this.held = this.held.slice(at);
      return null;
    }
    const name = rest.slice(0, end);
    this.held = this.held.slice(from + end + width);
    if (NAME.test(name)) return name;
    return this.take();
  }
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}
