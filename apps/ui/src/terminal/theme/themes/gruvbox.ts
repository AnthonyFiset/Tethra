// Gruvbox, by Pavel Pertsev, in its medium contrast.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "Pavel Pertsev",
  licence: "MIT",
  url: "https://github.com/jdinhify/vscode-theme-gruvbox",
} as const;

export const GRUVBOX_DARK: TerminalThemeDef = {
  id: "gruvbox-dark",
  name: "Gruvbox Dark",
  appearance: "dark",
  source,
  background: "#282828",
  foreground: "#ebdbb2",
  cursor: "#ebdbb2",
  // #689d6a40 in the original, as it looks on the background.
  selection: "#384539",
  ansi: [
    "#3c3836", // black
    "#cc241d", // red
    "#98971a", // green
    "#d79921", // yellow
    "#458588", // blue
    "#b16286", // magenta
    "#689d6a", // cyan
    "#a89984", // white
    "#928374", // bright black
    "#fb4934", // bright red
    "#b8bb26", // bright green
    "#fabd2f", // bright yellow
    "#83a598", // bright blue
    "#d3869b", // bright magenta
    "#8ec07c", // bright cyan
    "#ebdbb2", // bright white
  ],
};

export const GRUVBOX_LIGHT: TerminalThemeDef = {
  id: "gruvbox-light",
  name: "Gruvbox Light",
  appearance: "light",
  source,
  background: "#fbf1c7",
  foreground: "#3c3836",
  cursor: "#3c3836",
  // #689d6a40 in the original, as it looks on the background.
  selection: "#d6dcb0",
  ansi: [
    "#ebdbb2", // black
    "#cc241d", // red
    "#98971a", // green
    "#d79921", // yellow
    "#458588", // blue
    "#b16286", // magenta
    "#689d6a", // cyan
    "#7c6f64", // white
    "#928374", // bright black
    "#9d0006", // bright red
    "#79740e", // bright green
    "#b57614", // bright yellow
    "#076678", // bright blue
    "#8f3f71", // bright magenta
    "#427b58", // bright cyan
    "#3c3836", // bright white
  ],
};
