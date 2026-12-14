import assert from "node:assert/strict";
import { test } from "node:test";

import { contrastRatio } from "../../terminal/theme/color";
import { textOnAccent } from "../accent";

test("text on the accent of the system can be read, whatever the accent is", () => {
  // Windows offers these among its accents, and any color besides them.
  const accents = ["#0078d7", "#ffb900", "#00204e", "#10893e", "#e3008c", "#f7f7f7", "#000000"];
  for (const accent of accents) {
    const text = textOnAccent(accent) as `#${string}`;
    const ratio = contrastRatio(text, accent as `#${string}`);
    assert.ok(ratio >= 4.3, `${text} on ${accent}: ${ratio.toFixed(2)}`);
  }
  assert.equal(textOnAccent("#00204E"), "#ffffff");
  assert.equal(textOnAccent("#FFB900"), "#0d0d0d");
});
