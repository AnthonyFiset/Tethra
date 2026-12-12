// The modules in terminal/pure/ are logic only. They import nothing but each
// other and never reach for the page, so every one of them loads in any
// JavaScript runtime and is tested here without a browser. This file fails
// when one of them stops being that.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Tests run from the repository root.
const DIR = "apps/ui/src/terminal/pure";
const files = readdirSync(DIR)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/** Globals that exist in a page and not everywhere else. */
const PAGE_GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "requestAnimationFrame",
  "getComputedStyle",
];

/** The source without its comments. String and regex contents are left alone. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

/** Every module specifier a source file imports or re-exports. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\b(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.push(match[1]);
  }
  return found;
}

test("there are pure modules to check", () => {
  assert.ok(files.includes("displaySafe.ts"));
  assert.ok(files.includes("ptyText.ts"));
});

test("the checks below can see an import and a page global when one is there", () => {
  const sample = [
    'import { Terminal } from "@xterm/xterm";',
    'import type { A } from "../registry";',
    'export { b } from "./b";',
    "// window in a comment does not count",
    "const width = window.innerWidth;",
  ].join("\n");
  assert.deepEqual(specifiers(sample), ["@xterm/xterm", "../registry", "./b"]);
  const code = withoutComments(sample);
  assert.equal(/\bwindow\b/.test(code), true);
  assert.equal(code.includes("does not count"), false);
});

for (const name of files) {
  const source = withoutComments(readFileSync(path.join(DIR, name), "utf8"));

  test(`pure/${name} imports only other pure modules`, () => {
    for (const specifier of specifiers(source)) {
      assert.match(
        specifier,
        /^\.\/[A-Za-z0-9_-]+$/,
        `${name} imports ${JSON.stringify(specifier)}`,
      );
    }
  });

  test(`pure/${name} uses no page global`, () => {
    for (const global of PAGE_GLOBALS) {
      assert.equal(
        new RegExp(`\\b${global}\\b`).test(source),
        false,
        `${name} mentions ${global}`,
      );
    }
  });
}
