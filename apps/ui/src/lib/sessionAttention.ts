/** Ephemeral agent session attention state (not vault-synced). */

import type { AgentAttentionState } from "../lib/generated/AgentAttentionState";

export type SessionAttention = {
  state: AgentAttentionState;
  message?: string;
  /** Host cannot watch detached sessions (old/missing tmux). */
  noWatch?: boolean;
};

/**
 * Merge attention updates. Waiting is only accepted from explicit agent
 * signals (`bel` / `osc`). Silence never arms waiting (idle shells must stay
 * clean). Exit/activity/tmux may still clear or set non-waiting states.
 */
export function mergeAttention(
  prev: SessionAttention | undefined,
  next: SessionAttention,
  source: string,
): SessionAttention {
  if (source === "silence") {
    return prev ?? { state: "running" };
  }
  if (
    next.state === "waiting" &&
    source !== "bel" &&
    source !== "osc" &&
    source !== "tmux"
  ) {
    // Defense: unknown sources cannot raise the Review banner.
    return prev ?? { state: "running", noWatch: next.noWatch };
  }
  return {
    state: next.state,
    message: next.message ?? prev?.message,
    noWatch: next.noWatch ?? prev?.noWatch,
  };
}

export function attentionDotClass(state: AgentAttentionState): string {
  switch (state) {
    case "waiting":
      return "bg-warning";
    case "failed":
      return "bg-danger";
    default:
      return "bg-success";
  }
}
