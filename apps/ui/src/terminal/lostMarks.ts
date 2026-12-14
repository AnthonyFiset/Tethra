/**
 * Ends a command whose end was thrown away.
 *
 * Where its client is too slow tmux throws output away and draws the screen
 * anew, and what it only passes on goes with it: the shell's marks for the end
 * of the command and for the prompt behind it. The command would run on for
 * ever. So once that has happened and the output is calm, the host is asked
 * beside the PTY what the pane does. Only where it waits at its prompt, and
 * with its cursor where the terminal has it, the marks are made up for. How the
 * command ended nobody knows any more.
 */

import { muxPaneState } from "../lib/ipc";
import { deliverBlockEvent, type BlockEvent } from "./blockEvents";
import { paneBusy } from "./blocks";
import { getTerminalInstance, writeTerminal } from "./registry";

const ESC = "\u001b";

const mark = (phase: BlockEvent["phase"]): BlockEvent => ({
  kind: "block",
  phase,
  exit_code: null,
  command: null,
  integration: null,
});

/** `isCalm`: no output has come since this was called. */
export async function endLostCommand(
  sessionId: string,
  isCalm: () => boolean,
  query: typeof muxPaneState = muxPaneState,
): Promise<void> {
  if (paneBusy(sessionId).state !== "running") return;
  const pane = await query(sessionId).catch(() => null);
  const terminal = getTerminalInstance(sessionId);
  if (!terminal || pane?.state !== "prompt" || !pane.shellMarks) return;
  if (!isCalm() || paneBusy(sessionId).state !== "running") return;
  const { type, cursorX, cursorY } = terminal.buffer.active;
  if (type !== "normal" || cursorX === 0) return;
  if (pane.size[0] !== terminal.cols || pane.size[1] !== terminal.rows) return;
  if (pane.cursor[0] !== cursorX || pane.cursor[1] !== cursorY) return;
  const write = (text: string): void => writeTerminal(sessionId, new TextEncoder().encode(text), true);
  // The prompt begins at the start of the line, and the command ended there.
  write(`${ESC}7\r`);
  deliverBlockEvent(sessionId, mark("commandEnd"));
  deliverBlockEvent(sessionId, mark("promptStart"));
  write(`${ESC}8`);
  deliverBlockEvent(sessionId, mark("commandStart"));
}
