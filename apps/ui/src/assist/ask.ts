/** The Assist request open on one terminal tab. */

export type AssistMode = "command" | "explain" | "fix";

export interface AssistAsk {
  sessionId: string;
  mode: AssistMode;
  /** Empty when the user still has to type the request. */
  prompt: string;
  includeOutput: boolean;
}

let ask: AssistAsk | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function currentAssist(): AssistAsk | null {
  return ask;
}

export function subscribeAssist(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function openAssist(next: AssistAsk): void {
  ask = next;
  emit();
}

export function closeAssist(sessionId?: string): void {
  if (sessionId && ask?.sessionId !== sessionId) return;
  if (!ask) return;
  ask = null;
  emit();
}
