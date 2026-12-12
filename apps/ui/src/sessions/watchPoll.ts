// Asks hosts whether one of their detached sessions wants attention.
//
// An attached session says so through its own terminal. A detached one has
// tmux on the host to note it down, and the host is asked for the notes every
// few seconds. Hosts are asked side by side, each at its own pace: one that is
// slow or out of reach holds up nobody, and is asked less and less often.
//
// tmux also notes down what rings while a session is attached, and a question
// clears its notes. So an attached session is asked about as well, but only
// once there may be a note: without that, what the user has heard long ago
// would be news after the app was locked or started again.
import type { SessionWatchDto } from "../lib/generated/SessionWatchDto";
import { pollSessionWatches } from "../lib/ipc";

/** How often a host is asked, and how often `round` is to be called. */
export const WATCH_INTERVAL_MS = 5_000;

/** How long a host is left alone after one, two, three and more failures. */
const AFTER_FAILURE_MS = [10_000, 30_000, 60_000] as const;

/** A timer is never exactly on time. A round may come this much early. */
const EARLY_MS = 250;

/**
 * The first answer about a session that was seen attached this recently is
 * about then, and no news: the user has seen what rang. An answer that comes
 * later, from a host that was out of reach, is passed on.
 */
const JUST_SEEN_MS = 8_000;

export interface WatchedSession {
  hostId: string;
  muxSession: string;
  /** A live terminal shows it now. */
  attached: boolean;
}

export interface WatchPollOptions {
  /** Every session that runs on a host now. */
  sessions: () => WatchedSession[];
  /** Takes what a host has said about sessions that are not attached. */
  report: (hostId: string, watches: SessionWatchDto[]) => void;
  /** Asks a host about some of its sessions. Fails if it does not answer. */
  ask?: (hostId: string, muxSessions: string[]) => Promise<SessionWatchDto[]>;
  /** A clock in milliseconds that never runs backwards. */
  now?: () => number;
}

interface Host {
  asking: boolean;
  failures: number;
  /** Not to be asked before this. */
  dueAt: number;
  /** Attached sessions it was asked about, and that have not rung since. */
  quiet: Set<string>;
  /** When a session was last seen attached, until it is asked about again. */
  attachedAt: Map<string, number>;
}

export class WatchPoll {
  private readonly sessions: () => WatchedSession[];
  private readonly report: NonNullable<WatchPollOptions["report"]>;
  private readonly ask: NonNullable<WatchPollOptions["ask"]>;
  private readonly now: () => number;
  private readonly hosts = new Map<string, Host>();

  constructor({
    sessions,
    report,
    ask = pollSessionWatches,
    now = () => performance.now(),
  }: WatchPollOptions) {
    this.sessions = sessions;
    this.report = report;
    this.ask = ask;
    this.now = now;
  }

  /**
   * Ask every host that is due. Call it every `WATCH_INTERVAL_MS`, and also
   * when a session has just started, ended or been detached.
   */
  round(): void {
    const byHost = new Map<string, Map<string, boolean>>();
    for (const { hostId, muxSession, attached } of this.sessions()) {
      const sessions = byHost.get(hostId) ?? new Map<string, boolean>();
      byHost.set(hostId, sessions);
      // Two devices that have each recorded the same session mean one session.
      sessions.set(muxSession, attached || sessions.get(muxSession) === true);
    }
    for (const hostId of this.hosts.keys()) {
      if (!byHost.has(hostId)) this.hosts.delete(hostId);
    }
    const now = this.now();
    for (const [hostId, sessions] of byHost) {
      const host = this.hosts.get(hostId) ?? newHost();
      this.hosts.set(hostId, host);
      const wanted: string[] = [];
      for (const [muxSession, attached] of sessions) {
        if (attached) host.attachedAt.set(muxSession, now);
        else host.quiet.delete(muxSession);
        // The first question is also what tells the host's tmux to take notes.
        if (!host.quiet.has(muxSession)) wanted.push(muxSession);
      }
      if (wanted.length === 0 || host.asking || now < host.dueAt) continue;
      // From here on, as what rings before the answer may come after it.
      for (const muxSession of wanted) {
        if (sessions.get(muxSession)) host.quiet.add(muxSession);
      }
      void this.askHost(hostId, host, wanted);
    }
  }

  /** The terminal of a session has rung, so the host has a note of it too. */
  rang(hostId: string, muxSession: string): void {
    this.hosts.get(hostId)?.quiet.delete(muxSession);
  }

  /** Forget every host. Answers that are still under way go nowhere. */
  stop(): void {
    this.hosts.clear();
  }

  private async askHost(hostId: string, host: Host, muxSessions: string[]): Promise<void> {
    host.asking = true;
    host.dueAt = this.now() + WATCH_INTERVAL_MS - EARLY_MS;
    let watches: SessionWatchDto[];
    try {
      watches = await this.ask(hostId, muxSessions);
    } catch {
      const pause = AFTER_FAILURE_MS[Math.min(host.failures, AFTER_FAILURE_MS.length - 1)];
      host.failures += 1;
      host.dueAt = this.now() + pause - EARLY_MS;
      for (const muxSession of muxSessions) host.quiet.delete(muxSession);
      return;
    } finally {
      host.asking = false;
    }
    host.failures = 0;
    if (this.hosts.get(hostId) !== host) return;

    const attached = new Set(
      this.sessions()
        .filter((session) => session.attached && session.hostId === hostId)
        .map((session) => session.muxSession),
    );
    const now = this.now();
    const news = watches.filter(({ muxSession }) => {
      const attachedAt = host.attachedAt.get(muxSession) ?? Number.NEGATIVE_INFINITY;
      host.attachedAt.delete(muxSession);
      return !attached.has(muxSession) && now - attachedAt > JUST_SEEN_MS;
    });
    if (news.length > 0) this.report(hostId, news);
  }
}

function newHost(): Host {
  return {
    asking: false,
    failures: 0,
    dueAt: Number.NEGATIVE_INFINITY,
    quiet: new Set(),
    attachedAt: new Map(),
  };
}
