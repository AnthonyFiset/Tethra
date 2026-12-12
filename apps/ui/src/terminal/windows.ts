/** Multi-window helpers. Sessions stay in Rust; windows only hold layout. */

import {
  createWebviewWindow,
  currentWebviewLabel,
} from "../lib/ipc";
import { SOLID } from "../lib/materials";
import type { Pane, TabState } from "../sessions/tabState";
import { currentTheme } from "./theme";

const CHANNEL = "tethra-workspace";

export type WorkspaceTransfer = {
  type: "adopt" | "reclaim";
  fromLabel: string;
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
    toLabel: label,
    ...payload,
  };
  bus.postMessage(message);
  // Also stash for windows that race the broadcast.
  sessionStorage.setItem(`tethra.transfer.${label}`, JSON.stringify(message));
  bus.close();
}

export function takePendingTransfer(label: string): WorkspaceTransfer | null {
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
