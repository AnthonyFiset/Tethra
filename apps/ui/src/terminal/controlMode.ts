// Sessions opened with `tmux -CC`. The output pump turns the protocol into
// pane bytes. Here the terminal must not ask tmux what its screen was, and
// must not count columns the way that screen did.

import { setDrawnByUs } from "./unicode";

const sessions = new Set<string>();

/** This session's client is control mode. Call before the terminal is told it
 * runs in tmux, so the hole filler is never switched on. */
export function noteControlSession(sessionId: string): void {
  sessions.add(sessionId);
  setDrawnByUs(sessionId, true);
}

export function isControlSession(sessionId: string): boolean {
  return sessions.has(sessionId);
}

export function forgetControlSession(sessionId: string): void {
  sessions.delete(sessionId);
  setDrawnByUs(sessionId, false);
}

/**
 * The project launch script's tmux client. Only the `new-session` line, which
 * is the process whose output the tab sees. Applying it twice does not add a
 * second `-CC`.
 */
export function withControlClient(script: string): string {
  const from = "tmux -L tethra -u -f ";
  const to = "tmux -L tethra -u -CC -f ";
  return script.includes(to) ? script : script.replaceAll(from, to);
}
