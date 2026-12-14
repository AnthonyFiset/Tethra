// The terminal's default colours and the app chrome's tokens are one ramp:
// where the stylesheet names a colour, the default theme uses that colour.
// Change a token without the theme, or the theme without the token, and the
// terminal and the chrome around it drift apart; these tests say where.
import assert from "node:assert/strict";
import { test } from "node:test";

import { readStylesheet, ruleDeclarations, themeTokens } from "../../../__tests__/stylesheet";
import { currentXtermTheme, themeFromAppTokens } from "../../theme";
import { resolveTheme } from "../resolve";
import { TETHRA_DARK } from "../themes/tethra-dark";

const tokens = themeTokens();

test("every token reaches the page, whether or not a class uses it", () => {
  // Tailwind writes a token to the root element only when a class names it,
  // unless the block is marked static. Code and later rules read tokens
  // through var(), so none may go missing for want of a class.
  assert.match(readStylesheet(), /^@theme static \{$/m);
});

test("the theme a new terminal is given uses the stylesheet's colours", () => {
  const theme = themeFromAppTokens();
  assert.deepEqual(
    {
      background: theme.background,
      foreground: theme.foreground,
      cursor: theme.cursor,
      cursorAccent: theme.cursorAccent,
      scrollbarSliderBackground: theme.scrollbarSliderBackground,
      black: theme.black,
      red: theme.red,
      green: theme.green,
      yellow: theme.yellow,
      blue: theme.blue,
      white: theme.white,
      brightBlack: theme.brightBlack,
      brightBlue: theme.brightBlue,
      brightWhite: theme.brightWhite,
    },
    {
      background: tokens["--color-base"],
      foreground: tokens["--color-fg"],
      cursor: tokens["--color-accent"],
      cursorAccent: tokens["--color-base"],
      scrollbarSliderBackground: tokens["--color-line-strong"],
      black: tokens["--color-elevated"],
      red: tokens["--color-danger"],
      green: tokens["--color-success"],
      yellow: tokens["--color-warning"],
      blue: tokens["--color-accent"],
      white: tokens["--color-fg-muted"],
      brightBlack: tokens["--color-fg-subtle"],
      brightBlue: tokens["--color-accent-hover"],
      brightWhite: tokens["--color-fg"],
    },
  );
});

test("the name the terminal registry still calls gives the current theme, one object each time", () => {
  assert.equal(themeFromAppTokens, currentXtermTheme);
  assert.equal(themeFromAppTokens(), themeFromAppTokens());
});

test("chrome drawn on the terminal reads the same colours as the chrome around it", () => {
  const { vars } = resolveTheme(TETHRA_DARK);
  assert.deepEqual(
    {
      "--term-bg": vars["--term-bg"],
      "--term-fg": vars["--term-fg"],
      "--term-fg-muted": vars["--term-fg-muted"],
      "--term-fg-subtle": vars["--term-fg-subtle"],
      "--term-surface": vars["--term-surface"],
      "--term-surface-hover": vars["--term-surface-hover"],
      "--term-line": vars["--term-line"],
      "--term-line-strong": vars["--term-line-strong"],
      "--term-accent": vars["--term-accent"],
      "--term-accent-soft": vars["--term-accent-soft"],
      "--term-success": vars["--term-success"],
      "--term-danger": vars["--term-danger"],
      "--term-warning": vars["--term-warning"],
      "--term-scrollbar-thumb": vars["--term-scrollbar-thumb"],
    },
    {
      "--term-bg": tokens["--color-base"],
      "--term-fg": tokens["--color-fg"],
      "--term-fg-muted": tokens["--color-fg-muted"],
      "--term-fg-subtle": tokens["--color-fg-subtle"],
      "--term-surface": tokens["--color-surface"],
      "--term-surface-hover": tokens["--color-hover"],
      "--term-line": tokens["--color-line"],
      "--term-line-strong": tokens["--color-line-strong"],
      "--term-accent": tokens["--color-accent"],
      "--term-accent-soft": tokens["--color-accent-soft"],
      "--term-success": tokens["--color-success"],
      "--term-danger": tokens["--color-danger"],
      "--term-warning": tokens["--color-warning"],
      "--term-scrollbar-thumb": tokens["--color-line-strong"],
    },
  );
});

test("the terminal's scrollbar thumb lights up on hover like every other scrollbar", () => {
  const hover = ruleDeclarations("::-webkit-scrollbar-thumb:hover");
  assert.equal(
    resolveTheme(TETHRA_DARK).vars["--term-scrollbar-thumb-hover"],
    tokens["--color-scrollbar-thumb-hover"],
  );
  assert.equal(hover?.["background-color"], "var(--color-scrollbar-thumb-hover)");
});

test("the terminal's backgrounds follow the theme, with today's colour until it is written", () => {
  // The pane behind the grid reads the name older rules use, which the theme
  // points at its own background.
  assert.equal(
    ruleDeclarations("[data-terminal-surface]")?.["background-color"],
    "var(--terminal-bg, #0d0d0d) !important",
  );
  assert.match(resolveTheme(TETHRA_DARK).css, /^ {2}--terminal-bg: var\(--term-bg\);$/m);
  // xterm's own stylesheet paints the viewport black; the override must name
  // the theme's background.
  assert.equal(
    ruleDeclarations("[data-terminal-surface] .xterm-viewport")?.["background-color"],
    "var(--term-bg, #0d0d0d) !important",
  );
});
