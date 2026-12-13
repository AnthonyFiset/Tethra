import type { Terminal } from "@xterm/xterm";

import { drawBlockIcon } from "./blockIcons";

/**
 * The way back to the last row, for who has scrolled up: a button at the foot
 * of the terminal that says what has come since. It is there while the last row
 * is not, and never over a full-screen program, which has no rows to go back to.
 */
export interface EndButton {
  /** Says whether the last row is in view, as the rows stand now. */
  show(endInView: boolean): void;
  dispose(): void;
}

export interface EndButtonOptions {
  /** What holds the terminal. */
  surface: HTMLElement;
  terminal: Terminal;
  /** Goes to the last row, and gives the keyboard to the session. */
  go(): void;
  /** The number of the last command that was started. */
  newest(): number;
  /** How many were started after that one. */
  startedSince(number: number): number;
  mac: boolean;
}

/** What has come since the reader left the last row. */
export function newsText(commands: number, output: boolean): string {
  if (commands > 0) return commands === 1 ? "1 new command" : `${commands} new commands`;
  return output ? "New output" : "";
}

export function createEndButton(options: EndButtonOptions): EndButton {
  const { surface, terminal } = options;
  let button: HTMLButtonElement | null = null;
  let label: HTMLElement | null = null;
  /** What was last when the reader left it; null while it is in view. */
  let left: { command: number; row: ReturnType<Terminal["registerMarker"]> | null } | null = null;
  let said: string | null = null;

  function make(): HTMLButtonElement {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "tethra-to-end";
    el.title = `Go to the last row (${options.mac ? "⌘↓" : "Ctrl+Shift+↓"})`;
    el.appendChild(drawBlockIcon("toEnd"));
    label = document.createElement("span");
    el.appendChild(label);
    // The keyboard stays where it is: the press is all there is to do here.
    el.addEventListener("mousedown", (event) => event.preventDefault());
    el.addEventListener("click", () => options.go());
    return el;
  }

  function say(text: string): void {
    if (!button || !label || said === text) return;
    said = text;
    label.textContent = text;
    button.setAttribute("aria-label", text ? `Go to the last row. ${text}` : "Go to the last row");
  }

  function leave(): void {
    left?.row?.dispose();
    left = null;
    said = null;
    const focused = button !== null && button === document.activeElement;
    button?.remove();
    // It went under the keyboard: the session is where that belongs.
    if (focused) options.go();
  }

  return {
    show(endInView) {
      if (endInView) {
        if (left) leave();
        return;
      }
      if (!left) {
        left = { command: options.newest(), row: terminal.registerMarker(0) ?? null };
        button ??= make();
        surface.appendChild(button);
      }
      const { row } = left;
      const { baseY, cursorY } = terminal.buffer.normal;
      // Its row went out at the top of the scrollback: enough has come.
      const output = row !== null && (row.isDisposed || baseY + cursorY > row.line);
      say(newsText(options.startedSince(left.command), output));
    },
    dispose: leave,
  };
}
