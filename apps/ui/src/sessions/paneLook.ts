/**
 * What runs in a session, for a tab that is about to close.
 *
 * The shell's own marks are believed when they are signed: any program can
 * print one that says the shell is back at its prompt. Without them the
 * machine is asked, beside the terminal: nothing is typed into it.
 */
import { type PaneStateDto, muxPaneState } from "../lib/ipc";
import { getBlockChromeSnapshot, paneBusy } from "../terminal/blocks";
import type { Busy, Seen } from "./closeDecision";
import type { Pane } from "./tabState";

/** A tab that closes does not wait longer than this for a host to answer. */
export const LOOK_LIMIT_MS = 1_500;

export interface Sources {
  /** What the shell itself said, or null when it signs nothing. */
  shell: (sessionId: string) => Busy | null;
  machine: (sessionId: string) => Promise<PaneStateDto>;
}

/** What the shell's signed marks say, or null when there are none to go by. */
export function shellSays(sessionId: string): Busy | null {
  const live = getBlockChromeSnapshot(sessionId)?.blocks.find((block) => block.kind === "active");
  if (!live?.verified) return null;
  const { state, command } = paneBusy(sessionId);
  if (state === "unknown" || state === "idle") return { state };
  return command ? { state: "running", command } : { state: "running" };
}

const SOURCES: Sources = { shell: shellSays, machine: muxPaneState };

async function inTime(answer: Promise<PaneStateDto>): Promise<PaneStateDto | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOOK_LIMIT_MS);
  });
  return Promise.race([answer.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/**
 * What is known of a connected pane. It is known at once when the shell says
 * that it is idle, or that something runs on this computer.
 */
export function lookInto(pane: Pane, { shell, machine }: Sources = SOURCES): Seen | Promise<Seen> {
  const sessionId = pane.sessionId ?? "";
  const here = pane.kind !== "terminal";
  const said = shell(sessionId);
  const sure = said && said.state !== "unknown" ? said : null;
  const inTmux = !here && Boolean(pane.muxName);
  // Whether the host can keep what runs is for the host to say.
  if (sure && (here || sure.state === "idle")) return { ...sure, outlivesTab: inTmux };
  return inTime(machine(sessionId)).then((answer): Seen => {
    switch (answer?.state) {
      case "gone":
        // The shell in the tab says that something runs, and no session of the
        // tab's name is there: tmux could not start, and the shell runs without.
        return sure ? { ...sure, outlivesTab: false } : { state: "gone", outlivesTab: false };
      case "noTmux":
        return { ...(sure ?? { state: "unknown" }), outlivesTab: false };
      case "running":
      case "tui":
        return sure
          ? { ...sure, outlivesTab: inTmux }
          : { state: "running", command: answer.command, outlivesTab: inTmux };
      case "prompt":
        return { ...(sure ?? { state: "idle" }), outlivesTab: inTmux };
      default:
        return { ...(sure ?? { state: "unknown" }), outlivesTab: inTmux };
    }
  });
}

/** Whether a program is known to run, by whatever the terminal has heard. */
export function seemsToRun(pane: Pane): boolean {
  const { state } = paneBusy(pane.sessionId ?? "");
  return state === "running" || state === "tui";
}
