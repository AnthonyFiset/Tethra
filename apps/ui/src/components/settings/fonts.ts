// The fonts Settings offers for the terminal.
import { DEFAULTS } from "../../lib/prefs";
import { isFontInstalled, type MeasureText } from "../../terminal/font/installed";

export interface FontChoice {
  readonly family: string;
  readonly label: string;
}

/** Comes with the app. */
const BUNDLED: FontChoice = { family: DEFAULTS.fontFamily, label: "JetBrains Mono" };

/** Fonts in which every character is as wide as the next, offered where they are installed. */
const KNOWN = ["SF Mono", "Menlo", "Monaco", "Cascadia Code", "Consolas", "PT Mono", "Courier New"];

/**
 * The fonts to choose from, the stored one always among them: a font that was
 * removed, or chosen on another machine, is named and said to be missing.
 */
export function fontChoices(stored: string, measure: MeasureText | undefined): FontChoice[] {
  const has = (family: string) => measure !== undefined && isFontInstalled(family, measure);
  const choices = [BUNDLED, ...KNOWN.filter(has).map((family) => ({ family, label: family }))];
  if (!choices.some(({ family }) => family === stored)) {
    choices.push({ family: stored, label: has(stored) ? stored : `${stored} (not installed)` });
  }
  return choices;
}
