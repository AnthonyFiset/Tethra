// What reads like a file path in the output of the programs people run, with
// lines as those programs print them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { guessPaths, GUESSES_MAX, withoutOverlaps } from "../pathText";

/** What becomes a link in `text` when only `files` are there: the text of each, and where it leads. */
function links(text: string, files: readonly string[]): string[] {
  const found = guessPaths(text).filter(({ path }) => files.includes(path));
  return withoutOverlaps(found).map(({ start, end, path, line, column }) => {
    const place = [line, column].filter((each) => each !== undefined).join(":");
    return `${text.slice(start, end)} -> ${path}${place && ` at ${place}`}`;
  });
}

test("the output of compilers, linters and test runners", () => {
  const app = ["src/app.ts", "src/main.rs", "tests/test_x.py", "/w/x.py", "/w/a b.py", "lib/x.js"];
  const cases: Array<[line: string, ...links: string[]]> = [
    ["src/app.ts:12:5 - error TS2304: Cannot find name 'x'.", "src/app.ts:12:5 -> src/app.ts at 12:5"],
    ["src/app.ts(12,5): error TS2304: Cannot find name 'x'.", "src/app.ts(12,5) -> src/app.ts at 12:5"],
    ["  --> src/main.rs:4:13", "src/main.rs:4:13 -> src/main.rs at 4:13"],
    ["  ::: src/main.rs:4", "src/main.rs:4 -> src/main.rs at 4"],
    ['  File "/w/x.py", line 12, in <module>', '/w/x.py", line 12 -> /w/x.py at 12'],
    ['  File "/w/a b.py", line 3', '/w/a b.py", line 3 -> /w/a b.py at 3'],
    ["tests/test_x.py:7: AssertionError", "tests/test_x.py:7 -> tests/test_x.py at 7"],
    ["FAILED tests/test_x.py::test_one - assert 1 == 2", "tests/test_x.py -> tests/test_x.py"],
    ["tests/test_x.py .F..                    [100%]", "tests/test_x.py -> tests/test_x.py"],
    ["/w/x.py", "/w/x.py -> /w/x.py"],
    ["    at Object.<anonymous> (/w/x.py:10:5)", "/w/x.py:10:5 -> /w/x.py at 10:5"],
    ["    at file:///w/x.py:10:5", "/w/x.py:10:5 -> /w/x.py at 10:5"],
    ["lib/x.js:3: warning: unused, see lib/x.js.", "lib/x.js:3 -> lib/x.js at 3", "lib/x.js -> lib/x.js"],
    ["thread 'main' panicked at src/main.rs:4:13:", "src/main.rs:4:13 -> src/main.rs at 4:13"],
    ["✖ src/app.ts", "src/app.ts -> src/app.ts"],
  ];
  for (const [line, ...expected] of cases) assert.deepEqual(links(line, app), expected, line);
});

test("the output of git, grep and lists of files", () => {
  const files = ["src/app.ts", "a b.txt", "README.md", "src", "My notes.txt", "x-1.ts", "-odd.txt", "ü.txt", "Makefile"];
  const cases: Array<[line: string, ...links: string[]]> = [
    ["\tmodified:   src/app.ts", "src/app.ts -> src/app.ts"],
    ["\tmodified:   My notes.txt", "My notes.txt -> My notes.txt"],
    ["\trenamed:    README.md -> src/app.ts", "README.md -> README.md", "src/app.ts -> src/app.ts"],
    [' M "a b.txt"', "a b.txt -> a b.txt"],
    ["?? src/app.ts", "src/app.ts -> src/app.ts"],
    ["--- a/src/app.ts", "a/src/app.ts -> src/app.ts"],
    ["diff --git a/src/app.ts b/src/app.ts", "a/src/app.ts -> src/app.ts", "b/src/app.ts -> src/app.ts"],
    [" src/app.ts | 12 +++---", "src/app.ts -> src/app.ts"],
    ["src/app.ts:12:const a = b;", "src/app.ts:12 -> src/app.ts at 12"],
    ["src/app.ts:const a = b;", "src/app.ts -> src/app.ts"],
    ["src/app.ts-13-  return a;", "src/app.ts-13 -> src/app.ts at 13"],
    ["README.md    My notes.txt  src", "README.md -> README.md", "My notes.txt -> My notes.txt", "src -> src"],
    ["My\\ notes.txt", "My\\ notes.txt -> My notes.txt"],
    ["'My notes.txt'", "My notes.txt -> My notes.txt"],
    ["-rw-r--r--  1 me  staff  12 Dec 12 10:00 README.md", "README.md -> README.md"],
    ["├── src/app.ts", "src/app.ts -> src/app.ts"],
    [" README.md   src", "README.md -> README.md", "src -> src"],
    ["x-1.ts", "x-1.ts -> x-1.ts"],
    ["./ü.txt", ],
    ["ü.txt, README.md; (src)", "ü.txt -> ü.txt", "README.md -> README.md", "src -> src"],
    ["--config=src/app.ts", "src/app.ts -> src/app.ts"],
    ["make: Makefile:3: *** stop.", "Makefile:3 -> Makefile at 3"],
    ["rm: -odd.txt: No such file", "-odd.txt -> -odd.txt"],
  ];
  for (const [line, ...expected] of cases) assert.deepEqual(links(line, files), expected, line);
});

test("paths of the home, of the folder above and of the whole disk are looked up as they are", () => {
  for (const path of ["~/notes.md", "../x", "/usr/local/x", "./a/b.txt", ".env", "a.b.c/d"]) {
    assert.deepEqual(links(`see ${path}.`, [path]), [`${path} -> ${path}`]);
  }
});

test("what is no name is never asked about, and neither is a part of a web address", () => {
  for (const line of ["", "   ", "--- +++ ... .. . / // -", "12 3.5 10:00 100% 1,234 -5", "-rf --force -v", "╭────╮ │ │"]) {
    assert.deepEqual(guessPaths(line), [], JSON.stringify(line));
  }
  assert.deepEqual(guessPaths("https://example.com/src/app.ts:12").map(({ path }) => path), []);
  for (const { path } of guessPaths("a\u0000b \u001b[0mc\u0007 d")) {
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(path, /[\u0000-\u001f]/);
  }
});

test("only what stands on the asked part of a line is guessed at, and a long line costs little", () => {
  const line = "src/a.ts src/b.ts src/c.ts";
  assert.deepEqual(guessPaths(line, 9, 10).map(({ path }) => path), [line, "src/b.ts"]);
  const fills = ["a/b:1:2 ", "(", "a", "/", ":1", "\\", "\\ ", '"', "a b ", "'a ", "a=", "-1-", "file:///a ", "[(", "ü"];
  for (const fill of fills) {
    const text = fill.repeat(Math.ceil(400_000 / fill.length));
    const started = performance.now();
    const found = guessPaths(text, 200_000, 200_200);
    const took = performance.now() - started;
    assert.ok(took < 60, `${fill}: ${took.toFixed(0)} ms`);
    assert.ok(found.length <= GUESSES_MAX);
  }
});
