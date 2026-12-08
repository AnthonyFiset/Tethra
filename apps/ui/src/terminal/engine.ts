/**
 * Terminal engine boundary (Phase 1 → Phase 2 seam).
 *
 * Keeps the rest of the UI decoupled from the underlying terminal renderer so
 * the macOS build can swap the viewport surface from the hardened xterm.js
 * engine (Phase 1) to a native Metal GPU NSView engine (Phase 2 — e.g.
 * GhosttyKit / alacritty_terminal+Metal / Warp engine) without changing vault,
 * SSH, SFTP, tabs, splits, or clipboard wiring.
 */

export type TerminalEngineKind = "xterm" | "native-metal";

export interface TerminalEngineCapabilities {
  kind: TerminalEngineKind;
  gpuAccelerated: boolean;
  nativeClipboard: boolean;
  synchronizedOutput: boolean;
  bracketedPaste: boolean;
  osc52Clipboard: boolean;
}

export interface TerminalEngineCallbacks {
  onInput: (data: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
  onCwd?: (cwd: string) => void;
  onGitBranch?: (branch: string) => void;
}

export interface TerminalEngineAdapter {
  readonly capabilities: TerminalEngineCapabilities;
  create(sessionId: string, callbacks: TerminalEngineCallbacks): void;
  attach(sessionId: string, container: HTMLElement): void;
  write(sessionId: string, data: number[] | Uint8Array): void;
  paste(sessionId: string, text: string): Promise<void>;
  getSelectionForCopy(sessionId: string): string;
  copySelection(sessionId: string): Promise<boolean>;
  focus(sessionId: string): void;
  fit(sessionId: string): void;
  clear(sessionId: string): void;
  reset(sessionId: string): void;
  dispose(sessionId: string): void;
}

export function activeTerminalEngineKind(): TerminalEngineKind {
  return "xterm";
}
