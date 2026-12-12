// Tells the vault when a person is using this window, so that its idle lock
// counts from the last thing they did rather than from the last time a host was
// opened.
//
// Only events the browser marks as trusted count, and what the system itself
// passes on from a person (`personActed`). Nothing a program can cause
// does: not terminal output, not the answers a terminal writes on its own
// (cursor position, device attributes, focus and mouse reports), not an event
// dispatched by script. If those counted, a remote program that prints a query
// every few seconds would keep the vault unlocked with nobody at the keyboard.
import { vaultNoteActivity } from "../lib/ipc";

/**
 * The longest a window waits between two reports while its user stays active.
 * The shortest idle lock is 60 s, so the vault hears from an active user at
 * least four times within any timeout.
 */
export const ACTIVITY_REPORT_INTERVAL_MS = 15_000;

/**
 * What a person does to a window. Moving the pointer is not on the list.
 *
 * The last four come without any of the first four. Dictation, the character
 * viewer and an input method that has the keys to itself put text in with no
 * key press; VoiceOver and other helpers press a button with nothing but a
 * click; and something is dropped with the press long ago or in another app.
 */
export const ACTIVITY_EVENTS = [
  "keydown",
  "pointerdown",
  "wheel",
  "paste",
  "beforeinput",
  "compositionupdate",
  "click",
  "drop",
] as const;

const beating = new Set<() => void>();

/**
 * A person has done something that comes from the system, and not as an event
 * of the page: chosen from the menu bar, clicked a notification, dragged files
 * over the window. Never call it for what a program can cause.
 */
export function personActed(): void {
  for (const note of beating) note();
}

/** The part of `window` the heartbeat uses. */
export interface ActivitySource {
  addEventListener(
    type: string,
    listener: (event: Event) => void,
    options: AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: Event) => void,
    options: EventListenerOptions,
  ): void;
}

export interface ActivityHeartbeatOptions {
  /** Where a report goes. Defaults to the vault. */
  report?: () => Promise<void>;
  /** A clock in milliseconds that never runs backwards. */
  now?: () => number;
}

/**
 * Report the user's activity on `source` until the returned function is
 * called. A report is sent with the event that causes it, never later and
 * never without one, at most once per `ACTIVITY_REPORT_INTERVAL_MS`.
 */
export function startActivityHeartbeat(
  source: ActivitySource,
  { report = vaultNoteActivity, now = () => performance.now() }: ActivityHeartbeatOptions = {},
): () => void {
  let lastReport = Number.NEGATIVE_INFINITY;

  const onEvent = (event: Event): void => {
    if (event.isTrusted) note();
  };

  const note = (): void => {
    const at = now();
    if (at - lastReport < ACTIVITY_REPORT_INTERVAL_MS) return;
    lastReport = at;
    // A failed report is not retried: the next event after the interval sends
    // a fresh one, and a missed report can only lock the vault sooner.
    try {
      report().catch(() => undefined);
    } catch {
      // Nothing to do, and an input event must not see an exception from here.
    }
  };

  // Capture, so a report does not depend on whether the terminal, a dialog or
  // a menu stops the event on its way down. Passive, because this never
  // cancels anything and must not hold up scrolling.
  const options = { capture: true, passive: true } as const;
  for (const type of ACTIVITY_EVENTS) source.addEventListener(type, onEvent, options);
  beating.add(note);
  return () => {
    beating.delete(note);
    for (const type of ACTIVITY_EVENTS) source.removeEventListener(type, onEvent, options);
  };
}
