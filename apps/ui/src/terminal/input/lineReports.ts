// What a session's shell says about its command line, apart from the marks
// around it: whether it can be asked to complete the line, and its answers.
//
// The backend passes a report on only when the shell has signed it, so a
// program that prints one is not heard.

import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import { onTerminalEvent } from "../../lib/ipc";
import { getTerminalInstance } from "../registry";
import { parseAnswer, type Answer } from "./completion";

/** Null: whatever was asked, no answer comes any more. */
type AnswerListener = (answer: Answer | null) => void;

/** The sessions whose shell can be asked at the prompt it has shown last. */
const offering = new Set<string>();
const listeners = new Map<string, AnswerListener>();

/** Whether the shell can be asked to complete the line at its prompt. */
export function offersCompletion(sessionId: string): boolean {
  return offering.has(sessionId);
}

/**
 * Names who hears the answers of a session's shell. Each is told once the
 * terminal shows the output from before it. Returns what takes it back.
 */
export function onAnswer(sessionId: string, listener: AnswerListener): () => void {
  listeners.set(sessionId, listener);
  return () => {
    if (listeners.get(sessionId) === listener) listeners.delete(sessionId);
  };
}

export function heard(sessionId: string, event: TerminalEvent): void {
  if (event.kind === "closed") offering.delete(sessionId);
  if (event.kind === "block") {
    if (event.phase === "promptStart") offering.delete(sessionId);
    // A new prompt, or a command that runs: the line that was asked about is gone.
    if (event.phase === "promptStart" || event.phase === "outputStart") tell(sessionId, null);
  }
  if (event.kind !== "lineReport") return;
  if (event.body.startsWith("I;")) {
    if (event.body.split(";").includes("c=1")) offering.add(sessionId);
    else offering.delete(sessionId);
  }
  if (event.body.startsWith("C;")) tell(sessionId, parseAnswer(event.body));
}

function tell(sessionId: string, answer: Answer | null): void {
  if (!listeners.has(sessionId)) return;
  const told = () => listeners.get(sessionId)?.(answer);
  try {
    const terminal = getTerminalInstance(sessionId);
    if (terminal) terminal.write("", told);
    else told();
  } catch {
    // The terminal takes no more output at the moment.
    told();
  }
}

void onTerminalEvent(heard).catch(() => undefined);
