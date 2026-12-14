// Dracula, by Zeno Rocha and the Dracula Theme project.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "Dracula Theme",
  licence: "MIT",
  url: "https://github.com/dracula/visual-studio-code",
} as const;

export const DRACULA: TerminalThemeDef = {
  id: "dracula",
  name: "Dracula",
  appearance: "dark",
  source,
  background: "#282a36",
  foreground: "#f8f8f2",
  cursor: "#f8f8f2",
  selection: "#44475a",
  ansi: [
    "#21222c", // black
    "#ff5555", // red
    "#50fa7b", // green
    "#f1fa8c", // yellow
    "#bd93f9", // blue
    "#ff79c6", // magenta
    "#8be9fd", // cyan
    "#f8f8f2", // white
    "#6272a4", // bright black
    "#ff6e6e", // bright red
    "#69ff94", // bright green
    "#ffffa5", // bright yellow
    "#d6acff", // bright blue
    "#ff92df", // bright magenta
    "#a4ffff", // bright cyan
    "#ffffff", // bright white
  ],
};
