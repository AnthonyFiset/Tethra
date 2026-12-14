/**
 * What a pane says about its connection, and what the user can do about it.
 *
 * Only what is known: an exit status that is tmux's and not the shell's never
 * gets here, and what another machine wrote goes through displaySafe.
 */
import type { AgentAttentionState } from "../lib/generated/AgentAttentionState";
import { displaySafe } from "../terminal/pure/displaySafe";
import { MAX_AUTO_ATTEMPTS, type Pane } from "./tabState";

/**
 * - `retry`: connect now, or once more.
 * - `restart`: a new shell in this pane.
 * - `reattach`: back to the session that goes on at the host.
 * - `endSession`: end that session and close the pane.
 * - `editHost`: its address, its user, its key.
 */
export type PaneActionId = "retry" | "restart" | "reattach" | "endSession" | "editHost" | "close";

export interface PaneAction {
  id: PaneActionId;
  label: string;
}

export interface PaneNotice {
  tone: "busy" | "quiet" | "danger";
  /** What happened. */
  title: string;
  /** Why, and what helps. */
  detail?: string;
  /** The first one is the one most people want. */
  actions: PaneAction[];
}

const CLOSE: PaneAction = { id: "close", label: "Close" };
const EDIT_HOST: PaneAction = { id: "editHost", label: "Edit host" };
const ERROR_MAX = 240;
const SIGNAL_MAX = 24;

/** The errors people meet most, in plain words and with what to do. `editHost`: the answer may be there. */
const KNOWN: readonly { when: RegExp; say: string; editHost?: boolean }[] = [
  {
    when: /authentication failed/i,
    say: "The host did not accept the login. Check the user name, password or key.",
    editHost: true,
  },
  {
    when: /credentials not available/i,
    say: "This device has no password or key for the host. Add one in its settings.",
    editHost: true,
  },
  { when: /invalid private key/i, say: "Its private key cannot be read. Choose another one.", editHost: true },
  {
    when: /host key changed|host key mismatch/i,
    say: "The host shows another key than last time, so Tethra did not connect. Make sure it is the right machine.",
  },
  { when: /host key/i, say: "The host's key was not accepted, so Tethra did not connect." },
  { when: /^host not found|missing from the vault/i, say: "It is no longer in the vault." },
  { when: /vault is locked/i, say: "The vault was locked. Unlock it and try again." },
  {
    when: /connection refused/i,
    say: "Nothing answers on that port. Check the port, and that SSH is running there.",
    editHost: true,
  },
  {
    when: /lookup address|nodename nor servname|name or service not known|no such host/i,
    say: "The address was not found. Check its spelling and your network.",
    editHost: true,
  },
  {
    when: /timed? ?out|deadline/i,
    say: "The host did not answer. Check that it is on and can be reached from here.",
    editHost: true,
  },
  {
    when: /unreachable|no route to host/i,
    say: "The host cannot be reached from this network.",
  },
];

/** `error` in plain words. One that is not known is shown as it came. */
function plain(error: string): { say: string; editHost: boolean } {
  const known = KNOWN.find(({ when }) => when.test(error));
  if (known) return { say: known.say, editHost: Boolean(known.editHost) };
  return { say: displaySafe(error, ERROR_MAX), editHost: true };
}

function seconds(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

/**
 * The notice of a pane, or null while there is nothing to say: it is
 * connected, or connects for the first time. `place` is what the user calls
 * the machine, `now` the wall clock.
 */
export function paneNotice(
  pane: Pick<Pane, "kind" | "status" | "everConnected" | "hostId">,
  place: string,
  now: number,
): PaneNotice | null {
  const { status } = pane;
  const local = pane.kind === "local";
  switch (status.s) {
    case "connected":
      return null;
    case "connecting":
      if (!pane.everConnected || local) return null;
      return {
        tone: "busy",
        title: `Connecting to ${place} again…`,
        detail: status.attempt > 0 ? `Attempt ${status.attempt} of ${MAX_AUTO_ATTEMPTS}.` : undefined,
        actions: [CLOSE],
      };
    case "paused":
      return {
        tone: "quiet",
        title: "Paused while the vault is locked",
        detail: local ? undefined : `It connects to ${place} again once the vault is unlocked.`,
        actions: [CLOSE],
      };
    case "waiting": {
      const again = `Trying again in ${seconds(status.retryAt, now)} s, attempt ${status.attempt} of ${MAX_AUTO_ATTEMPTS}.`;
      return {
        tone: "busy",
        title: `The connection to ${place} was lost`,
        detail: status.why ? `${plain(status.why).say} ${again}` : again,
        actions: [{ id: "retry", label: "Connect now" }, CLOSE],
      };
    }
    case "detached":
      return {
        tone: "quiet",
        title: "Detached",
        detail: `The session goes on at ${place}, also when you close this tab.`,
        actions: [
          { id: "reattach", label: "Reattach" },
          { id: "endSession", label: "End session" },
          CLOSE,
        ],
      };
    case "ended": {
      const how = status.signal
        ? ` (signal ${displaySafe(status.signal, SIGNAL_MAX)})`
        : status.status === null
          ? ""
          : ` (exit ${status.status})`;
      return {
        tone: "quiet",
        title: `Session ended${how}`,
        actions: [{ id: "restart", label: "New session" }, CLOSE],
      };
    }
    case "failed": {
      if (status.what === "start") {
        return {
          tone: "danger",
          title: `The session ended as soon as it started${status.error ? ` (${status.error})` : ""}`,
          detail: local
            ? "Check the login shell of your account."
            : `Check the login shell of your account on ${place}.`,
          actions: [{ id: "retry", label: "Try again" }, CLOSE],
        };
      }
      const { say, editHost } = status.error ? plain(status.error) : { say: undefined, editHost: false };
      if (status.what === "lost") {
        return {
          tone: "danger",
          title: `The connection to ${place} was lost`,
          detail: say,
          actions: [
            { id: "retry", label: "Connect again" },
            ...(status.permanent && editHost ? [EDIT_HOST] : []),
            CLOSE,
          ],
        };
      }
      return {
        tone: "danger",
        title: local ? "The shell could not be started" : `Couldn’t connect to ${place}`,
        detail: say,
        actions: [
          { id: "retry", label: "Try again" },
          ...(editHost && !local ? [EDIT_HOST] : []),
          CLOSE,
        ],
      };
    }
  }
}

/**
 * The dot of a pane in the list of sessions. A program's own state counts
 * while there is a connection; without one the last thing it said is old news,
 * and the green of "running" would be wrong.
 */
export function paneDot(
  pane: Pick<Pane, "status">,
  program: AgentAttentionState | undefined,
): AgentAttentionState | undefined {
  switch (pane.status.s) {
    case "connected":
      return program;
    case "failed":
      return "failed";
    default:
      return "waiting";
  }
}
