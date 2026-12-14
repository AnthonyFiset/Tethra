import type { TerminalThemeDef } from "../types";

/**
 * Tethra's own light theme: ink on paper. It is drawn, not the dark theme
 * turned round. Yellow becomes ochre and cyan teal, because their dark-theme
 * hues cannot be read on white, and the bright colours are deeper than the
 * normal ones: on paper, emphasis is more ink.
 *
 * White and bright white stay light, so that a program that fills a cell with
 * them still gets a light cell. As text they have inks of their own.
 */
export const TETHRA_LIGHT: TerminalThemeDef = {
  id: "tethra-light",
  name: "Tethra Light",
  appearance: "light",
  source: { author: "Tethra", licence: "Apache-2.0" },
  background: "#fbfbfc",
  foreground: "#1c1d21",
  cursor: "#175ebd",
  selection: "#cfe0f8",
  ansi: [
    "#1c1d21", // black
    "#bf3029", // red
    "#17743a", // green
    "#845c00", // yellow
    "#1a66cc", // blue
    "#9b3fb8", // magenta
    "#0f7b8a", // cyan
    "#d9dbe0", // white
    "#62656c", // bright black
    "#a3241f", // bright red
    "#11602e", // bright green
    "#6b4a00", // bright yellow
    "#0f55b3", // bright blue
    "#7f2f9c", // bright magenta
    "#0a6673", // bright cyan
    "#ffffff", // bright white
  ],
  textSubstitutes: { 7: "#4f5259", 15: "#1c1d21" },
  ui: {
    "--term-fg-muted": "#4f5259",
    "--term-fg-subtle": "#5b5e65",
    "--term-surface": "#f3f4f6",
    "--term-line": "#dcdfe4",
    "--term-line-strong": "#bfc3cc",
    "--term-accent-soft": "#0f55b3",
  },
};
