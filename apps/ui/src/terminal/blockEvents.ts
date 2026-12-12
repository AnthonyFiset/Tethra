/**
 * What a shell's mark sets in motion in its terminal, in the one order that
 * is right. It stands apart from the component that receives the events so
 * that the order can be tested: nothing here needs a page.
 */

import type { TerminalEvent } from "../lib/generated/TerminalEvent";
import { queueBlockPhase } from "./blocks";
import {
  getTerminalInstance,
  recoverAtPromptBoundary,
  scheduleFlushBlockPhases,
} from "./registry";

export type BlockEvent = Extract<TerminalEvent, { kind: "block" }>;

/**
 * Deliver one block event. The output before the mark must have been written
 * already: the event takes effect once the terminal has parsed that output,
 * for the blocks and for the prompt state alike. Applied at once it would
 * race the output, and the block's markers would sit on the wrong rows.
 */
export function deliverBlockEvent(sessionId: string, event: BlockEvent): void {
  // A session of the native engine has no terminal here. A phase queued for
  // it would never be applied, and would stay when the session closes.
  if (!getTerminalInstance(sessionId)) return;
  if (event.phase === "commandEnd" || event.phase === "promptStart") {
    recoverAtPromptBoundary(sessionId);
  }
  queueBlockPhase(sessionId, event.phase, event.exit_code, {
    command: event.command,
    integration: event.integration,
    at: Date.now(),
  });
  scheduleFlushBlockPhases(sessionId, event);
}
