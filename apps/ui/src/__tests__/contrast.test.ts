// Every text colour of the window on every surface it is put on, light and
// dark, worked out from the stylesheet. docs/DESIGN.md asks for 4.5:1.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { tagHue, tintInk } from "../lib/tagColors";
import { contrastRatio, mix, parseHex, toHex } from "../terminal/theme/color";
import type { Hex } from "../terminal/theme/types";
import { lightTokens, ruleDeclarations, themeTokens } from "./stylesheet";

const SIDES = { dark: themeTokens(), light: { ...themeTokens(), ...lightTokens() } };
type Side = keyof typeof SIDES;

const colour = (side: Side, name: string): Hex => {
  const value = SIDES[side][`--color-${name}`];
  assert.match(value ?? "", /^#[0-9a-f]{6}$/i, `--color-${name} on the ${side} side`);
  return value as Hex;
};

function problems(check: (side: Side, say: (pair: string, ratio: number, least: number) => void) => void): string[] {
  const found: string[] = [];
  for (const side of ["dark", "light"] as const) {
    check(side, (pair, ratio, least) => {
      if (ratio < least) found.push(`${side}: ${pair} has ${ratio.toFixed(2)}, not ${least}`);
    });
  }
  return found;
}

test("the light set names every colour the dark one does, and no other", () => {
  const colours = (tokens: Record<string, string>) =>
    Object.keys(tokens).filter((name) => name.startsWith("--color-")).sort();
  assert.deepEqual(colours(lightTokens()), colours(themeTokens()));
});

const INKS = ["fg", "fg-muted", "fg-subtle", "accent", "accent-hover", "accent-soft", "danger", "success", "warning"];

/**
 * The pairs of the dark side that have less than 4.5: signs, and print beside
 * a name in the full strength, on a row that is pointed at or chosen.
 */
const DARK_SIGNS: Record<string, number> = {
  "danger on hover": 4.3,
  "fg-subtle on active": 4.3,
  "accent on active": 4.3,
  "danger on active": 3.8,
};

test("every text colour can be read on every surface", () => {
  assert.deepEqual(
    problems((side, say) => {
      for (const back of ["base", "rail", "surface", "elevated", "hover", "active"]) {
        for (const ink of INKS) {
          const pair = `${ink} on ${back}`;
          const least = (side === "dark" ? DARK_SIGNS[pair] : undefined) ?? 4.5;
          say(pair, contrastRatio(colour(side, ink), colour(side, back)), least);
        }
      }
    }),
    [],
  );
});

test("every word on the chosen row of the prompt box's list can be read", () => {
  const css = readFileSync("apps/ui/src/terminal/input/input.css", "utf8");
  const chosen = '.tin-menu-row[aria-selected="true"]';
  const rules = [...css.matchAll(/^([^{}]+?)\s*\{([^}]*)\}/gm)].map(([, of, what]) => ({
    of: of.replace(/\/\*[^]*?\*\//g, "").split(",").map((each) => each.trim()),
    what,
  }));
  const value = (selector: string, name: string) =>
    rules.filter((rule) => rule.of.includes(selector))
      .map((rule) => new RegExp(`(?:^|[\\s;])${name}: var\\(--color-([\\w-]+)\\)`).exec(rule.what)?.[1])
      .filter((each) => each !== undefined)
      .at(-1);
  const back = value(chosen, "background") ?? "";
  assert.deepEqual(
    problems((side, say) => {
      for (const word of ["command", "note", "about", "group", "further"]) {
        const ink = value(`${chosen} .tin-menu-${word}`, "color") ?? "fg-subtle";
        say(`${word} (${ink} on ${back})`, contrastRatio(colour(side, ink), colour(side, back)), 4.5);
      }
    }),
    [],
  );
});

test("a placeholder has one of those colours, not the browser's or the framework's half strength", () => {
  // That is 3.2:1 on the light side.
  assert.equal(ruleDeclarations("::placeholder")?.color, "var(--color-fg-subtle)");
});

test("a primary button can be read, also under the pointer", () => {
  assert.deepEqual(
    problems((side, say) => {
      for (const fill of ["accent", "accent-hover"]) {
        say(`on-accent on ${fill}`, contrastRatio(colour(side, "on-accent"), colour(side, fill)), 4.5);
      }
    }),
    [],
  );
});

test("a message can be read on a wash of its own colour", () => {
  // bg-danger/10 and its kin, over the surfaces messages stand on.
  assert.deepEqual(
    problems((side, say) => {
      for (const back of ["surface", "elevated"]) {
        for (const ink of ["accent", "danger", "warning"]) {
          const wash = mix(colour(side, ink), colour(side, back), 0.1);
          say(`${ink} on its wash over ${back}`, contrastRatio(colour(side, ink), wash), 4);
          say(`fg on the ${ink} wash over ${back}`, contrastRatio(colour(side, "fg"), wash), 7);
        }
      }
    }),
    [],
  );
});

test("a host's colour can be seen on both sides, whichever was picked", () => {
  // What color-mix(in srgb, <colour> <share>, <text>) comes to.
  assert.match(tintInk("#123456"), /^color-mix\(in srgb, #123456 var\(--tint-share\), var\(--color-fg\)\)$/);
  const source = readFileSync("apps/ui/src/hosts/HostFormModal.tsx", "utf8");
  const list = /const SWATCHES = \[([^\]]*)\]/.exec(source)?.[1] ?? "";
  const swatches = (list.match(/#[0-9a-f]{6}/gi) ?? []).map((each) => each.toLowerCase() as Hex);
  assert.ok(swatches.length >= 8);
  // The colour of a tag's letter: any hue at 55% and 62%.
  const tags = Array.from({ length: 36 }, (_, i) => {
    const hue = (tagHue("x") + i * 10) % 360;
    const a = 0.55 * Math.min(0.62, 0.38);
    const channel = (n: number) => {
      const k = (n + hue / 30) % 12;
      return Math.round(255 * (0.62 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return toHex([channel(0), channel(8), channel(4)]);
  });
  const css = readFileSync("apps/ui/src/styles.css", "utf8");
  const shares = [...css.matchAll(/--tint-share: (\d+)%;/g)].map((match) => Number(match[1]) / 100);
  assert.equal(shares.length, 2);
  assert.deepEqual(
    problems((side, say) => {
      for (const tint of [...swatches, ...tags]) {
        const drawn = mix(tint, colour(side, "fg"), shares[side === "dark" ? 0 : 1]);
        assert.equal(parseHex(drawn).length, 3);
        for (const back of ["surface", "elevated", "hover", "active"]) {
          say(`${tint} on ${back}`, contrastRatio(drawn, colour(side, back)), 3);
        }
      }
    }),
    [],
  );
});

test("components take their colours from the stylesheet", () => {
  // A colour written into a component stays what it is when the window turns
  // light. The colours a user picks a host's from are data.
  const allowed = new Set(["hosts/HostFormModal.tsx", "App.tsx", "terminal/windows.ts"]);
  const root = "apps/ui/src";
  const found: string[] = [];
  const visit = (folder: string): void => {
    for (const entry of readdirSync(`${root}/${folder}`, { withFileTypes: true })) {
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!["__tests__", "theme", "generated", "dev"].includes(entry.name)) visit(file);
      } else if (entry.name.endsWith(".tsx") && !allowed.has(file)) {
        const code = readFileSync(`${root}/${file}`, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
        // A fallback inside var() is for a stylesheet that is not there.
        const bare = code.replace(/var\(--[\w-]+, #[0-9a-f]{6}\)/gi, "");
        for (const match of bare.matchAll(/#[0-9a-f]{6}\b|\brgba?\(|\btext-(?:white|black)\b|\bbg-white\b/gi)) {
          found.push(`${file}: ${match[0]}`);
        }
      }
    }
  };
  visit("");
  assert.deepEqual(found, []);
});
