// The Edit menu's way to the text in a session's prompt box.
//
// The box is no ordinary text field, so the menu cannot act on it by itself:
// the app asks here first, and goes on to the terminal when the answer is no.

import { CommandEcho } from "../../sessions/commandEcho";
import type { PasteSource } from "../paste";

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

type InsertText = (text: string, source: PasteSource) => boolean;

const lines = new Map<string, InsertText>();

/** Called by the prompt box while it is on the page. Returns how to take it back. */
export function registerPromptLine(sessionId: string, insert: InsertText): () => void {
  lines.set(sessionId, insert);
  return () => {
    if (lines.get(sessionId) === insert) lines.delete(sessionId);
  };
}

/**
 * Puts text at the cursor of the line in the session's prompt box, behind all
 * that stands there and the shell may not have yet. False when there is no
 * line: the session has no box, or a program runs in it.
 */
export function promptInsertText(sessionId: string, text: string, source: PasteSource): boolean {
  return lines.get(sessionId)?.(text, source) ?? false;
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
