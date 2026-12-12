/**
 * Asks the shell of a pane that came back where its prompt ends.
 *
 * tmux draws the screen for a tab that attaches and repeats none of the
 * shell's marks, so a prompt that waits there is text like any other. zsh and
 * bash have the mark of its end in the prompt itself, and draw that anew when
 * the terminal changes its size. So the size goes down by one row and comes
 * back: what the shell does then it does for every window that is resized, and
 * nothing is typed into the pane.
 *
 * Only a pane that waits at a prompt, as the host says at that moment, and only
 * where the size is this tab's own: with another terminal on the same session
 * the size can be that one's, and it would lose it.
 */
import { muxPaneState, resizeTerminal, type PaneStateDto } from "../lib/ipc";

/** The size comes back at the latest then, whether the shell answered or not. */
export const ANSWER_LIMIT_MS = 400;
/** tmux passes on only the last of two sizes that follow each other at once. */
export const LEAST_MS = 30;

export interface Size {
  cols: number;
  rows: number;
}

export interface AskOptions {
  /** Whether the end of the prompt is still not known. */
  wanted: () => boolean;
  /** The size of the terminal now; null once it is gone. */
  size: () => Size | null;
  query?: (sessionId: string) => Promise<PaneStateDto>;
  resize?: (sessionId: string, cols: number, rows: number) => Promise<void>;
}

/** Sessions that are asked now, with what is to be done once they answer. */
const asked = new Map<string, () => void>();

/** Whether a mark that comes now can be the answer. */
export const isAsked = (sessionId: string): boolean => asked.has(sessionId);

/** The shell said where its prompt ends. */
export function noteAnswer(sessionId: string): void {
  asked.get(sessionId)?.();
}

const after = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function askForPromptEnd(sessionId: string, options: AskOptions): Promise<void> {
  const { wanted, size, query = muxPaneState, resize = resizeTerminal } = options;
  if (asked.has(sessionId) || !size()) return;
  let answered = (): void => undefined;
  const answer = new Promise<void>((done) => {
    answered = done;
  });
  asked.set(sessionId, answered);
  try {
    const pane = await query(sessionId).catch(() => null);
    const own = size();
    if (!pane || !own || !wanted()) return;
    if (pane.state !== "prompt" || !pane.shellMarks) return;
    if (pane.size[0] !== own.cols || pane.size[1] !== own.rows || own.rows < 3) return;
    try {
      await resize(sessionId, own.cols, own.rows - 1);
      await after(LEAST_MS);
      await Promise.race([answer, after(ANSWER_LIMIT_MS - LEAST_MS)]);
    } finally {
      // The size it has now: the window can have changed meanwhile.
      const now = size();
      if (now) await resize(sessionId, now.cols, now.rows);
    }
    // The prompt is drawn once more for that, and its rows can have moved.
    await after(ANSWER_LIMIT_MS);
  } catch {
    // The connection is gone. The next one tells the host the size again.
  } finally {
    asked.delete(sessionId);
  }
}
