/**
 * Terminal engine boundary (Phase 1 xterm.js ↔ Phase 2 native macOS Metal GPU).
 *
 * Keeps the rest of the UI decoupled from the underlying terminal renderer so
 * macOS runs the native Rust + AppKit + CAMetalLayer + CoreText GPU engine
 * while non-macOS platforms (and opt-in xterm/block-overlay mode) continue
 * running the hardened Phase 1 xterm.js engine cleanly.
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
  /** Resolves to whether the text was written. */
  paste(sessionId: string, text: string): Promise<boolean>;
  getSelectionForCopy(sessionId: string): string;
  copySelection(sessionId: string): Promise<boolean>;
  focus(sessionId: string): void;
  fit(sessionId: string): void;
  clear(sessionId: string): void;
  reset(sessionId: string): void;
  dispose(sessionId: string): void;
}
