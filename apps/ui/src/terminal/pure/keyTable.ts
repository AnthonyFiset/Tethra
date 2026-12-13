/**
 * The keys Tethra decides about before xterm sees them. Pure: the caller does
 * what the answer says. Option chords have a table of their own
 * (pure/optionKey.ts).
 */

/** The fields of a key event that a chord is told by. */
export interface ChordEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

export type KeyAction =
  /** Type these characters. */
  | { kind: "send"; data: string }
  /** Select everything in the terminal. */
  | { kind: "selectAll" }
  /** A chord of the app: its menu or a shortcut of the window has it. */
  | { kind: "app" }
  /** A key like any other: xterm encodes it. */
  | { kind: "terminal" };

/** Cmd held, and no modifier that makes it another chord. */
function commandOnly(ev: ChordEvent): boolean {
  return ev.metaKey && !ev.ctrlKey && !ev.altKey;
}

/** A way to go from one pane to the one beside it. */
export type PaneDirection = "left" | "right" | "up" | "down";

const ARROWS = new Map<string, PaneDirection>([
  ["ArrowLeft", "left"],
  ["ArrowRight", "right"],
  ["ArrowUp", "up"],
  ["ArrowDown", "down"],
]);

/** The way that a key asks to go between panes: Option+Cmd with an arrow, elsewhere Ctrl+Alt. */
export function paneStep(ev: ChordEvent, mac: boolean): PaneDirection | undefined {
  const held = ev.altKey && !ev.shiftKey && (mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey);
  return held ? ARROWS.get(ev.key) : undefined;
}

/**
 * Where a key asks for another pane. On a Mac that is Cmd+D and Shift+Cmd+D,
 * as in other terminals. Elsewhere Ctrl+D ends a shell, so it is Ctrl+Shift
 * with D and E. The chords with a backslash work everywhere.
 */
export function splitStep(ev: ChordEvent, mac: boolean): "right" | "down" | undefined {
  if (ev.altKey || !(mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey)) return undefined;
  // With Shift, a US keyboard reports the other character of the key.
  if (ev.key === "\\" || ev.key === "|") return ev.shiftKey ? "down" : "right";
  const key = ev.key.toLowerCase();
  if (mac) return key === "d" ? (ev.shiftKey ? "down" : "right") : undefined;
  if (!ev.shiftKey) return undefined;
  return key === "d" ? "right" : key === "e" ? "down" : undefined;
}

/** The line-editing chords of every text field on a Mac, as a shell knows them. */
const COMMAND_SENDS = new Map([
  ["Backspace", "\u0015"], // delete to the start of the line
  ["ArrowLeft", "\u0001"], // start of the line
  ["ArrowRight", "\u0005"], // end of the line
]);

/** `mac` says whether Cmd is the app's modifier; elsewhere it is nobody's. */
export function keyAction(ev: ChordEvent, mac: boolean): KeyAction {
  // Shift+Enter is a new line that does not submit. ESC CR is what Claude
  // Code, Codex, OpenCode, zsh and bash read that way, and the only form that
  // tmux passes on in every setting.
  if (ev.key === "Enter" && ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    return { kind: "send", data: "\u001b\r" };
  }
  if (paneStep(ev, mac) || splitStep(ev, mac)) return { kind: "app" };
  if (!mac || !commandOnly(ev)) return { kind: "terminal" };
  if (!ev.shiftKey) {
    const data = COMMAND_SENDS.get(ev.key);
    if (data !== undefined) return { kind: "send", data };
    if (ev.key.toLowerCase() === "a") return { kind: "selectAll" };
  }
  return { kind: "app" };
}

/** One step larger, one step smaller, or back to the standard size. */
export type ZoomStep = 1 | -1 | 0;

/**
 * The step a key asks for, if it is a zoom key. Shift is let through: on many
 * layouts the plus sign or the equals sign needs it.
 */
export function zoomStep(ev: ChordEvent, mac: boolean): ZoomStep | undefined {
  if (!mac || !commandOnly(ev)) return undefined;
  if (ev.key === "=" || ev.key === "+") return 1;
  if (ev.key === "-") return -1;
  if (ev.key === "0") return 0;
  return undefined;
}
