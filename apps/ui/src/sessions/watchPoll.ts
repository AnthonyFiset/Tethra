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
 * later, from a host that was out of reach, is passed on. If the connection
 * was lost, nobody knows since when, and what counts is when the terminal has
 * last rung.
 */
const JUST_SEEN_MS = 8_000;

export interface WatchedSession {
  hostId: string;
  muxSession: string;
  /** A live terminal shows it now. */
  attached: boolean;
  /**
   * One did until its connection was lost: the user has heard nothing that
   * rang after that.
   */
  lost?: boolean;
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
  /** When its terminal has last rung, until then as well. */
  rangAt: Map<string, number>;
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
    const byHost = new Map<string, Map<string, WatchedSession>>();
    for (const session of this.sessions()) {
      const { hostId, muxSession } = session;
      const sessions = byHost.get(hostId) ?? new Map<string, WatchedSession>();
      byHost.set(hostId, sessions);
      // Two devices that have each recorded the same session mean one session.
      const same = sessions.get(muxSession);
      if (!same || session.attached || (session.lost && !same.attached)) {
        sessions.set(muxSession, session);
      }
    }
    for (const hostId of this.hosts.keys()) {
      if (!byHost.has(hostId)) this.hosts.delete(hostId);
    }
    const now = this.now();
    for (const [hostId, sessions] of byHost) {
      const host = this.hosts.get(hostId) ?? newHost();
      this.hosts.set(hostId, host);
      const wanted: WatchedSession[] = [];
      for (const [muxSession, session] of sessions) {
        if (session.attached) host.attachedAt.set(muxSession, now);
        else host.quiet.delete(muxSession);
        // The first question is also what tells the host's tmux to take notes.
        if (!host.quiet.has(muxSession)) wanted.push(session);
      }
      if (wanted.length === 0 || host.asking || now < host.dueAt) continue;
      // From here on, as what rings before the answer may come after it.
      for (const { muxSession, attached } of wanted) {
        if (attached) host.quiet.add(muxSession);
      }
      void this.askHost(hostId, host, wanted);
    }
  }

  /** The terminal of a session has rung, so the host has a note of it too. */
  rang(hostId: string, muxSession: string): void {
    const host = this.hosts.get(hostId);
    host?.quiet.delete(muxSession);
    host?.rangAt.set(muxSession, this.now());
  }

  /** Forget every host. Answers that are still under way go nowhere. */
  stop(): void {
    this.hosts.clear();
  }

  private async askHost(hostId: string, host: Host, wanted: WatchedSession[]): Promise<void> {
    const muxSessions = wanted.map(({ muxSession }) => muxSession);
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
    const lost = new Set(wanted.filter(({ lost }) => lost).map(({ muxSession }) => muxSession));
    const now = this.now();
    const news = watches.filter(({ muxSession }) => {
      const isLost = lost.has(muxSession);
      const heardAt = (isLost ? host.rangAt : host.attachedAt).get(muxSession);
      host.attachedAt.delete(muxSession);
      host.rangAt.delete(muxSession);
      // A terminal that shows it again does not ring for what it has missed.
      if (attached.has(muxSession) && !isLost) return false;
      return now - (heardAt ?? Number.NEGATIVE_INFINITY) > JUST_SEEN_MS;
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
    rangAt: new Map(),
  };
}
