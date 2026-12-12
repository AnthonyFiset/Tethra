// How the stylesheet loads the glyph font.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { STYLESHEET, readStylesheet } from "../../../__tests__/stylesheet";

const FAMILY = '"Tethra Blocks"';
const css = readStylesheet().replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of every @font-face rule of the glyph font. */
function faces(): Array<Record<string, string>> {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)]
    .map((match) =>
      Object.fromEntries(
        [...match[1].matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map((part) => [part[1], part[2].trim()]),
      ),
    )
    .filter((face) => face["font-family"] === FAMILY);
}

test("bold and italic text get the same lines as plain text", () => {
  // Where the family has no face for a weight or a slant, WebKit makes one: it
  // thickens the glyphs or leans them over, and lines no longer join.
  assert.deepEqual(
    faces().map((face) => [face["font-style"], face["font-weight"]]),
    [
      ["normal", "1 1000"],
      ["italic", "1 1000"],
    ],
  );
});

test("every face is the generated file", () => {
  // The same one: WebKit then loads the italic face with the other, before
  // xterm measures the first italic text and keeps its width.
  for (const face of faces()) {
    const url = /^url\("([^"]+)"\) format\("truetype"\)$/.exec(face.src)?.[1];
    assert.ok(url, `unexpected src: ${face.src}`);
    const file = path.join(path.dirname(STYLESHEET), url);
    assert.equal(path.normalize(file), path.normalize("apps/ui/src/assets/fonts/TethraBlocks.ttf"));
    assert.equal(existsSync(file), true);
  }
});

test("no face is limited to a range of characters", () => {
  // The first font of a stack whose range includes the space gives a row its
  // height. With a range of its own this font would no longer be that one, and
  // the height would change with the user's font.
  for (const face of faces()) assert.equal(face["unicode-range"], undefined);
});
