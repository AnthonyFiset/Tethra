/** The tail of each session's output, for Assist when the user asks to include it. */

const tails = new Map<string, string>();

export function noteTerminalOutput(sessionId: string, chunk: string): void {
  if (!chunk) return;
  const prev = tails.get(sessionId) ?? "";
  tails.set(sessionId, (prev + chunk).slice(-16_384));
}

export function recentTerminalOutput(sessionId: string): string {
  return tails.get(sessionId) ?? "";
}

export function clearTerminalOutput(sessionId: string): void {
  tails.delete(sessionId);
}

export function replaceTerminalOutput(sessionId: string, text: string): void {
  tails.set(sessionId, text.slice(-16_384));
}
