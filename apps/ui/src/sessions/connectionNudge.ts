// Has the connections to hosts looked at when they may have gone unnoticed.
//
// A connection that dies while the computer sleeps, or with a change of
// network, looks open for about another minute: only then has the host failed
// to answer often enough. This knows the moments after which that is likely,
// and has every terminal's host asked for a sign of life. A terminal whose
// connection is dead then ends at once, and its tab can connect again.
import { probeSession, type SessionProbe } from "../lib/ipc";

/** Coming back to the window after this long is a reason to look. */
export const AWAY_MS = 30_000;

/** How often the clock is read. */
const CLOCK_MS = 5_000;

/** Later than this, the computer was asleep in between. */
const SLEPT_MS = 20_000;

/**
 * When to ask again about a host that could not be reached: the network takes
 * a while to come back after a sleep. After the last one the connection has
 * noticed by itself.
 */
const AGAIN_MS = [5_000, 10_000, 20_000, 30_000] as const;

/** The part of `window` this listens to. */
export type NudgeSource = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export interface ConnectionNudgeOptions {
  /** The terminals that are connected to a host now. */
  sessions: () => string[];
  probe?: (sessionId: string) => Promise<SessionProbe>;
  /** `false`: there is no network at all. */
  isOnline?: () => boolean;
}

/** Look after the connections of `sessions` until the returned function is called. */
export function startConnectionNudge(
  source: NudgeSource,
  {
    sessions,
    probe = probeSession,
    isOnline = () => navigator.onLine !== false,
  }: ConnectionNudgeOptions,
): () => void {
  let stopped = false;
  const asking = new Set<string>();
  const again = new Map<string, ReturnType<typeof setTimeout>>();

  const ask = async (sessionId: string, failures: number): Promise<void> => {
    clearTimeout(again.get(sessionId));
    again.delete(sessionId);
    // Without a network there is nothing to find out. It says when it is back.
    if (asking.has(sessionId) || !isOnline() || !sessions().includes(sessionId)) return;
    asking.add(sessionId);
    const answer = await probe(sessionId).catch(() => undefined);
    asking.delete(sessionId);
    if (stopped || answer !== "unknown" || failures >= AGAIN_MS.length) return;
    again.set(
      sessionId,
      setTimeout(() => void ask(sessionId, failures + 1), AGAIN_MS[failures]),
    );
  };
  const nudge = (): void => {
    for (const sessionId of sessions()) void ask(sessionId, 0);
  };

  // The wall clock goes on during sleep, and timers do not.
  let lastTick = Date.now();
  const clock = setInterval(() => {
    const now = Date.now();
    if (now - lastTick >= SLEPT_MS) nudge();
    lastTick = now;
  }, CLOCK_MS);

  let leftAt: number | undefined;
  const onBlur = (): void => {
    leftAt = Date.now();
  };
  const onFocus = (): void => {
    if (leftAt !== undefined && Date.now() - leftAt >= AWAY_MS) nudge();
    leftAt = undefined;
  };

  source.addEventListener("online", nudge);
  source.addEventListener("blur", onBlur);
  source.addEventListener("focus", onFocus);
  return () => {
    stopped = true;
    clearInterval(clock);
    for (const timer of again.values()) clearTimeout(timer);
    source.removeEventListener("online", nudge);
    source.removeEventListener("blur", onBlur);
    source.removeEventListener("focus", onFocus);
  };
}
