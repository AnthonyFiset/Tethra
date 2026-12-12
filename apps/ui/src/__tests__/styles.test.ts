// What Tailwind reads to decide which classes the app ships. Left alone it
// reads every file under apps/ui that git does not ignore, tests included, so
// a class name written in a test becomes a rule in the app's stylesheet. The
// stylesheet says which paths to leave out.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

/**
 * A class no part of the app uses, written here so that a build can be
 * checked for it: its colour must not appear in apps/ui/dist/assets/*.css.
 */
const CLASS_ONLY_A_TEST_NAMES = "bg-[#c0ffee]";

// The runner starts every test in the repository root.
const STYLESHEET = "apps/ui/src/styles.css";
const css = readFileSync(STYLESHEET, "utf8");

/** The paths the stylesheet keeps out of the scan, as written: relative to it. */
const excluded = [...css.matchAll(/^@source not "([^"]+)";$/gm)].map((match) => match[1]);

test("Tailwind does not read the tests beside the code", () => {
  assert.ok(
    excluded.includes("./**/__tests__"),
    `a class in a __tests__ folder, like ${CLASS_ONLY_A_TEST_NAMES} in this file, would ship`,
  );
});

test("Tailwind does not read the test tree", () => {
  assert.ok(excluded.includes("../tests"), "a class in apps/ui/tests would ship");
  // The path means what it says: from the stylesheet, it is the test tree.
  const tree = path.join(path.dirname(STYLESHEET), "../tests");
  assert.equal(path.normalize(tree), path.normalize("apps/ui/tests"));
  assert.equal(existsSync(path.join(tree, "unit")), true);
});

test("every excluded path exists, so that a renamed folder is noticed", () => {
  for (const pattern of excluded) {
    if (pattern.includes("*")) continue;
    assert.equal(
      existsSync(path.join(path.dirname(STYLESHEET), pattern)),
      true,
      `${pattern} leads nowhere from ${STYLESHEET}`,
    );
  }
});

test("what scrolls takes exactly the scrollbar out of its right padding", () => {
  const bar = /^ {2}::-webkit-scrollbar \{\s*width: (\d+)px;/m.exec(css)?.[1];
  const taken = /@utility scroll-y-\* \{[^}]*padding-right: calc\([^;]* - (\d+)px\);/.exec(css)?.[1];
  assert.ok(bar, "the scrollbar has a width of its own");
  assert.equal(taken, bar, "or a page would be out of line with its heading");
  assert.match(css, /@utility scroll-y-\* \{\s*overflow-y: scroll;/, "its room is always taken");
});
