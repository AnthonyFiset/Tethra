// Nord, by Sven Greb and Arctic Ice Studio.
// NOTICE.md says where every value was checked.
import type { TerminalThemeDef } from "../types";

const source = {
  author: "Sven Greb",
  licence: "MIT",
  url: "https://github.com/nordtheme/visual-studio-code",
} as const;

export const NORD: TerminalThemeDef = {
  id: "nord",
  name: "Nord",
  appearance: "dark",
  source,
  background: "#2e3440",
  foreground: "#d8dee9",
  cursor: "#d8dee9",
  // #434c5ecc in the original, as it looks on the background.
  selection: "#3f4758",
  ansi: [
    "#3b4252", // black
    "#bf616a", // red
    "#a3be8c", // green
    "#ebcb8b", // yellow
    "#81a1c1", // blue
    "#b48ead", // magenta
    "#88c0d0", // cyan
    "#e5e9f0", // white
    "#4c566a", // bright black
    "#bf616a", // bright red
    "#a3be8c", // bright green
    "#ebcb8b", // bright yellow
    "#81a1c1", // bright blue
    "#b48ead", // bright magenta
    "#8fbcbb", // bright cyan
    "#eceff4", // bright white
  ],
};
