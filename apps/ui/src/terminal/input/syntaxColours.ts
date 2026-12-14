// The colours of the parts of a command line, from the terminal's theme.
//
// They are the theme's own sixteen, held to the contrast that text in the
// app's chrome has: a light theme's yellow is made for fills and for programs
// that put it on black, and nobody can read it on paper.
//
// Pure.

import { ensureContrast } from "../theme/color";
import type { TerminalPalette } from "../theme/palette";
import { FULL_CONTRAST } from "../theme/textColours";

/** Which of the theme's colours each kind of text has. The other kinds have greys of the theme. */
const ANSI = {
  "--tin-command": 4,
  "--tin-option": 6,
  "--tin-string": 3,
  "--tin-path": 2,
  "--tin-variable": 5,
  "--tin-unknown": 1,
} as const;

export type SyntaxColours = Readonly<Record<keyof typeof ANSI, string>>;

/** Custom properties for the prompt panel. See input.css. */
export function syntaxColours({ background, ansi }: TerminalPalette): SyntaxColours {
  const held = Object.entries(ANSI).map(([name, index]) => [
    name,
    ensureContrast(background, ansi[index], FULL_CONTRAST),
  ]);
  return Object.fromEntries(held) as SyntaxColours;
}
