// Solarized, by Ethan Schoonover: one palette of sixteen colours, of which eight
// serve both backgrounds. Several "bright" slots are its greys, as its author
// lays them out for a terminal.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "Ethan Schoonover",
  licence: "MIT",
  url: "https://github.com/altercation/solarized",
} as const;

export const SOLARIZED_DARK: TerminalThemeDef = {
  id: "solarized-dark",
  name: "Solarized Dark",
  appearance: "dark",
  source,
  background: "#002b36",
  foreground: "#839496",
  cursor: "#839496",
  selection: "#073642",
  ansi: [
    "#073642", // black
    "#dc322f", // red
    "#859900", // green
    "#b58900", // yellow
    "#268bd2", // blue
    "#d33682", // magenta
    "#2aa198", // cyan
    "#eee8d5", // white
    "#002b36", // bright black
    "#cb4b16", // bright red
    "#586e75", // bright green
    "#657b83", // bright yellow
    "#839496", // bright blue
    "#6c71c4", // bright magenta
    "#93a1a1", // bright cyan
    "#fdf6e3", // bright white
  ],
};

export const SOLARIZED_LIGHT: TerminalThemeDef = {
  id: "solarized-light",
  name: "Solarized Light",
  appearance: "light",
  source,
  background: "#fdf6e3",
  foreground: "#657b83",
  cursor: "#657b83",
  selection: "#eee8d5",
  ansi: [
    "#073642", // black
    "#dc322f", // red
    "#859900", // green
    "#b58900", // yellow
    "#268bd2", // blue
    "#d33682", // magenta
    "#2aa198", // cyan
    "#eee8d5", // white
    "#002b36", // bright black
    "#cb4b16", // bright red
    "#586e75", // bright green
    "#657b83", // bright yellow
    "#839496", // bright blue
    "#6c71c4", // bright magenta
    "#93a1a1", // bright cyan
    "#fdf6e3", // bright white
  ],
};
