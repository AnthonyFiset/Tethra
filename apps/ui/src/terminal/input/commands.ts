// The Edit menu's way to the text in a session's prompt box.
//
// The box is no ordinary text field, so the menu cannot act on it by itself:
// the app asks here first, and goes on to the terminal when the answer is no.

import { CommandEcho } from "../../sessions/commandEcho";

export type EditorCommand = "copy" | "cut" | "paste" | "selectAll";

/** Cmd+V is a key of the box and one of the menu bar: pressed once, pasted once. */
const echo = new CommandEcho();

const editors = new Map<string, (command: EditorCommand) => boolean>();

/** Called by the prompt box while it is on the page. Returns how to take it back. */
export function registerEditorCommands(
  sessionId: string,
  run: (command: EditorCommand) => boolean,
): () => void {
  editors.set(sessionId, run);
  return () => {
    if (editors.get(sessionId) === run) editors.delete(sessionId);
  };
}

/** False when the menu has just carried out what this press of a key asks for. */
export function acceptEditorKey(command: EditorCommand): boolean {
  return echo.accept(command, "keys", performance.now());
}

/**
 * Carries out `command` on the text in the session's prompt box, as the menu
 * asks. False when the box does not have the keyboard, or has nothing selected
 * to copy or cut.
 */
export function promptEditorCommand(sessionId: string, command: EditorCommand): boolean {
  const run = editors.get(sessionId);
  if (!run) return false;
  return !echo.accept(command, "menu", performance.now()) || run(command);
}
