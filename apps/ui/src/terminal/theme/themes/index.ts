// The themes the app ships, as plain data. Nothing here touches the DOM or
// reads from the page: every theme can be loaded and checked under Node,
// which is where the rules of validate.ts are held over this list.
import type { TerminalThemeDef } from "../types";
import { TETHRA_DARK } from "./tethra-dark";

/**
 * Every theme the app ships. The first one is the theme used when the stored
 * choice names a theme that does not exist.
 */
export const BUILT_IN_THEMES: readonly TerminalThemeDef[] = [TETHRA_DARK];
