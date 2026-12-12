// Catppuccin, by the Catppuccin project: its darkest and its light flavour.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "Catppuccin",
  licence: "MIT",
  url: "https://github.com/catppuccin/vscode",
} as const;

export const CATPPUCCIN_MOCHA: TerminalThemeDef = {
  id: "catppuccin-mocha",
  name: "Catppuccin Mocha",
  appearance: "dark",
  source,
  background: "#1e1e2e",
  foreground: "#cdd6f4",
  cursor: "#f5e0dc",
  selection: "#585b70",
  ansi: [
    "#45475a", // black
    "#f38ba8", // red
    "#a6e3a1", // green
    "#f9e2af", // yellow
    "#89b4fa", // blue
    "#f5c2e7", // magenta
    "#94e2d5", // cyan
    "#a6adc8", // white
    "#585b70", // bright black
    "#f37799", // bright red
    "#89d88b", // bright green
    "#ebd391", // bright yellow
    "#74a8fc", // bright blue
    "#f2aede", // bright magenta
    "#6bd7ca", // bright cyan
    "#bac2de", // bright white
  ],
};

export const CATPPUCCIN_LATTE: TerminalThemeDef = {
  id: "catppuccin-latte",
  name: "Catppuccin Latte",
  appearance: "light",
  source,
  background: "#eff1f5",
  foreground: "#4c4f69",
  cursor: "#dc8a78",
  selection: "#acb0be",
  ansi: [
    "#5c5f77", // black
    "#d20f39", // red
    "#40a02b", // green
    "#df8e1d", // yellow
    "#1e66f5", // blue
    "#ea76cb", // magenta
    "#179299", // cyan
    "#acb0be", // white
    "#6c6f85", // bright black
    "#de293e", // bright red
    "#49af3d", // bright green
    "#eea02d", // bright yellow
    "#456eff", // bright blue
    "#fe85d8", // bright magenta
    "#2d9fa8", // bright cyan
    "#bcc0cc", // bright white
  ],
};
