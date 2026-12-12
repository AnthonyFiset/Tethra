// What the app draws from a theme (../resolve.ts): the xterm theme, the
// custom properties, the find colours and the style element's text.
import assert from "node:assert/strict";
import { test } from "node:test";

import { contrastRatio, isHex, mix, toHex } from "../color";
import { resolveTheme } from "../resolve";
import { BUILT_IN_THEMES } from "../themes";
import { textColours } from "../textColours";
import { TETHRA_DARK } from "../themes/tethra-dark";
import { TERM_VAR_NAMES, type Hex, type TerminalThemeDef } from "../types";

/** Tethra Dark's colours with nothing stated in `ui`: every derived value is worked out. */
const PLAIN: TerminalThemeDef = { ...TETHRA_DARK, id: "plain", ui: undefined };

function withUi(ui: NonNullable<TerminalThemeDef["ui"]>): TerminalThemeDef {
  return { ...TETHRA_DARK, id: "stated", ui };
}

test("every theme defines every custom property, each with a value of its kind", () => {
  for (const def of BUILT_IN_THEMES) {
    const { vars } = resolveTheme(def);
    assert.deepEqual(Object.keys(vars).sort(), [...TERM_VAR_NAMES].sort(), def.id);
    for (const name of TERM_VAR_NAMES) {
      if (name === "--term-cursor-width") {
        assert.match(vars[name], /^[1-9]px$/, `${def.id} ${name}`);
      } else if (name === "--term-pane-inactive-veil") {
        assert.match(vars[name], /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, 0\.\d+\)$/, `${def.id} ${name}`);
      } else {
        assert.equal(isHex(vars[name]), true, `${def.id} ${name} is ${vars[name]}`);
      }
    }
  }
});

test("the style element's text is one root rule holding each property once", () => {
  for (const def of BUILT_IN_THEMES) {
    const { css, vars } = resolveTheme(def);
    const rule = /^:root \{\n([\s\S]*)\n\}\n$/.exec(css);
    assert.ok(rule, `${def.id}: ${css.slice(0, 40)}`);
    const declared = rule[1].split("\n").map((line) => {
      const declaration = /^ {2}(--[a-z0-9-]+): ([^;{}]+);$/.exec(line);
      assert.ok(declaration, `${def.id}: unexpected line ${JSON.stringify(line)}`);
      return [declaration[1], declaration[2]];
    });
    assert.deepEqual(Object.fromEntries(declared), {
      ...vars,
      // The name rules written before themes existed use for the background.
      "--terminal-bg": "var(--term-bg)",
    });
    assert.equal(declared.length, TERM_VAR_NAMES.length + 1, "no property is declared twice");
  }
});

test("Tethra Dark gives terminals the colours they have always had", () => {
  assert.deepEqual(resolveTheme(TETHRA_DARK).xterm, {
    background: "#0d0d0d",
    foreground: "#ededee",
    cursor: "#3d8ef0",
    cursorAccent: "#0d0d0d",
    selectionBackground: "#2c4a75",
    // Worked out from the selection now; it was written by hand as #1e2f4a.
    selectionInactiveBackground: "#1e2f46",
    scrollbarSliderBackground: "#3f4046",
    scrollbarSliderHoverBackground: "#4a4a4a",
    scrollbarSliderActiveBackground: "#5a5a5a",
    black: "#1b1b1b",
    red: "#e5544b",
    green: "#3fb950",
    yellow: "#d29922",
    blue: "#3d8ef0",
    magenta: "#c678dd",
    cyan: "#56b6c2",
    white: "#b4b6bb",
    brightBlack: "#8b8d93",
    brightRed: "#ff7b72",
    brightGreen: "#56d364",
    brightYellow: "#e3b341",
    brightBlue: "#5aa0f5",
    brightMagenta: "#d2a8ff",
    brightCyan: "#76e3ea",
    brightWhite: "#ededee",
  });
});

test("a theme's own colours are published as they are", () => {
  const { vars } = resolveTheme(TETHRA_DARK);
  assert.equal(vars["--term-bg"], "#0d0d0d");
  assert.equal(vars["--term-fg"], "#ededee");
  assert.equal(vars["--term-selection"], "#2c4a75");
  assert.equal(vars["--term-cursor"], "#3d8ef0");
  assert.equal(vars["--term-cursor-accent"], "#0d0d0d");
  TETHRA_DARK.ansi.forEach((colour, index) => {
    assert.equal(vars[`--term-ansi-${index}` as keyof typeof vars], colour);
  });
  // The grid draws its bar cursor one pixel wide.
  assert.equal(vars["--term-cursor-width"], "1px");
});

