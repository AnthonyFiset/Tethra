/**
 * Where a session's shell is: at its prompt or running a command, how many
 * commands have ended, and what the line editor said about bracketed paste.
 *
 * The state is fed only by the session's block events, the marks the backend
 * found in the output and checked. Nothing here reads the output stream: any
 * program can print the bytes of a mark, so text in the stream proves nothing
 * about the shell. The caller applies each event at the point of the stream
 * where its mark stood, so the state is always the state as of the output
 * parsed so far.
 */

import type { TerminalBlockPhase } from "../lib/generated/TerminalBlockPhase";

export interface PromptState {
  /** "unknown" until the session's first mark. */
  phase: "unknown" | "prompt" | "running";
  /**
   * Whether the shell's line editor takes a bracketed paste, as its latest
   * prompt reported. Absent when the hook does not say, which includes every
   * session whose marks are not verified.
   */
  shellBracketedPaste?: boolean;
  /**
   * Counts command ends. Asynchronous work remembers the value it started
   * under and drops its result when the value has moved on: the command it
   * was working for is over.
   */
  commandEpoch: number;
  /** True once any mark has arrived: this shell reports its state. */
  integrationSeen: boolean;
}

/** The part of a block event that the prompt state reads. */
export interface PromptEvent {
  phase: TerminalBlockPhase;
  /** Present on the prompt start of a session whose marks are verified. */
  integration?: { bracketed_paste: boolean | null } | null;
}

const UNKNOWN: Readonly<PromptState> = Object.freeze({
  phase: "unknown",
  commandEpoch: 0,
  integrationSeen: false,
});

const states = new Map<string, Readonly<PromptState>>();

type PromptListener = (phase: TerminalBlockPhase) => void;
const listeners = new Map<string, Set<PromptListener>>();

/**
 * Hear of a session's block events, each at its place in the output and once
 * the state is up to date with it.
 */
export function onPromptEvent(
  sessionId: string,
  listener: PromptListener,
): { dispose(): void } {
  let own = listeners.get(sessionId);
  if (!own) listeners.set(sessionId, (own = new Set()));
  own.add(listener);
  return {
    dispose: () => {
      own.delete(listener);
      if (own.size === 0 && listeners.get(sessionId) === own) listeners.delete(sessionId);
    },
  };
}

/** Start tracking a session; the state is forgotten when it is disposed. */
export function installPromptState(ctx: {
  sessionId: string;
  onDispose(d: { dispose(): void }): void;
}): void {
  const { sessionId } = ctx;
  states.set(sessionId, UNKNOWN);
  ctx.onDispose({ dispose: () => states.delete(sessionId) });
}

/**
 * The state as of the last event applied. The object never changes: read
 * again to see a later state. A session that is not tracked reads as unknown.
 */
export function getPromptState(sessionId: string): Readonly<PromptState> {
  return states.get(sessionId) ?? UNKNOWN;
}

/** Apply one block event. Events for a session that is not tracked are ignored. */
export function applyPromptEvent(sessionId: string, event: PromptEvent): void {
  const before = states.get(sessionId);
  if (!before) return;
  let { phase, commandEpoch, shellBracketedPaste } = before;
  switch (event.phase) {
    case "promptStart":
      phase = "prompt";
      // Every prompt reports afresh; a prompt that does not say is unknown.
      shellBracketedPaste = event.integration?.bracketed_paste ?? undefined;
      break;
    case "commandStart":
      phase = "prompt";
      break;
    case "outputStart":
      phase = "running";
      break;
    case "commandEnd":
      phase = "prompt";
      commandEpoch += 1;
      break;
  }
  const next: PromptState = { phase, commandEpoch, integrationSeen: true };
  if (shellBracketedPaste !== undefined) {
    next.shellBracketedPaste = shellBracketedPaste;
  }
  states.set(sessionId, Object.freeze(next));
  for (const listener of listeners.get(sessionId) ?? []) listener(event.phase);
}
