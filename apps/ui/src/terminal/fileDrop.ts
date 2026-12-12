/**
 * Files dropped on a terminal from outside the app: their paths go to the
 * prompt, quoted for a shell, as a paste does. Nothing is run: the text never
 * holds a line break, whatever the files are called, and no Enter follows it.
 *
 * The system reports a drag to the window, not to an element. So one listener
 * finds out which terminal is under the pointer, and drags that are over none
 * are somebody else's.
 */

import { onOsFileDrag, type OsFileDragEvent } from "../lib/ipc";
import { promptInsertText } from "./input/commands";
import { pushNotice } from "./notices";
import { pasteText } from "./paste";
import { shellQuotePath } from "./pure/ptyText";
import { isSessionRemote } from "./sessionPlace";
import { isVaultLocked } from "./vaultLocked";
import { PARKED_ATTR } from "./visibility";

/** The terminal's own area; it names its session. */
const SURFACE = "[data-terminal-surface]";
/** The prompt box of a session, which stands beside that area. */
const PROMPT_BOX = ".tin-panel";

/** What the prompt gets: the paths as words, and room for the next one. */
export function droppedText(paths: readonly string[]): string {
  return paths.map((path) => `${shellQuotePath(path)} `).join("");
}

/** The session whose terminal or prompt box is at a point of the page. */
export function sessionAtPoint(x: number, y: number): string | undefined {
  const hit = document.elementFromPoint(x, y);
  let surface = hit?.closest<HTMLElement>(SURFACE);
  if (!surface) {
    // The box has the terminal it belongs to as its nearest neighbour.
    const pane = hit?.closest(PROMPT_BOX)?.parentElement;
    surface = pane?.querySelector<HTMLElement>(`${SURFACE}:not([${PARKED_ATTR}])`);
  }
  return surface?.dataset.sessionId;
}

let target: string | undefined;
const listeners = new Set<() => void>();

/** The session a drop would go to now, while files are dragged over it. */
export function getDropTarget(): string | undefined {
  return target;
}

/** Call `listener` whenever that changes. */
export function subscribeDropTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function aimAt(sessionId: string | undefined): void {
  if (sessionId === target) return;
  target = sessionId;
  for (const listener of [...listeners]) listener();
}

/** Follow one report of the system. `at` and `locked` are the page's, or a test's. */
export async function handleFileDrag(
  event: OsFileDragEvent,
  at: typeof sessionAtPoint = sessionAtPoint,
  locked: () => boolean = isVaultLocked,
): Promise<void> {
  // Terminals live on behind the lock screen.
  const sessionId = event.type === "leave" || locked() ? undefined : at(event.x, event.y);
  aimAt(event.type === "over" ? sessionId : undefined);
  if (event.type !== "drop" || !sessionId || event.paths.length === 0) return;
  const text = droppedText(event.paths);
  if (!promptInsertText(sessionId, text, "drop")) {
    const result = await pasteText(sessionId, text, { source: "drop" });
    if (result !== "sent") return;
  }
  if (!isSessionRemote(sessionId)) return;
  pushNotice({
    sessionId,
    key: "dropped-paths",
    tone: "info",
    text: "These are paths on this computer. The remote host cannot see them.",
  });
}

let installed = false;

/** Listen for drags over this window, once for all its terminals. */
export function installFileDrop(): void {
  if (installed) return;
  installed = true;
  onOsFileDrag((event) => void handleFileDrag(event).catch(() => undefined)).catch(() => {
    installed = false;
  });
}