test("the veil over panes without the keyboard leaves their text readable", () => {
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    const { vars } = theme;
    const veil = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(vars["--term-pane-inactive-veil"]);
    assert.ok(veil);
    const colour = toHex([Number(veil[1]), Number(veil[2]), Number(veil[3])]);
    // Every colour a command prints text in, and every colour of the chrome's
    // own text. A veil costs a colour a little: it can still be read, and one that
    // is hard to read without it keeps nearly all of what it has.
    const { colourOf } = textColours(theme, "named");
    const number = (hex: Hex) => Number.parseInt(hex.slice(1), 16);
    const text = [
      ...def.ansi.map((colour, ink) =>
        colourOf({ colour: number(colour), ink, back: number(def.background), dim: false, shape: false }),
      ),
      ...(["--term-fg", "--term-fg-muted", "--term-fg-subtle", "--term-accent-soft"] as const).map(
        (name) => vars[name] as Hex,
      ),
    ];
    for (const plain of text) {
      const veiled = mix(colour, plain, Number(veil[4]));
      const ratio = contrastRatio(veiled, def.background);
      const bare = contrastRatio(plain, def.background);
      assert.ok(ratio >= Math.min(4.5, 0.88 * bare), `${def.id}: ${plain} has ${ratio.toFixed(2)} of ${bare.toFixed(2)} under the veil`);
      if (def.source.author === "Tethra") {
        assert.ok(ratio >= 4.2, `${def.id}: ${plain} has ${ratio.toFixed(2)} under the veil`);
      }
    }
  }
  assert.equal(
    resolveTheme(TETHRA_DARK).vars["--term-pane-inactive-veil"],
    "rgba(13, 13, 13, 0.06)",
  );
});

test("the cursor's text colour is the background unless the theme states one", () => {
  assert.equal(TETHRA_DARK.cursorAccent, undefined);
  const unstated = resolveTheme(TETHRA_DARK);
  assert.equal(unstated.vars["--term-cursor-accent"], "#0d0d0d");
  assert.equal(unstated.xterm.cursorAccent, "#0d0d0d");
  const stated = resolveTheme({ ...TETHRA_DARK, id: "cursor-accent", cursorAccent: "#ffffff" });
  assert.equal(stated.vars["--term-cursor-accent"], "#ffffff");
  assert.equal(stated.xterm.cursorAccent, "#ffffff");
});

test("what a theme does not state is worked out from its background and text", () => {
  const { vars, xterm } = resolveTheme(PLAIN);
  // Text #ededee (237, 237, 238) thinned towards #0d0d0d (13, 13, 13).
  assert.equal(vars["--term-fg-muted"], "#aeaeaf"); // 72%
  assert.equal(vars["--term-fg-subtle"], "#888889"); // 55%
  assert.equal(vars["--term-surface"], "#181818"); // 5%
  assert.equal(vars["--term-surface-hover"], "#212121"); // 9%
  assert.equal(vars["--term-line"], "#2c2c2d"); // 14%
  assert.equal(vars["--term-line-strong"], "#434343"); // 24%
  assert.equal(vars["--term-block-hover-bg"], "#161616"); // 4%
  assert.equal(vars["--term-block-divider"], "#232324"); // 10%
  assert.equal(vars["--term-scrollbar-thumb"], "#3e3e3f"); // 22%
  assert.equal(vars["--term-scrollbar-thumb-hover"], "#59595a"); // 34%
  assert.equal(vars["--term-scrollbar-thumb-active"], "#747475"); // 46%
  // The accent #3d8ef0 (61, 142, 240).
  assert.equal(vars["--term-accent"], "#3d8ef0");
  assert.equal(vars["--term-accent-soft"], "#95beef"); // half accent, half text
  assert.equal(vars["--term-block-active-bg"], "#10161d"); // 7% over the background
  assert.equal(vars["--term-block-active-edge"], "#3d8ef0");
  assert.equal(vars["--term-block-active-outline"], "#254e7f"); // 50%
  assert.equal(vars["--term-focus-ring"], "#3d8ef0"); // the accent itself
  // Status colours are the ANSI ones while those stand out from the background.
  assert.equal(vars["--term-success"], "#3fb950");
  assert.equal(vars["--term-danger"], "#e5544b");
  assert.equal(vars["--term-warning"], "#d29922");
  assert.equal(vars["--term-block-fail-edge"], "#e5544b");
  assert.equal(vars["--term-selection-inactive"], "#1e2f46"); // 55% over the background
  assert.equal(xterm.scrollbarSliderBackground, "#3e3e3f");
  assert.equal(xterm.scrollbarSliderHoverBackground, "#59595a");
  assert.equal(xterm.scrollbarSliderActiveBackground, "#747475");
});

