// Tokyo Night, by enkia.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "enkia",
  licence: "MIT",
  url: "https://github.com/enkia/tokyo-night-vscode-theme",
} as const;

export const TOKYO_NIGHT: TerminalThemeDef = {
  id: "tokyo-night",
  name: "Tokyo Night",
  appearance: "dark",
  source,
  background: "#1a1b26",
  foreground: "#a9b1d6",
  cursor: "#c0caf5",
  // #515c7e4d in the original, as it looks on the background.
  selection: "#2b2f41",
  ansi: [
    "#363b54", // black
    "#f7768e", // red
    "#73daca", // green
    "#e0af68", // yellow
    "#7aa2f7", // blue
    "#bb9af7", // magenta
    "#7dcfff", // cyan
    "#787c99", // white
    "#363b54", // bright black
    "#f7768e", // bright red
    "#73daca", // bright green
    "#e0af68", // bright yellow
    "#7aa2f7", // bright blue
    "#bb9af7", // bright magenta
    "#7dcfff", // bright cyan
    "#acb0d0", // bright white
  ],
};
