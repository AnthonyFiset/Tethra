/**
 * When each session's running command was first seen running. Kept outside
 * React, so a prompt panel that is mounted again while the command still runs
 * (a pane is split, the blocks preference is switched) goes on counting
 * instead of starting again from zero.
 */
const runs = new Map<string, { key: number; since: number }>();

/** Sessions remembered at once; the oldest entry makes room for a new one. */
const MAX_SESSIONS = 64;

/**
 * The moment the command identified by `key` was first reported for
 * `sessionId`. `key` is any value that differs between two commands of one
 * session; `now` is the current time and becomes the answer for a new command.
 */
export function runStartedAt(sessionId: string, key: number, now: number): number {
  const known = runs.get(sessionId);
  if (known && known.key === key) return known.since;
  runs.delete(sessionId);
  if (runs.size >= MAX_SESSIONS) {
    const oldest = runs.keys().next().value;
    if (oldest !== undefined) runs.delete(oldest);
  }
  runs.set(sessionId, { key, since: now });
  return now;
}

/** The session's command has ended: forget when it started. */
export function runEnded(sessionId: string): void {
  runs.delete(sessionId);
}
