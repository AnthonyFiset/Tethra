/**
 * When each session's running command was first seen running, and under what
 * name. Kept outside React, so a prompt panel that is mounted again while the
 * command still runs (a pane is split, the blocks preference is switched)
 * goes on counting instead of starting again from zero.
 */
const runs = new Map<string, { key: number | undefined; since: number; text: string }>();

/** Sessions remembered at once; the oldest entry makes room for a new one. */
const MAX_SESSIONS = 64;

/**
 * The moment the command identified by `key` was first reported for
 * `sessionId`. `key` is any value that differs between two commands of one
 * session; `now` is the current time and becomes the answer for a new command.
 *
 * `key` is undefined when the caller cannot tell which command is running. A
 * program that clears the screen removes the marks its command is followed
 * by, and nothing identifies the command after that. The command that was
 * being counted then goes on: it has not ended, or `runEnded` would have been
 * called.
 *
 * `text` is the command's name when the caller can read it. The last name
 * read is kept for `runCommandText`.
 */
export function runStartedAt(
  sessionId: string,
  key: number | undefined,
  now: number,
  text = "",
): number {
  const known = runs.get(sessionId);
  if (known && (key === undefined || known.key === key)) {
    if (text) known.text = text;
    return known.since;
  }
  runs.delete(sessionId);
  if (runs.size >= MAX_SESSIONS) {
    const oldest = runs.keys().next().value;
    if (oldest !== undefined) runs.delete(oldest);
  }
  runs.set(sessionId, { key, since: now, text });
  return now;
}

/**
 * The name the session's running command was last reported under, or an
 * empty string when it never had one or nothing is running.
 */
export function runCommandText(sessionId: string): string {
  return runs.get(sessionId)?.text ?? "";
}

/** The session's command has ended: forget when it started. */
export function runEnded(sessionId: string): void {
  runs.delete(sessionId);
}

/**
 * Follows one session's commands by their marks. The caller hands every
 * change the block tracker reports to the returned function, with whether a
 * command is running at that moment.
 *
 * A command that ended is forgotten at its end mark, and the next one is
 * remembered at its start mark, while it can still be told apart. Left to the
 * panel's next draw, a command that was typed ahead and clears the screen at
 * once would be taken for the one before it.
 *
 * `running` is the state when following begins. `seen` reads the running
 * command's key and name, or null when they cannot be read; it is called only
 * when a command starts. The returned function says whether one just did.
 */
export function followRuns(
  sessionId: string,
  running: boolean,
  seen: () => { key: number | undefined; text: string } | null,
  now: () => number = Date.now,
): (running: boolean) => boolean {
  let was = running;
  return (next) => {
    if (next === was) return false;
    was = next;
    // An end mark ends the command. A start mark begins another one, whatever
    // is still remembered.
    runEnded(sessionId);
    if (!next) return false;
    const command = seen();
    runStartedAt(sessionId, command?.key, now(), command?.text);
    return true;
  };
}
