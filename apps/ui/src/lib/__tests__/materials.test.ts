// Window materials (../materials.ts) set the chrome's surface colours on the
// root element, where they win over the stylesheet. The stylesheet names the
// same colours as tokens, so the two have to agree; and a material must leave
// the terminal's own colours to the terminal theme.
import assert from "node:assert/strict";
import { test } from "node:test";

import { lightTokens, themeTokens } from "../../__tests__/stylesheet";
import { contrastRatio, toHex } from "../../terminal/theme/color";
import type { Hex } from "../../terminal/theme/types";
import { applyMaterialCss, materialTokens, SOLID } from "../materials";

const SURFACE_STEPS = [
  "--color-active",
  "--color-base",
  "--color-elevated",
  "--color-hover",
  "--color-surface",
];

test("the surface colours are the ones the stylesheet names, dark and light", () => {
  for (const [side, tokens] of [["dark", themeTokens()], ["light", lightTokens()]] as const) {
    assert.deepEqual(
      Object.fromEntries(Object.entries(SOLID[side]).map(([step, colour]) => [`--color-${step}`, colour])),
      Object.fromEntries(SURFACE_STEPS.map((step) => [step, tokens[step]])),
      side,
    );
  }
});

test("an opaque window is left to the stylesheet, which knows light from dark", () => {
  assert.deepEqual(materialTokens("opaque", 92, "dark"), {});
  assert.deepEqual(materialTokens("opaque", 92, "light"), {});
});

test("text on a see-through light window can be read whatever is behind it", () => {
  // The material the system puts there is light itself. Black is worse than
  // anything it lets through.
  const tokens = lightTokens();
  const over = (rgba: string): Hex => {
    const [r, g, b, a] = rgba.match(/[\d.]+/g)!.map(Number);
    return toHex([r * a, g * a, b * a].map(Math.round) as [number, number, number]);
  };
  for (const opacity of [85, 92, 100]) {
    for (const [step, value] of Object.entries(materialTokens("vibrant", opacity, "light"))) {
      const back = over(value);
      const ratio = (ink: string) => contrastRatio(tokens[`--color-${ink}`] as Hex, back);
      const where = `${step} at ${opacity}, ${back}`;
      assert.ok(ratio("fg") >= 7, `${where}: text ${ratio("fg").toFixed(2)}`);
      if (step === "--color-active") continue;
      assert.ok(ratio("fg-muted") >= 4.5, `${where}: muted ${ratio("fg-muted").toFixed(2)}`);
      for (const ink of ["fg-subtle", "accent", "danger"]) {
        assert.ok(ratio(ink) >= 3, `${where}: ${ink} ${ratio(ink).toFixed(2)}`);
      }
    }
  }
});

test("a see-through window gets the same surface colours with an alpha", () => {
  const tokens = themeTokens();
  // Higher steps are a little more solid than the ones below them, and none
  // is more than solid.
  const alphasAt: Record<number, Record<string, number>> = {
    60: {
      "--color-base": 0.528,
      "--color-surface": 0.6,
      "--color-elevated": 0.64,
      "--color-hover": 0.66,
      "--color-active": 0.68,
    },
    92: {
      "--color-base": 0.8096,
      "--color-surface": 0.92,
      "--color-elevated": 0.96,
      "--color-hover": 0.98,
      "--color-active": 1,
    },
    100: {
      "--color-base": 0.88,
      "--color-surface": 1,
      "--color-elevated": 1,
      "--color-hover": 1,
      "--color-active": 1,
    },
  };
  for (const kind of ["vibrant", "custom", "acrylic"] as const) {
    for (const [opacity, alphas] of Object.entries(alphasAt)) {
      const written = materialTokens(kind, Number(opacity));
      for (const step of SURFACE_STEPS) {
        const where = `${kind} at ${opacity}: ${step} is ${written[step]}`;
        const parts = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(written[step]);
        assert.ok(parts, where);
        const hex = `#${[parts[1], parts[2], parts[3]]
          .map((channel) => Number(channel).toString(16).padStart(2, "0"))
          .join("")}`;
        assert.equal(hex, tokens[step], where);
        assert.ok(Math.abs(Number(parts[4]) - alphas[step]) < 1e-9, where);
      }
    }
  }
});

test("a material sets the chrome's surface steps and nothing else", () => {
  // In particular not the terminal's background: a value set on the root
  // element beats every stylesheet, the theme's included.
  for (const kind of ["vibrant", "custom", "acrylic"] as const) {
    assert.deepEqual(Object.keys(materialTokens(kind, 92)).sort(), SURFACE_STEPS, kind);
  }
});

/** The parts of a document that a material writes to. */
function fakeDocument() {
  const properties: Record<string, string> = {};
  return {
    properties,
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        setProperty(name: string, value: string) {
          properties[name] = value;
        },
        removeProperty(name: string) {
          delete properties[name];
        },
      },
    },
    body: { style: { backgroundColor: "" } },
  };
}

test("applying a material writes those steps to the root element and no other property", (t) => {
  const doc = fakeDocument();
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  t.after(() => Reflect.deleteProperty(globalThis, "document"));

  // On one page, one after the other: each replaces what the last one wrote.
  for (const kind of ["vibrant", "custom", "acrylic", "opaque"] as const) {
    applyMaterialCss(kind, 92);
    assert.deepEqual(doc.properties, materialTokens(kind, 92), kind);
    assert.equal(doc.documentElement.dataset.material, kind);
    // Behind the chrome is the window's material, or what the stylesheet says.
    const behind = kind === "opaque" ? "" : "transparent";
    assert.equal(doc.body.style.backgroundColor, behind, kind);
  }
});
