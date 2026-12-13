/** Multi-window helpers. Sessions stay in Rust; windows only hold layout. */

import {
  createWebviewWindow,
  currentWebviewLabel,
  markTerminalEvents,
  onTerminalEventsMark,
} from "../lib/ipc";
import { SOLID } from "../lib/materials";
import { lockedSince } from "../sessions/lockState";
import type { Pane, TabState } from "../sessions/tabState";
import type { MovedPlace } from "./missingRows";
import { currentTheme } from "./theme";

const CHANNEL = "tethra-workspace";

export type WorkspaceTransfer = {
  type: "adopt" | "reclaim";
  /** Names this move in what the two windows say to each other. */
  id: string;
  fromLabel: string;
  /** When it left, by the wall clock. */
  sentAt: number;
  /** For adopt: only this window should take the tabs. */
  toLabel?: string;
  /** The tabs with their layouts, and every pane in them. */
  tabs: readonly TabState[];
  panes: readonly Pane[];
  active?: string;
};

/** What a terminal shows and what is above it, as text with its colours. */
export interface TerminalText {
  text: string;
  cols: number;
  rows: number;
  /** Where rows are missing in it. */
  places?: readonly MovedPlace[];
}

/**
 * How the windows talk. A tab is in its old window until the new one has it:
 *
 *     new window   ready      its workspace is there
 *     old window   adopt      the tabs
 *     new window   adopted    each has a terminal, which keeps what comes for it
 *     both         the mark   in the events of the terminals, see `markTerminalEvents`
 *     old window   content    what the terminals showed up to the mark
 *
 * Nothing is stored for that. What one of the two does not say, the tab stays
 * for where it is.
 */
type Message =
  | { type: "ready"; fromLabel: string }
  | WorkspaceTransfer
  | { type: "adopted"; id: string }
  /** The window that sent them has closed them. Whoever has not begun with them leaves them. */
  | { type: "withdrawn"; id: string }
  | { type: "content"; id: string; toLabel: string; texts: Record<string, TerminalText> };

/** A window that has not begun by then is not waited for. */
export const READY_LIMIT_MS = 30_000;
/** A window that closes waits no longer than this for another to take its tabs. */
export const ADOPTED_LIMIT_MS = 10_000;
/** How long both windows wait for what the terminals of a tab showed before. */
const CONTENT_LIMIT_MS = 10_000;

export function currentWindowLabel(): string {
  try {
    return currentWebviewLabel();
  } catch {
    return "main";
  }
}

export function isMainWindow(): boolean {
  return currentWindowLabel() === "main";
}

export function workspaceBus(): BroadcastChannel {
  return new BroadcastChannel(CHANNEL);
}

/** Open an empty secondary workspace window. */
export async function openWorkspaceWindow(): Promise<string> {
  const label = `workspace-${crypto.randomUUID().slice(0, 8)}`;
  await createWebviewWindow(label, {
    url: "/",
    title: "Tethra",
    width: 1000,
    height: 700,
    minWidth: 420,
    minHeight: 520,
    focus: true,
    backgroundColor: SOLID[currentTheme().def.appearance].base,
    transparent: true,
    // As the first window has it in tauri.conf.json. Without it a Mac puts a
    // title bar of its own above the one of the app.
    titleBarStyle: "overlay",
    hiddenTitle: true,
    trafficLightPosition: { x: 18, y: 20 },
  });
  return label;
}

/** What a window gives away, and what it does about that. */
export interface TabSource {
  /** The tabs as they are now; nothing when they are gone meanwhile. */
  tabs(): Pick<WorkspaceTransfer, "tabs" | "panes" | "active"> | undefined;
  /**
   * The mark has come: from here on the events are the other window's. The
   * answer is what the terminals showed until now.
   */
  content(): Promise<Record<string, TerminalText>>;
}

type Waiting = { settle: (came: boolean) => void };

/** Windows that have begun, and those that somebody waits for. */
const begun = new Set<string>();
const readyWaits = new Map<string, Waiting>();
const adoptedWaits = new Map<string, Waiting>();
const marks = new Map<string, () => void>();

function wait(on: Map<string, Waiting>, key: string, limitMs?: number): Promise<boolean> {
  return new Promise((resolve) => {
    const giveUp = (): void => on.get(key)?.settle(false);
    const limit = limitMs === undefined ? undefined : setTimeout(giveUp, limitMs);
    on.set(key, {
      settle: (came) => {
        clearTimeout(limit);
        on.delete(key);
        resolve(came);
      },
    });
  });
}

/**
 * Moves tabs into a new window without closing their sessions. True: it has
 * them, and they may go here. False: nothing has changed.
 */
export async function moveTabsToNewWindow(source: TabSource): Promise<boolean> {
  openTransferInbox();
  const label = await openWorkspaceWindow();
  if (!begun.has(label) && !(await wait(readyWaits, label, READY_LIMIT_MS))) return false;
  return sendTabs({ type: "adopt", toLabel: label }, source);
}

/**
 * Gives the tabs to a window that is there. See `moveTabsToNewWindow`. Without
 * a limit the tabs simply stay where they are until the other window has them.
 */
