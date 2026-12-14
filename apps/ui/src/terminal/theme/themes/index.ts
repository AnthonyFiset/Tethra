// The themes the app ships, as plain data. Nothing here touches the DOM or
// reads from the page: every theme can be loaded and checked under Node,
// which is where the rules of validate.ts are held over this list.
import type { TerminalThemeDef } from "../types";
import { CATPPUCCIN_LATTE, CATPPUCCIN_MOCHA } from "./catppuccin";
import { DRACULA } from "./dracula";
import { GRUVBOX_DARK, GRUVBOX_LIGHT } from "./gruvbox";
import { NORD } from "./nord";
import { SOLARIZED_DARK, SOLARIZED_LIGHT } from "./solarized";
import { TETHRA_DARK } from "./tethra-dark";
import { TETHRA_LIGHT } from "./tethra-light";
import { TOKYO_NIGHT } from "./tokyo-night";

/**
 * Every theme the app ships, in the order to list them. The first one is the
 * theme used when the stored choice names a theme that does not exist.
 */
export const BUILT_IN_THEMES: readonly TerminalThemeDef[] = [
  TETHRA_DARK,
  TETHRA_LIGHT,
  CATPPUCCIN_LATTE,
  CATPPUCCIN_MOCHA,
  DRACULA,
  GRUVBOX_DARK,
  GRUVBOX_LIGHT,
  NORD,
  SOLARIZED_DARK,
  SOLARIZED_LIGHT,
  TOKYO_NIGHT,
];
