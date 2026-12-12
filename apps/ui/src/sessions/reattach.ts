/**
 * What a tab does once it has reattached to a tmux session.
 *
 * tmux redraws the screen for the new client and replays none of the shell's
 * marks, so the tab cannot tell whether the pane waits at its prompt, runs a
 * program or shows a full-screen one. Nothing may be typed into the pane to
 * find out: a key would run a half-typed command, or answer the question a
 * program is asking. The host is asked instead, beside the PTY, and what it
 * says becomes a provisional state that the shell's first real mark replaces.
 */
import { muxPaneState, type PaneStateDto } from "../lib/ipc";
import { seedPromptState } from "../terminal/blocks";
import { deliverPlace } from "../terminal/registry";

/** The redraw is over once no output has arrived for this long. */
export const REATTACH_QUIET_MS = 150;

/**
 * How long after attaching the host is asked at the latest: for a pane that
 * redraws nothing, and for one that never stops printing.
 */
export const REATTACH_LIMIT_MS = 1000;

/** No more lines than this come from what a host keeps, whatever the scrollback holds. */
export const KEPT_ROWS_MAX = 5000;

/** The state of a pane's prompt for the time before the shell's first mark. */
export interface PromptSeed {
  state: "prompt" | "running" | "tui";
  /**
   * Name of the program in the foreground, as the host reported it. The
   * program chose it: show it only through the display filter.
   */
  command?: string;
}

/**
 * The provisional state a host's answer stands for, or null when the answer
 * is no ground for one: the host could not say, the session is gone, or the
 * shell has no hooks. Nothing would ever replace the state then, and the tab
 * would go on showing what was true a moment after it attached.
 */
export function seedFromPaneState(pane: PaneStateDto): PromptSeed | null {
  if (!pane.shellMarks) return null;
  switch (pane.state) {
    case "prompt":
      // The shell's own name is not a command anybody ran.
      return { state: "prompt" };
    case "running":
    case "tui":
      return pane.command ? { state: pane.state, command: pane.command } : { state: pane.state };
    default:
      return null;
  }
}

/** One reattached terminal, from the moment it attached until it has a state. */
export interface ReattachSeeding {
  /** Output arrived: the redraw is still going. */
  noteOutput(): void;
  /** The shell itself said where it is. That beats anything the host can say. */
  noteShellMark(): void;
  /** The terminal closed. */
  cancel(): void;
}

export interface ReattachSeedingOptions {
  /** Asks the host about the pane. Never by way of the PTY. */
  query?: (sessionId: string) => Promise<PaneStateDto>;
  /** Takes the provisional state. */
  apply?: (sessionId: string, seed: PromptSeed) => void;
  /** Takes the directory of the pane, which the shell reports with its next prompt. */
  place?: (sessionId: string, directory: string) => void;
  /** False once the terminal is gone: then nothing is asked and nothing applied. */
  isLive?: () => boolean;
  /** Called once, when there is nothing left to wait for. */
  onSettled?: () => void;
}

/**
 * Start watching a terminal that has just reattached to the tmux session
 * behind `sessionId`. Feed it the terminal's events; it asks the host once,
 * when the redraw has gone quiet, unless the shell speaks first.
 */
export function seedAfterReattach(
  sessionId: string,
  options: ReattachSeedingOptions = {},
): ReattachSeeding {
  const query = options.query ?? muxPaneState;
  const apply = options.apply ?? applyPromptSeed;
  const place = options.place ?? showDirectory;
  const isLive = options.isLive ?? (() => true);

  let asked = false;
  let settled = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const limit = setTimeout(() => void ask(), REATTACH_LIMIT_MS);

  function stopWaiting(): void {
    clearTimeout(quiet);
    clearTimeout(limit);
  }

  function settle(): void {
    if (settled) return;
    settled = true;
    stopWaiting();
    options.onSettled?.();
  }

  async function ask(): Promise<void> {
    if (asked || settled) return;
    asked = true;
    stopWaiting();
    // A host that cannot be asked leaves the tab as it is.
    const pane = isLive()
      ? await new Promise<PaneStateDto>((resolve) => resolve(query(sessionId))).catch(() => null)
      : null;
    // A mark that arrived while the host was being asked has settled this.
    if (settled) return;
    const seed = pane && isLive() ? seedFromPaneState(pane) : null;
    settle();
    if (!pane || !seed) return;
    if (pane.cwd) place(sessionId, pane.cwd);
    apply(sessionId, seed);
  }

  return {
    noteOutput() {
      if (asked || settled) return;
      clearTimeout(quiet);
      quiet = setTimeout(() => void ask(), REATTACH_QUIET_MS);
    },
    noteShellMark: settle,
    cancel: settle,
  };
}

/** Shows where the pane is. The shell has not signed it, so nothing is done there (`actionCwd`). */
export function showDirectory(sessionId: string, path: string): void {
  deliverPlace(sessionId, { kind: "cwd", host: "", path, verified: false });
}

/** Hands the provisional state to the block tracker, which drops it once the shell has sent a mark. */
function applyPromptSeed(sessionId: string, seed: PromptSeed): void {
  seedPromptState(sessionId, seed);
}
