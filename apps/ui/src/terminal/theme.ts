// Terminal themes live in the folder beside this file. This is the path the
// rest of the app imports them from.
import { currentXtermTheme } from "./theme/index";

export * from "./theme/index";

/** The former name of `currentXtermTheme`, which the terminal registry still calls. */
export const themeFromAppTokens = currentXtermTheme;