test("worked-out text colours are readable and status colours stand out, on any theme", () => {
  // Dim grey text on a mid grey: thinning alone would leave both text
  // colours and all three status colours too close to the background.
  const murky: TerminalThemeDef = {
    ...PLAIN,
    id: "murky",
    background: "#3a3a3a",
    foreground: "#c8c8c8",
    ansi: PLAIN.ansi.map((colour, index) =>
      index === 1 ? "#5a3a3a" : index === 2 ? "#3a5a3a" : index === 3 ? "#5a5a3a" : colour,
    ),
    accent: "#3a3a6a",
  };
  const { vars } = resolveTheme(murky);
  const on = (name: keyof typeof vars) => contrastRatio(vars[name] as Hex, "#3a3a3a");
  assert.ok(on("--term-fg-muted") >= 4.5, `muted ${vars["--term-fg-muted"]}`);
  assert.ok(on("--term-fg-subtle") >= 4.5, `subtle ${vars["--term-fg-subtle"]}`);
  assert.ok(on("--term-accent-soft") >= 4.5, `accent soft ${vars["--term-accent-soft"]}`);
  assert.ok(on("--term-accent") >= 3, `accent ${vars["--term-accent"]}`);
  assert.ok(on("--term-success") >= 3, `success ${vars["--term-success"]}`);
  assert.ok(on("--term-danger") >= 3, `danger ${vars["--term-danger"]}`);
  assert.ok(on("--term-warning") >= 3, `warning ${vars["--term-warning"]}`);
  // And they were moved: the stated colours themselves do not reach it.
  assert.ok(contrastRatio("#3a3a6a", "#3a3a3a") < 3);
  assert.notEqual(vars["--term-accent"], "#3a3a6a");
  assert.equal(vars["--term-block-active-edge"], vars["--term-accent"]);
  assert.equal(vars["--term-block-fail-edge"], vars["--term-danger"]);

  // With text that is itself only just readable (4.19:1), accent and text in
  // equal parts make #9595a3, at 3.85:1: accent-coloured text is lifted too.
  const soft = resolveTheme({ ...murky, id: "murky-grey-text", foreground: "#9d9d9d" }).vars;
  assert.equal(soft["--term-accent"], "#8c8ca8");
  assert.ok(contrastRatio(mix("#8c8ca8", "#9d9d9d", 0.5), "#3a3a3a") < 4.5);
  assert.equal(soft["--term-accent-soft"], "#aaaab6");
  assert.equal(contrastRatio("#aaaab6", "#3a3a3a").toFixed(2), "4.95");
});

test("the accent is ANSI blue unless the theme states one", () => {
  assert.equal(PLAIN.accent, undefined);
  const ansi = PLAIN.ansi.map((colour, index) => (index === 4 ? "#40a0ff" : colour));
  assert.equal(resolveTheme({ ...PLAIN, id: "blue-accent", ansi }).vars["--term-accent"], "#40a0ff");
  assert.equal(
    resolveTheme({ ...PLAIN, id: "own-accent", ansi, accent: "#c678dd" }).vars["--term-accent"],
    "#c678dd",
  );
});

