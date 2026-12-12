/**
 * The title a running program gives its terminal (OSC 0 and 2).
 *
 * It is shown beside the name the app has for the session, never in its
 * place, and only as `displaySafe` text: a program, or a file that is
 * printed, can put anything there. It is kept nowhere else, and it is not
 * given back to a program that asks.
 *
 * It lasts as long as the program. What a shell says at its own prompt, the
 * user's name and the directory as a rule, the app shows already, and the
 * title of a program that has ended says something that is no longer so.
 *
 * Agents draw a spinner in their title, many times a second. Whoever shows
 * titles hears of a new one after a short while, a few times a second at
 * most, and not at all while the session is not on show.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { FeatureContext } from "./features";
import { onPromptEvent } from "./promptState";
import { displaySafe } from "./pure/displaySafe";

const MAX_TITLE = 256;

/**
 * How long a title waits, and so the least time between two. A command that
 * is over before that has shown none: the name does not flicker.
 */
const SETTLE_MS = 400;

interface TitleState {
  /** What is shown. */
  title: string;
  /** The session's terminal is on the page. */
  shown: boolean;
  /** Bring what is shown up to date, after a short while. */
  refresh(): void;
}

const states = new Map<string, TitleState>();
const listeners = new Map<string, Set<() => void>>();

export function installTitles(ctx: FeatureContext): void {
  const { sessionId, terminal } = ctx;
  /** What the program has said. */
  let said = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const show = (title: string): void => {
    clearTimeout(timer);
    timer = undefined;
    if (state.title === title) return;
    state.title = title;
    for (const listener of listeners.get(sessionId) ?? []) listener();
  };
  const state: TitleState = {
    title: "",
    shown: true,
    refresh: () => {
      if (said === state.title || !state.shown) return;
      timer ??= setTimeout(() => show(state.shown ? said : state.title), SETTLE_MS);
    },
  };
  states.set(sessionId, state);

  ctx.onDispose(
    terminal.onTitleChange((title) => {
      if (ctx.prompt().phase === "prompt") return;
      said = displaySafe(title, MAX_TITLE).trim();
      state.refresh();
    }),
  );
  ctx.onDispose(
    onPromptEvent(sessionId, () => {
      if (ctx.prompt().phase !== "prompt") return;
      said = "";
      show("");
    }),
  );
  ctx.onDispose({
    dispose: () => {
      if (states.get(sessionId) === state) states.delete(sessionId);
      show("");
    },
  });
}

/** Say whether a session's terminal is on show. */
export function setTitleShown(sessionId: string, shown: boolean): void {
  const state = states.get(sessionId);
  if (!state) return;
  state.shown = shown;
  state.refresh();
}

/** The title of the program that runs in a session, safe to draw; empty without one. */
export function getProgramTitle(sessionId: string): string {
  return states.get(sessionId)?.title ?? "";
}

export function subscribeProgramTitle(sessionId: string, listener: () => void): () => void {
  let own = listeners.get(sessionId);
  if (!own) listeners.set(sessionId, (own = new Set()));
  own.add(listener);
  return () => {
    own.delete(listener);
    if (own.size === 0 && listeners.get(sessionId) === own) listeners.delete(sessionId);
  };
}

/** The same for a component. Without a session there is no title. */
export function useProgramTitle(sessionId: string | undefined): string {
  const subscribe = useCallback(
    (listener: () => void) =>
      sessionId ? subscribeProgramTitle(sessionId, listener) : () => undefined,
    [sessionId],
  );
  const title = (): string => (sessionId ? getProgramTitle(sessionId) : "");
  return useSyncExternalStore(subscribe, title, title);
}
