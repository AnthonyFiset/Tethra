/** Multi-window helpers. Sessions stay in Rust; windows only hold layout. */

import {
  createWebviewWindow,
  currentWebviewLabel,
} from "../lib/ipc";
import { SOLID } from "../lib/materials";
import { lockedSince } from "../sessions/lockState";
import type { Pane, TabState } from "../sessions/tabState";
import { currentTheme } from "./theme";

const CHANNEL = "tethra-workspace";

export type WorkspaceTransfer = {
  type: "adopt" | "reclaim";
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
  });
  return label;
}

/** Move tabs into a new window without closing Rust sessions. */
export async function moveTabsToNewWindow(
  payload: Pick<WorkspaceTransfer, "tabs" | "panes" | "active">,
): Promise<void> {
  const fromLabel = currentWindowLabel();
  const label = await openWorkspaceWindow();
  // Give the new window a moment to mount listeners.
  await new Promise((r) => setTimeout(r, 250));
  const bus = workspaceBus();
  const message: WorkspaceTransfer = {
    type: "adopt",
    fromLabel,
    sentAt: Date.now(),
    toLabel: label,
    ...payload,
  };
  bus.postMessage(message);
  // Also stash for windows that race the broadcast.
  sessionStorage.setItem(`tethra.transfer.${label}`, JSON.stringify(message));
  bus.close();
}

let inbox: BroadcastChannel | undefined;
let arrived: WorkspaceTransfer[] = [];
let receiver: ((transfer: WorkspaceTransfer) => void) | undefined;

/**
 * Takes in the tabs that are sent to this window, for whoever asks for them
 * with `receiveTransfers`. A window that opens behind the lock screen has no
 * workspace before the unlock, and what is sent is sent once.
 */
export function openTransferInbox(): void {
  if (inbox) return;
  const label = currentWindowLabel();
  inbox = workspaceBus();
  inbox.onmessage = (event) => {
    const transfer = event.data as WorkspaceTransfer;
    const mine =
      transfer.type === "adopt" ? transfer.toLabel === label : isMainWindow();
    if (!mine || transfer.fromLabel === label) return;
    if (receiver) receiver(transfer);
    else arrived.push(transfer);
  };
}

/** From now on `take` gets the tabs, beginning with those that are here. */
export function receiveTransfers(take: (transfer: WorkspaceTransfer) => void): () => void {
  openTransferInbox();
  receiver = take;
  const pending = takePendingTransfer(currentWindowLabel());
  const waiting = arrived;
  arrived = [];
  // Both ways may have brought the same.
  const heard = waiting.some((transfer) => transfer.type === "adopt");
  for (const transfer of pending && !heard ? [pending, ...waiting] : waiting) take(transfer);
  return () => {
    if (receiver === take) receiver = undefined;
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

function takePendingTransfer(label: string): WorkspaceTransfer | null {
  const key = `tethra.transfer.${label}`;
  const raw = sessionStorage.getItem(key);
  if (!raw) return null;
  sessionStorage.removeItem(key);
  try {
    return JSON.parse(raw) as WorkspaceTransfer;
  } catch {
    return null;
  }
}
