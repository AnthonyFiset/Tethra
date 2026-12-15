/** Desktop notifications for agent attention (waiting / done / failed). */

import { publishAgentAlert, sendAgentNotification, setAlertPrefs } from "./ipc";
import {
  getNotifyDone,
  getNotifyFailed,
  getNotifyOthers,
  getNotifyWaiting,
} from "./prefs";
import { programMessage } from "../terminal/pure/displaySafe";
import type { AgentAttentionState } from "./generated/AgentAttentionState";

export async function maybeNotifyAttention(options: {
  state: AgentAttentionState;
  title: string;
  body?: string;
  /** What the program said. It chooses its words, and the notification has
   * Tethra's name over it. */
  message?: string;
  /** Passed back via notification extra for click-to-reattach. */
  runningSessionId: string;
}): Promise<void> {
  const { state, title, body, message = "", runningSessionId } = options;
  if (state === "waiting" && !getNotifyWaiting()) return;
  if (state === "done" && !getNotifyDone()) return;
  if (state === "failed" && !getNotifyFailed()) return;
  if (state === "running") return;

  const label =
    state === "waiting"
      ? "needs attention"
      : state === "failed"
        ? "failed"
        : "done";

  try {
    await sendAgentNotification({
      title: `Tethra · ${title}`,
      body: body ?? (programMessage(message) || `Session ${label}`),
      runningSessionId,
    });
  } catch {
    // Notification plugin unavailable (browser preview).
  }
  publishCrossDevice(state, runningSessionId);
}

export function syncAlertPrefs(): void {
  void setAlertPrefs({
    others: getNotifyOthers(),
    waiting: getNotifyWaiting(),
    done: getNotifyDone(),
    failed: getNotifyFailed(),
  }).catch(() => undefined);
}

/** The machine that saw the signal also tells the vault's other devices. */
function publishCrossDevice(state: AgentAttentionState, runningSessionId: string): void {
  if (!getNotifyOthers()) return;
  if (state === "waiting" && !getNotifyWaiting()) return;
  if (state === "done" && !getNotifyDone()) return;
  if (state === "failed" && !getNotifyFailed()) return;
  void publishAgentAlert({ runningSessionId, stateName: state }).catch(() => undefined);
}
