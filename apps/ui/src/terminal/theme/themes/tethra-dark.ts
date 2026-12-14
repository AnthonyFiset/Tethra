import type { TerminalThemeDef } from "../types";

/**
 * Tethra's own dark theme: the colours the terminal has always had.
 *
 * It shares one ramp with the app chrome. Wherever the stylesheet names a
 * colour as a design token (background, text, accent, status colours, lines),
 * the value here is that token's value, and a test holds the two equal: change
 * a token and this file together.
 */
export const TETHRA_DARK: TerminalThemeDef = {
  id: "tethra-dark",
  name: "Tethra Dark",
  appearance: "dark",
  source: { author: "Tethra", licence: "Apache-2.0" },
  background: "#0d0d0d",
  foreground: "#ededee",
  cursor: "#3d8ef0",
  selection: "#2c4a75",
  ansi: [
    "#1b1b1b", // black: the chrome's elevated surface
    "#e5544b", // red
    "#3fb950", // green
    "#d29922", // yellow
    "#3d8ef0", // blue
    "#c678dd", // magenta
    "#56b6c2", // cyan
    "#b4b6bb", // white: the chrome's muted text
    "#8b8d93", // bright black: the chrome's subtle text
    "#ff7b72", // bright red
    "#56d364", // bright green
    "#e3b341", // bright yellow
    "#5aa0f5", // bright blue
    "#d2a8ff", // bright magenta
    "#76e3ea", // bright cyan
    "#ededee", // bright white: the chrome's text
  ],
  // Black is a fill here: as text it has a grey of its own, quieter than
  // bright black.
  textSubstitutes: { 0: "#7a7c82" },
  // The chrome's tokens, in place of the values that would be worked out from
  // the background and the text colour.
  ui: {
    "--term-fg-muted": "#b4b6bb",
    "--term-fg-subtle": "#8b8d93",
    "--term-surface": "#141414",
    "--term-surface-hover": "#222222",
    "--term-line": "#2c2d31",
    "--term-line-strong": "#3f4046",
    "--term-accent-soft": "#8bb8ff",
    "--term-scrollbar-thumb": "#3f4046",
    "--term-scrollbar-thumb-hover": "#4a4a4a",
    "--term-scrollbar-thumb-active": "#5a5a5a",
  },
};