export async function sendTabs(
  to: Pick<WorkspaceTransfer, "type" | "toLabel">,
  source: TabSource,
  limitMs?: number,
): Promise<boolean> {
  openTransferInbox();
  const given = source.tabs();
  if (!given) return false;
  const id = crypto.randomUUID();
  const adopted = wait(adoptedWaits, id, limitMs);
  post({ ...to, id, fromLabel: currentWindowLabel(), sentAt: Date.now(), ...given });
  if (!(await adopted)) {
    post({ type: "withdrawn", id });
    return false;
  }
  let texts: Record<string, TerminalText> = {};
  let limit: ReturnType<typeof setTimeout> | undefined;
  try {
    const content = new Promise<typeof texts>((resolve) => {
      marks.set(id, () => resolve(source.content()));
    });
    // The tab would stay in both windows, and a window that closes would not.
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(new Error("no answer")), CONTENT_LIMIT_MS);
    });
    texts = await Promise.race([late, markTerminalEvents(id).then(() => content)]);
  } catch (reason) {
    // The other window has the tabs. Their terminals begin empty there.
    console.warn("[tethra] a tab has moved without what it showed", reason);
  }
  clearTimeout(limit);
  marks.delete(id);
  post({ type: "content", id, toLabel: to.toLabel ?? "main", texts });
  return true;
}

/** What a window does with the tabs that come to it. */
export interface TabTarget {
  take(transfer: WorkspaceTransfer): void;
  /** What has come until now for these tabs is in the content that follows. */
  marked(transfer: WorkspaceTransfer): void;
  /** What they showed before. Without any when it has not come. */
  content(transfer: WorkspaceTransfer, texts: Record<string, TerminalText>): void;
}

let inbox: BroadcastChannel | undefined;
let hearsMarks: Promise<void> | undefined;
let arrived: WorkspaceTransfer[] = [];
let receiver: TabTarget | undefined;
const taken = new Map<string, { transfer: WorkspaceTransfer; limit: ReturnType<typeof setTimeout> }>();

function post(message: Message): void {
  inbox?.postMessage(message);
}

/**
 * Takes in the tabs that are sent to this window, for whoever asks for them
 * with `receiveTransfers`. A window that opens behind the lock screen has no
 * workspace before the unlock, and what is sent is sent once.
 */
export function openTransferInbox(): void {
  if (inbox) return;
  inbox = workspaceBus();
  inbox.onmessage = (event) => heard(event.data as Message);
  hearsMarks = onTerminalEventsMark((id) => {
    const entry = taken.get(id);
    if (entry) receiver?.marked(entry.transfer);
    // Called now, not later: the next event is the other window's.
    marks.get(id)?.();
  }).then(
    () => undefined,
    () => undefined,
  );
}

function heard(message: Message): void {
  const label = currentWindowLabel();
  switch (message.type) {
    case "ready":
      begun.add(message.fromLabel);
      readyWaits.get(message.fromLabel)?.settle(true);
      return;
    case "adopted":
      adoptedWaits.get(message.id)?.settle(true);
      return;
    case "withdrawn":
      arrived = arrived.filter(({ id }) => id !== message.id);
      return;
    case "content":
      if (message.toLabel === label) contentOf(message.id, message.texts);
      return;
    default: {
      const mine = message.type === "adopt" ? message.toLabel === label : isMainWindow();
      if (!mine || message.fromLabel === label) return;
      if (receiver) takeIn(message);
      else arrived.push(message);
    }
  }
}

function contentOf(id: string, texts: Record<string, TerminalText>): void {
  const entry = taken.get(id);
  if (!entry) return;
  clearTimeout(entry.limit);
  taken.delete(id);
  receiver?.content(entry.transfer, texts);
}

function takeIn(transfer: WorkspaceTransfer): void {
  const limit = setTimeout(() => contentOf(transfer.id, {}), CONTENT_LIMIT_MS);
  taken.set(transfer.id, { transfer, limit });
  receiver?.take(transfer);
  post({ type: "adopted", id: transfer.id });
}

/**
 * From now on `target` gets the tabs, beginning with those that are here. The
 * window has to listen to its terminals' events by then.
 */
export function receiveTransfers(target: TabTarget): () => void {
  openTransferInbox();
  receiver = target;
  const waiting = arrived;
  arrived = [];
  for (const transfer of waiting) takeIn(transfer);
  // Without the marks it could not tell what it has seen from what is new.
  void hearsMarks?.then(() => post({ type: "ready", fromLabel: currentWindowLabel() }));
  return () => {
    if (receiver === target) receiver = undefined;
  };
}

/**
 * The panes of a transfer as they are by now. A lock closes the connections to
 * hosts, also those of a tab that was on its way: what left before it and was
 * connected then waits for its connection.
 */
export function heldByLock({ panes, sentAt }: WorkspaceTransfer): readonly Pane[] {
  if (!lockedSince(sentAt)) return panes;
  return panes.map((pane) =>
    pane.kind !== "local" && pane.status.s === "connected"
      ? { ...pane, status: { s: "paused" } }
      : pane,
  );
}
