// What becomes of the screen when it is erased.

import type { IDisposable, Terminal } from "@xterm/xterm";
import { keepEndAbove, waitingPromptRow } from "./blocks";

/** What xterm does with a line that leaves the screen upwards, and the look of
 * the empty one that comes in below. Its own types do not name them. */
interface Core {
  scroll?(attributes: unknown): void;
  _inputHandler?: { _eraseAttrData?(): unknown };
}

/** The sessions whose user pressed Ctrl+L, until the screen is erased. */
const asked = new Set<string>();

/** The user pressed Ctrl+L. */
export function noteClearAsked(sessionId: string): void {
  asked.add(sessionId);
}

/**
 * Ctrl+L, and a selection on rows that are erased.
 *
 * With Ctrl+L at its prompt the user wants an empty screen, not to lose what is
 * on it: the rows above the prompt go to the scrollback before the shell erases
 * them. tmux does the same with its own history. Whatever else erases the screen
 * draws it anew or, as `clear`, was run to empty it, and behaves as in every
 * terminal.
 */
export function watchErasing(sessionId: string, terminal: Terminal): IDisposable {
  /** The selected text when rows of it were erased. */
  let erased: string | null = null;

  const keepRows = (): void => {
    if (!asked.delete(sessionId)) return;
    const prompt = waitingPromptRow(sessionId);
    const { baseY, type } = terminal.buffer.active;
    if (prompt === null || type !== "normal") return;
    const core = (terminal as { _core?: Core })._core;
    const look = core?._inputHandler?._eraseAttrData?.();
    if (!core?.scroll || look === undefined) return;
    for (let left = prompt - baseY; left > 0; left--) core.scroll(look);
  };

  const heard = [
    terminal.parser.registerCsiHandler({ final: "J" }, ([what = 0]) => {
      const { cursorX, cursorY } = terminal.buffer.active;
      // tmux begins with the second row, and erases the first one after that.
      if (what === 2 || (what === 0 && cursorX === 0 && cursorY <= 1)) {
        keepRows();
        const { type, baseY: top } = terminal.buffer.active;
        if (type === "normal") keepEndAbove(sessionId, terminal, top);
      }
      const { baseY } = terminal.buffer.active;
      const selected = terminal.getSelectionPosition();
      if (selected && what !== 3) {
        const from = what === 0 ? baseY + cursorY : baseY;
        const to = what === 1 ? baseY + cursorY : baseY + terminal.rows - 1;
        if (selected.start.y <= to && selected.end.y >= from) erased ??= terminal.getSelection();
      }
      return false;
    }),
    // A program may have drawn the same text there again in the meantime.
    terminal.onWriteParsed(() => {
      if (erased === null) return;
      const before = erased;
      erased = null;
      if (terminal.getSelection() !== before) terminal.clearSelection();
    }),
  ];
  return {
    dispose: () => {
      asked.delete(sessionId);
      heard.forEach((one) => one.dispose());
    },
  };
}
