// What a session's shell says about its command line, apart from the marks
// around it: what can be asked of it, its answers, the line itself while that
// has several lines, and what it knows that the line does not show.
//
// The backend passes a report on only when the shell has signed it, so a
// program that prints one is not heard.

import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import { onTerminalEvent } from "../../lib/ipc";
import { getTerminalInstance } from "../registry";
import { parseAnswer, type Answer } from "./completion";
import { KNOWS_NOTHING, learned, parseOlder, type OlderCommands, type ShellKnows } from "./shellKnows";
import { isTold, noteShellCan, parseCan, parseLine, shellCan, type ToldLine } from "./shellLine";

/** Null: whatever was asked, no answer comes any more. */
type AnswerListener = (answer: Answer | null) => void;
/** Null: the line is gone. */
type LineListener = (line: ToldLine | "unshown" | null) => void;

/** Null: the prompt is gone, and nothing is known any more. */
type KnowsListener = (knows: ShellKnows | null) => void;
/** Null: no answer comes any more. */
type OlderListener = (older: OlderCommands | null) => void;

const listeners = new Map<string, AnswerListener>();
const knowsListeners = new Map<string, KnowsListener>();
const olderListeners = new Map<string, OlderListener>();
/** What each shell has said at its prompt. It goes with the prompt, and is kept nowhere else. */
const known = new Map<string, ShellKnows>();
const lineListeners = new Map<string, LineListener>();
/** The lines of several lines, as they were told last: a box can come later than that. */
const lines = new Map<string, ToldLine>();

/** Whether the shell can be asked to complete the line at its prompt. */
export function offersCompletion(sessionId: string): boolean {
  return shellCan(sessionId)?.completes ?? false;
}

/**
 * Names who hears the answers of a session's shell. Each is told once the
 * terminal shows the output from before it. Returns what takes it back.
 */
export function onAnswer(sessionId: string, listener: AnswerListener): () => void {
  return hear(listeners, sessionId, listener);
}

/** The same for what the shell says its line is. */
export function onLine(sessionId: string, listener: LineListener): () => void {
  const stop = hear(lineListeners, sessionId, listener);
  const line = lines.get(sessionId);
  if (line) tell(lineListeners, sessionId, line);
  return stop;
}

/** The same for what it knows about the line. */
export function onKnows(sessionId: string, listener: KnowsListener): () => void {
  const stop = hear(knowsListeners, sessionId, listener);
  const knows = known.get(sessionId);
  if (knows) tell(knowsListeners, sessionId, knows);
  return stop;
}

/** And for the commands of its history that it was asked for. */
export function onOlder(sessionId: string, listener: OlderListener): () => void {
  return hear(olderListeners, sessionId, listener);
}

function hear<T>(all: Map<string, T>, sessionId: string, listener: T): () => void {
  all.set(sessionId, listener);
  return () => {
    if (all.get(sessionId) === listener) all.delete(sessionId);
  };
}

export function heard(sessionId: string, event: TerminalEvent): void {
  if (event.kind === "closed") {
    noteShellCan(sessionId, null);
    lines.delete(sessionId);
    known.delete(sessionId);
  }
  if (event.kind === "block") {
    if (event.phase === "promptStart") noteShellCan(sessionId, null);
    // A new prompt, or a command that runs: the line that was asked about is gone.
    if (event.phase === "promptStart" || event.phase === "outputStart") {
      lines.delete(sessionId);
      known.delete(sessionId);
      tell(knowsListeners, sessionId, null);
      tell(olderListeners, sessionId, null);
      tell(listeners, sessionId, null);
      tell(lineListeners, sessionId, null);
    }
  }
  if (event.kind !== "lineReport") return;
  const { body } = event;
  if (body.startsWith("I;")) noteShellCan(sessionId, parseCan(body));
  if (body.startsWith("C;")) tell(listeners, sessionId, parseAnswer(body));
  if (body.startsWith("H;")) tell(olderListeners, sessionId, parseOlder(body));
  const knows = learned(known.get(sessionId) ?? KNOWS_NOTHING, body);
  if (knows) {
    known.set(sessionId, knows);
    tell(knowsListeners, sessionId, knows);
  }
  const line = body.startsWith("L;") ? parseLine(body) : null;
  if (!line) return;
  if (line !== "unshown" && isTold(line.text)) lines.set(sessionId, line);
  else lines.delete(sessionId);
  tell(lineListeners, sessionId, line);
}

function tell<T>(all: Map<string, (what: T) => void>, sessionId: string, what: T): void {
  if (!all.has(sessionId)) return;
  const told = () => all.get(sessionId)?.(what);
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
