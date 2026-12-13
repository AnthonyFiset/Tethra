/**
 * Where each session is: the directory and the git branch its shell reports.
 *
 * Both come from the output pump's `cwd` and `branch` events, which the
 * registry hands over here. Nothing else may set them: the bytes of a report
 * also pass through the terminal, and any program can print them there.
 *
 * What is kept is what a program said, as it said it. Whoever draws it puts
 * it through `displaySafe` first, and whoever acts on a directory asks
 * `actionCwd`.
 */

import type { TerminalEvent } from "../lib/generated/TerminalEvent";
import { tildePath } from "./pure/homePath";

export type PlaceEvent = Extract<TerminalEvent, { kind: "cwd" | "branch" }>;

interface Place {
  /** The last directory reported, for display. */
  cwd?: string;
  /** The last directory that came in a report signed with the session's key. */
  signedCwd?: string;
  branch?: string;
}

const places = new Map<string, Place>();

/** Whether each session's shell runs on this machine, as far as it was said. */
const local = new Map<string, boolean>();

/** Where the home of the account can be that each session logged in to. */
const homes = new Map<string, readonly string[]>();

/** Keep what a report says. Returns the text its session's owner is told. */
export function notePlace(sessionId: string, event: PlaceEvent): string {
  let place = places.get(sessionId);
  if (!place) places.set(sessionId, (place = {}));
  if (event.kind === "branch") {
    // No name: the directory is in no repository, and no label is shown.
    place.branch = event.name || undefined;
    return place.branch ?? "";
  }
  // A Windows path stands in a file URL as /C:/Users/…
  const path = /^\/[A-Za-z]:\//.test(event.path) ? event.path.slice(1) : event.path;
  place.cwd = path;
  if (event.verified) place.signedCwd = path;
  return path;
}

/** The directory a session last reported, to be shown and for nothing else. */
export function shownCwd(sessionId: string): string | undefined {
  return places.get(sessionId)?.cwd;
}

/** The branch a session last reported, to be shown. */
export function shownBranch(sessionId: string): string | undefined {
  return places.get(sessionId)?.branch;
}

/**
 * Say whether a session's shell runs on this machine. Only the code that
 * opened the session knows. Until it has said so, no path of the session is
 * acted on.
 */
export function setSessionLocal(sessionId: string, on: boolean): void {
  local.set(sessionId, on);
}

/** Whether the session is known to run on another machine. */
export function isSessionRemote(sessionId: string): boolean {
  return local.get(sessionId) === false;
}

/** Whether the session is known to run on this machine, so that its paths are files here. */
export function isSessionLocal(sessionId: string): boolean {
  return local.get(sessionId) === true;
}

/** Say where the home of a session's account can be. It is only ever shown. */
export function setSessionHome(sessionId: string, dirs: readonly string[]): void {
  homes.set(sessionId, dirs);
}

/** A directory of a session as it is shown: `~` stands for the home. */
export function placeToShow(sessionId: string, cwd: string | undefined): string | undefined {
  return cwd && tildePath(cwd, homes.get(sessionId) ?? []);
}

/**
 * The directory a new local shell may start in, or a path may be resolved
 * against, because this session is in it; undefined when there is none.
 *
 * This is the one place that decides it. A prompt that runs `git status` in a
 * directory runs what the repository there configures, so a directory that a
 * printed file or a server has named must never get this far. It has to be a
 * local session, and its own shell has to have signed the report.
 */
export function actionCwd(sessionId: string): string | undefined {
  return local.get(sessionId) ? places.get(sessionId)?.signedCwd : undefined;
}

/**
 * The directory that another shell may start in on the machine of this one,
 * wherever that is: where this shell is, in its own signed words. Only for a
 * shell on the same machine: elsewhere the name means something else, or
 * nothing.
 */
export function siblingCwd(sessionId: string): string | undefined {
  return local.has(sessionId) ? places.get(sessionId)?.signedCwd : undefined;
}

/** The session's terminal has gone. */
export function forgetPlace(sessionId: string): void {
  places.delete(sessionId);
  local.delete(sessionId);
  homes.delete(sessionId);
}