test("text on an accent fill is whichever of background and text reads better on it", () => {
  // #3d8ef0 has 5.85:1 against the dark background and 2.84:1 against the text.
  assert.equal(resolveTheme(PLAIN).vars["--term-accent-fg"], "#0d0d0d");
  // A deeper blue is the other way round, in a theme that states it.
  assert.equal(contrastRatio("#3b66c4", "#0d0d0d").toFixed(2), "3.59");
  assert.equal(contrastRatio("#3b66c4", "#ededee").toFixed(2), "4.62");
  assert.equal(resolveTheme(withUi({ "--term-accent": "#3b66c4" })).vars["--term-accent-fg"], "#ededee");
  // Not stated, it is lifted until it shows on the lightest surface too.
  const lifted = resolveTheme({ ...PLAIN, id: "deep-accent", accent: "#3b66c4" }).vars;
  assert.equal(lifted["--term-accent"], "#4f76ca");
  assert.ok(contrastRatio("#4f76ca", lifted["--term-surface-hover"] as Hex) >= 3);
});

test("a value the theme states wins, and what is built on it follows", () => {
  const { vars, xterm, search } = resolveTheme(
    withUi({
      "--term-surface": "#101010",
      "--term-accent": "#ff8800",
      "--term-danger": "#ff0055",
      "--term-selection-inactive": "#202020",
      "--term-scrollbar-thumb": "#303030",
      "--term-scrollbar-thumb-hover": "#404040",
      "--term-scrollbar-thumb-active": "#505050",
      "--term-search-match": "#111100",
      "--term-search-match-border": "#222200",
      "--term-search-active": "#333300",
      "--term-search-active-border": "#444400",
    }),
  );
  assert.equal(vars["--term-surface"], "#101010");
  assert.equal(vars["--term-accent"], "#ff8800");
  assert.equal(vars["--term-block-active-edge"], "#ff8800");
  assert.equal(vars["--term-block-active-bg"], mix("#ff8800", "#0d0d0d", 0.07));
  assert.equal(vars["--term-block-active-outline"], mix("#ff8800", "#0d0d0d", 0.5));
  assert.equal(vars["--term-focus-ring"], "#ff8800");
  assert.equal(vars["--term-accent-soft"], mix("#ff8800", "#ededee", 0.5));
  assert.equal(vars["--term-danger"], "#ff0055");
  assert.equal(vars["--term-block-fail-edge"], "#ff0055");
  assert.equal(xterm.selectionInactiveBackground, "#202020");
  assert.equal(xterm.scrollbarSliderBackground, "#303030");
  assert.equal(xterm.scrollbarSliderHoverBackground, "#404040");
  assert.equal(xterm.scrollbarSliderActiveBackground, "#505050");
  assert.deepEqual(search, {
    match: "#111100",
    matchBorder: "#222200",
    active: "#333300",
    activeBorder: "#444400",
  });
  assert.equal(vars["--term-search-active"], "#333300");
  // Nothing else moved.
  assert.equal(vars["--term-fg-muted"], resolveTheme(PLAIN).vars["--term-fg-muted"]);
});

test("find colours are amber from the theme's yellow, with text readable on them", () => {
  const { search, vars } = resolveTheme(TETHRA_DARK);
  assert.deepEqual(search, {
    match: "#433413",
    matchBorder: "#83611a",
    active: "#705318",
    activeBorder: "#d29922",
  });
  assert.equal(contrastRatio("#ededee", search.active).toFixed(2), "6.11");
  assert.equal(contrastRatio("#ededee", search.match).toFixed(2), "10.32");
  assert.equal(vars["--term-search-match"], search.match);
  assert.equal(vars["--term-search-match-border"], search.matchBorder);
  assert.equal(vars["--term-search-active"], search.active);
  assert.equal(vars["--term-search-active-border"], search.activeBorder);
});

test("the active match is thinned until text is readable on it, and no further", () => {
  // Grey text on a dark background: on half yellow it has under 4.5:1.
  const def: TerminalThemeDef = { ...PLAIN, id: "grey-text", foreground: "#a0a0a0" };
  const { search } = resolveTheme(def);
  const yellow = def.ansi[3];
  const shares = Array.from({ length: 20 }, (_, i) => 0.5 - 0.02 * i).filter((s) => s > 0.119);
  const used = shares.find((share) => mix(yellow, def.background, share) === search.active);
  assert.ok(used !== undefined && used < 0.5, `active ${search.active} is not a thinned yellow`);
  assert.ok(contrastRatio(def.foreground, search.active) >= 4.5);
  assert.ok(
    contrastRatio(def.foreground, mix(yellow, def.background, used + 0.02)) < 4.5,
    "one step less thin would already be unreadable",
  );
  assert.equal(search.match, mix(yellow, def.background, used * 0.55));
  assert.equal(search.activeBorder, yellow);
});

