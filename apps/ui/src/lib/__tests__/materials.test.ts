// Window materials (../materials.ts) set the chrome's surface colours on the
// root element, where they win over the stylesheet. The stylesheet names the
// same colours as tokens, so the two have to agree; and a material must leave
// the terminal's own colours to the terminal theme.
import assert from "node:assert/strict";
import { test } from "node:test";

import { themeTokens } from "../../__tests__/stylesheet";
import { applyMaterialCss, materialTokens } from "../materials";

const SURFACE_STEPS = [
  "--color-active",
  "--color-base",
  "--color-elevated",
  "--color-hover",
  "--color-surface",
];

test("an opaque window is given the surface colours the stylesheet names", () => {
  const tokens = themeTokens();
  const written = materialTokens("opaque", 92);
  for (const step of SURFACE_STEPS) {
    assert.equal(written[step], tokens[step], step);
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
  for (const kind of ["opaque", "vibrant", "custom", "acrylic"] as const) {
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
    // Behind the chrome is the window's material, or the base colour.
    const behind = kind === "opaque" ? themeTokens()["--color-base"] : "transparent";
    assert.equal(doc.body.style.backgroundColor, behind, kind);
  }
});
