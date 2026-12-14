// What the shell's prompt says that the prompt box does not, as it was last
// read: while a command runs there is no prompt, and the words of the one
// before stay.
import { useCallback, useRef, useSyncExternalStore } from "react";

import { readWaitingPrompt, subscribeBlockChanges } from "./blocks";
import { promptSays, type PromptPlace } from "./pure/promptSays";

export function usePromptSays(sessionId: string, place: PromptPlace): string {
  const last = useRef({ sessionId, lines: [] as readonly string[] });
  const subscribe = useCallback(
    (changed: () => void) => subscribeBlockChanges(sessionId, changed),
    [sessionId],
  );
  // The lines themselves are the snapshot: the same text is the same string.
  const text = useSyncExternalStore(subscribe, () => {
    if (last.current.sessionId !== sessionId) last.current = { sessionId, lines: [] };
    const lines = readWaitingPrompt(sessionId);
    if (lines) last.current.lines = lines;
    return last.current.lines.join("\n");
  });
  return promptSays(text.split("\n"), place);
}