test("where a theme's own text has under 5.3:1, text on the active match is held to 85% of that", () => {
  // Grey text at 5.00:1 on a light background: asking for 4.5:1 on a tinted
  // fill would leave no tint at all, so the fill is thinned to 4.25:1.
  const def: TerminalThemeDef = {
    ...PLAIN,
    id: "light-grey-text",
    appearance: "light",
    background: "#fbfbfc",
    foreground: "#6d6d6d",
    ansi: PLAIN.ansi.map((colour, index) => (index === 3 ? "#b58900" : colour)),
  };
  assert.equal(contrastRatio("#6d6d6d", "#fbfbfc").toFixed(2), "5.00");
  const { search } = resolveTheme(def);
  // 16% of (181, 137, 0) over (251, 251, 252): the first share, coming down
  // from a half in steps of 2%, at which text reaches 4.25:1.
  assert.equal(search.active, "#f0e9d4");
  assert.equal(contrastRatio("#6d6d6d", search.active).toFixed(2), "4.27");
  assert.equal(contrastRatio("#6d6d6d", mix("#b58900", "#fbfbfc", 0.18)).toFixed(2), "4.15");
  assert.equal(search.match, "#f5f1e6");
  // 60% of the yellow has 1.9:1 on paper, too little for a border.
  assert.equal(mix("#b58900", "#fbfbfc", 0.6), "#d1b765");
  assert.equal(search.matchBorder, "#988448");
  assert.ok(contrastRatio("#988448", "#fbfbfc") >= 3);
});

test("on a theme whose text is low in contrast the thinning stops, leaving the borders to mark matches", () => {
  // Text at 4.72:1 on its background, so the target is 85% of that: 4.01.
  // No share of this yellow reaches it before the floor of 12%.
  const def: TerminalThemeDef = {
    ...PLAIN,
    id: "low-contrast",
    background: "#20303a",
    foreground: "#8a9ba3",
    ansi: PLAIN.ansi.map((colour, index) => (index === 3 ? "#c8b060" : colour)),
  };
  const { search } = resolveTheme(def);
  // 12% of (200, 176, 96) over (32, 48, 58).
  assert.equal(search.active, "#343f3f");
  assert.equal(contrastRatio("#8a9ba3", search.active).toFixed(2), "3.78");
  assert.equal(search.activeBorder, "#c8b060");
  assert.equal(search.matchBorder, mix("#c8b060", "#20303a", 0.6));
});

test("a theme is resolved once: the same objects come back, and they cannot be changed", () => {
  const first = resolveTheme(TETHRA_DARK);
  assert.equal(resolveTheme(TETHRA_DARK), first);
  assert.equal(resolveTheme(TETHRA_DARK).xterm, first.xterm);
  // Another object with the same colours is another theme.
  const copy = resolveTheme({ ...TETHRA_DARK });
  assert.notEqual(copy, first);
  assert.deepEqual(copy.xterm, first.xterm);

  assert.throws(() => {
    (first.xterm as { background?: string }).background = "#ffffff";
  }, TypeError);
  assert.throws(() => {
    (first.vars as Record<string, string>)["--term-bg"] = "#ffffff";
  }, TypeError);
  assert.throws(() => {
    (first.search as { active: string }).active = "#ffffff";
  }, TypeError);
  assert.throws(() => {
    (first as { css: string }).css = "";
  }, TypeError);
  assert.equal(first.xterm.background, "#0d0d0d");
});

test("a theme that breaks a rule is refused, and says which", () => {
  assert.throws(
    () => resolveTheme({ ...TETHRA_DARK, id: "bad", background: "#0D0D0D" as Hex }),
    /terminal theme "bad": background is "#0D0D0D", not "#rrggbb" in lower case/,
  );
  assert.throws(
    () => resolveTheme({ ...TETHRA_DARK, id: "short", ansi: TETHRA_DARK.ansi.slice(0, 8) }),
    /terminal theme "short": ansi has 8 colours, not 16/,
  );
  // A value that is not a colour never reaches a stylesheet.
  assert.throws(
    () => resolveTheme({ ...TETHRA_DARK, id: "inject", selection: "#000;} body{display:none" as Hex }),
    /terminal theme "inject": selection is /,
  );
});
