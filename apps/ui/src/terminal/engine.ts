/**
 * Terminal engine boundary (Phase 1 xterm.js ↔ Phase 2 native macOS Metal GPU).
 *
 * Keeps the rest of the UI decoupled from the underlying terminal renderer so
 * macOS runs the native Rust + AppKit + CAMetalLayer + CoreText GPU engine
 * while non-macOS platforms (and opt-in xterm/block-overlay mode) continue
 * running the hardened Phase 1 xterm.js engine cleanly.
 */

export type TerminalEngineKind = "xterm" | "native-metal";

export interface TerminalEngineCallbacks {
  onInput: (data: Uint8Array) => void;
  onResize: (cols: number, rows: number) => void;
  onCwd?: (cwd: string) => void;
  onGitBranch?: (branch: string) => void;
}
