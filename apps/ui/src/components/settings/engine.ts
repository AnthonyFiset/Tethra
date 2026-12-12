// What Settings says about the engine that draws a terminal. The words follow
// from the same answer that opens a tab, so none of them can name an engine
// that is not in use.
import type { TerminalEnginePref } from "../../lib/prefs";
import { resolveTerminalEngine } from "../../terminal/nativeMetal";

export const STANDARD_ENGINE = "Standard (xterm.js)";

export interface EngineText {
  /** What can be chosen; absent while there is nothing to choose. */
  readonly options?: Readonly<Record<TerminalEnginePref, string>>;
  readonly detail: string;
  /** The engine of tabs opened from now on. */
  readonly status: string;
}

/** Undefined where the row would say nothing: this machine has one engine, and no other was chosen. */
export function engineText(
  pref: TerminalEnginePref,
  blocksOn: boolean,
  metalAvailable: boolean,
): EngineText | undefined {
  const { engine, reason } = resolveTerminalEngine(pref, blocksOn, metalAvailable);
  if (reason === "unavailable") {
    return pref === "native-metal"
      ? {
          detail: "The native Metal engine is not available on this machine.",
          status: "New tabs use the standard engine.",
        }
      : undefined;
  }
  if (blocksOn) {
    return {
      detail:
        "The native Metal engine has no prompt box and no block headers. Turn them off below to use it.",
      status: "New tabs use the standard engine.",
    };
  }
  return {
    options: {
      auto: "Automatic (native Metal)",
      "native-metal": "Native Metal",
      xterm: STANDARD_ENGINE,
    },
    detail:
      "What draws the terminal. Native Metal always has the colors of Tethra Dark, and takes no text from input methods (Chinese, Japanese, Korean, accents typed with a dead key).",
    status:
      engine === "native-metal"
        ? "New tabs use the native Metal engine. Open tabs keep theirs."
        : "New tabs use the standard engine. Open tabs keep theirs.",
  };
}
