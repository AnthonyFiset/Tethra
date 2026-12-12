/**
 * What closing a tab does to what runs in it.
 *
 * Two rules come before everything else. What the app cannot see is never
 * ended: a host keeps it, and on this computer, where nothing can keep it, the
 * user is asked. And what is seen to run is ended only when the user says so,
 * in the question or in the settings.
 */
import type { CloseRunningPref } from "../lib/prefs";
import { displaySafe } from "../terminal/pure/displaySafe";
import type { CloseVerdict, Pane } from "./tabState";

/** What is known of a session at the moment its tab is to be closed. */
export type Busy =
  | { state: "idle" }
  | { state: "running"; command?: string }
  | { state: "unknown" }
  /** There is nothing any more. */
  | { state: "gone" };

/** What is known of a pane, and whether its host goes on with the session without it. */
export type Seen = Busy & { outlivesTab: boolean };

export type CloseDecision = CloseVerdict | "ask";

/** What the user wants: a tab closed, its session left running, or its session ended. */
export type CloseWish = "close" | "detach" | "end";

type Closing = Pick<Pane, "kind" | "muxName" | "projectId" | "status" | "everConnected" | "restored">;

/** Whether closing the pane takes knowing what runs in it. */
export function needsLook(pane: Closing): boolean {
  return pane.kind !== "sftp" && !pane.projectId && pane.status.s === "connected";
}

/**
 * The fate of one pane. `seen` is for a pane that `needsLook`: whatever is
 * connected no longer, nobody can look into.
 */
export function closeDecision(
  pane: Closing,
  seen: Seen | undefined,
  pref: CloseRunningPref,
  wish: CloseWish = "close",
): CloseDecision {
  // A project's session is ended in the list of running ones, not with a tab.
  if (pane.kind === "sftp" || pane.projectId) return "goes";

  if (pane.status.s !== "connected" || !seen) {
    const { status } = pane;
    const began = pane.everConnected || pane.restored;
    const over = status.s === "ended" || (status.s === "failed" && status.what === "start");
    if (pane.kind !== "terminal" || !pane.muxName || !began || over) return "goes";
    if (wish === "end") return "endAsked";
    return status.s === "detached" ? "keep" : "keepUnseen";
  }

  if (seen.state === "gone") return "goes";
  if (seen.outlivesTab) {
    if (wish === "end") return "endAsked";
    if (wish === "detach") return "keep";
    if (seen.state === "idle") return "end";
    if (seen.state === "unknown") return "keepUnseen";
    return pref === "ask" ? "ask" : pref === "end" ? "endAsked" : "keep";
  }
  // It cannot go on by itself, so a wish to keep it is a question as well.
  if (seen.state === "idle" || wish === "end") return "goes";
  return seen.state === "running" && pref === "end" && wish === "close" ? "goes" : "ask";
}

/** A pane the user is asked about. */
export interface AskedPane {
  /** What runs, as whoever reported it calls it. Unset when nobody knows. */
  readonly command?: string;
  /** Where, in words: the host's name, or unset for this computer. */
  readonly host?: string;
  /** It can go on without its tab. */
  readonly outlivesTab: boolean;
  /** Something is seen to run. Otherwise it is not known. */
  readonly running: boolean;
}

export interface CloseQuestion {
  title: string;
  sentences: string[];
  /** Each can be left running: the first choice is to do that. */
  canKeep: boolean;
  /** What the button that ends something says. */
  endLabel: string;
}

/** Longer than that nobody reads a command to know which one it is. */
const COMMAND_MAX = 60;
/** More of them do not fit a question. */
const LISTED = 5;

function sentence({ command, host, outlivesTab, running }: AskedPane, alone: boolean): string {
  const place = host === undefined ? "on this computer" : `on ${displaySafe(host, 60)}`;
  const name = command?.trim() ? `“${displaySafe(command.trim(), COMMAND_MAX)}”` : "A program";
  const what = running
    ? `${name} is still running ${place}.`
    : `Tethra cannot see whether something is still running ${place}.`;
  if (outlivesTab) return alone ? what : `${what} It goes on there.`;
  return `${what} Closing the tab ends it.`;
}

/** The one question about everything that is closed in one go. */
export function closeQuestion(asked: readonly AskedPane[]): CloseQuestion {
  const canKeep = asked.every((pane) => pane.outlivesTab);
  const one = asked.length === 1;
  const listed = asked.slice(0, LISTED).map((pane) => sentence(pane, canKeep));
  const rest = asked.length - listed.length;
  if (rest > 0) listed.push(`${rest} more like ${rest === 1 ? "this" : "these"}.`);
  return {
    title: canKeep
      ? one
        ? "Keep it running?"
        : "Keep them running?"
      : one
        ? "Close this tab?"
        : "Close these tabs?",
    sentences: listed,
    canKeep,
    endLabel: canKeep ? (one ? "End session" : "End sessions") : "Close anyway",
  };
}

export type CloseAnswer = "keep" | "end";

/**
 * The verdict for a pane the user was asked about. Where not everything can go
 * on, "end" is about what cannot: the rest is left running, as the question
 * says.
 */
export function answered(
  pane: Pick<AskedPane, "outlivesTab">,
  canKeep: boolean,
  answer: CloseAnswer,
): CloseVerdict {
  if (!pane.outlivesTab) return "goes";
  return canKeep && answer === "end" ? "endAsked" : "keep";
}

/** What the user is told once tabs are closed. */
export interface ClosedNotice {
  text: string;
  /** Sessions were left running: this ends them. */
  endLabel?: string;
}

export function closedNotice(
  closed: readonly { verdict: CloseVerdict; host?: string }[],
): ClosedNotice {
  const kept = closed.filter(({ verdict }) => verdict === "keep" || verdict === "keepUnseen");
  const hosts = new Set(kept.map(({ host }) => host));
  const where = hosts.size === 1 ? `on ${displaySafe([...hosts][0] ?? "its host", 60)}` : "on their hosts";
  if (kept.length > 1) return { text: `${kept.length} sessions kept ${where}.`, endLabel: "End them" };
  if (kept.length === 1) {
    const unseen = kept[0].verdict === "keepUnseen";
    return {
      text: `Session kept ${where}.${unseen ? " Tethra could not see what runs in it." : ""}`,
      endLabel: "End it",
    };
  }
  if (closed.length > 1) return { text: `${closed.length} tabs closed.` };
  return { text: closed[0]?.verdict === "endAsked" ? "Tab closed. Its session ends in a moment." : "Tab closed." };
}
