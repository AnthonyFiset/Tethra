// A command block's header, buttons and marks stand on the terminal's
// background, so every colour they name has to be one of the terminal theme.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { contrastRatio } from "../color";
import { resolveTheme } from "../resolve";
import { BUILT_IN_THEMES } from "../themes";
import type { Hex } from "../types";

const app = readFileSync("apps/ui/src/styles.css", "utf8");
const blocks = readFileSync("apps/ui/src/terminal/blocks.css", "utf8");

/** What the names of the window's colours stand for in the chrome of a block. */
const scope = new Map(
  [...(app.match(/\.tethra-block-overlay-root \{[^}]*--color-[^}]*\}/)?.[0] ?? "").matchAll(
    /(--color-[a-z-]+): var\((--term-[a-z-]+)\);/g,
  )].map(([, name, themed]) => [name, themed]),
);

/** The rules for what is drawn over the rows. The menu is the window's and is left out. */
const rules = [...`${app}\n${blocks}`.matchAll(/[^{}]*\.tethra-block-[^{}]*\{[^}]*\}/g)]
  .map(([rule]) => rule)
  .filter((rule) => !/\.tethra-block-menu\b/.test(rule));

test("no command block takes a colour of the window", () => {
  assert.ok(rules.length > 10, "the rules were found");
  const used = new Set(
    rules.flatMap((rule) => [...rule.matchAll(/var\((--color-[a-z-]+)/g)].map(([, name]) => name)),
  );
  assert.deepEqual([...used].filter((name) => !scope.has(name)), []);
});

test("every theme states the colours of a command block, and text in them can be read", () => {
  const onBackground = ["--color-fg", "--color-fg-muted", "--color-fg-subtle", "--color-success", "--color-warning", "--color-danger"];
  for (const def of BUILT_IN_THEMES) {
    const vars: Readonly<Record<string, Hex>> = resolveTheme(def).vars as Record<string, Hex>;
    for (const themed of scope.values()) assert.ok(vars[themed], `${def.id} has ${themed}`);
    for (const name of onBackground) {
      const colour = vars[scope.get(name) ?? ""];
      const ratio = contrastRatio(colour, vars["--term-bg"]);
      // Solarized's own text is under 4.5.
      const least = name === "--color-fg" ? Math.min(4.5, contrastRatio(def.foreground, def.background)) : 4.5;
      assert.ok(ratio >= least - 0.005, `${def.id}: ${name} ${colour} at ${ratio.toFixed(2)}`);
    }
  }
});
