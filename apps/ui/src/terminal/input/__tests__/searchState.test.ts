// terminal/input/searchState.ts: the shells' own search in their history, read
// from a real terminal that holds what zsh 5.9 and bash 3.2 draw for it.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";
import { LinePlace } from "../linePlace";
import { foundIn, looksLikeSearch, parseBashSearch, parseZshSearch, readSearch } from "../searchState";

const PROMPT = "dev:~% ";

/** What is read once `output` is on the screen behind a prompt. */
async function read(t: TestContext, output: string, cols = 40) {
  const terminal = new Terminal({ cols, rows: 8, allowProposedApi: true });
  t.after(() => terminal.dispose());
  const write = (text: string) => new Promise<void>((done) => terminal.write(text, done));
  const place = new LinePlace(terminal);
  await write("done\r\n");
  place.prompted();
  await write(PROMPT);
  place.see("");
  await write(output);
  const { active } = terminal.buffer;
  const row = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? "";
  return readSearch(terminal, place.see(row.replace(PROMPT, "")));
}

/** The line, and what zsh writes below it, with the cursor back in the line. */
const zsh = (line: string, back: number, below: string): string =>
  `${line}\x1b7\r\n\x1b[K${below}\x1b8${back > 0 ? `\x1b[${back}D` : ""}`;
/** What bash puts in the place of its prompt. */
const bash = (line: string, back: number): string =>
  `\r${line}\x1b[K${back > 0 ? `\x1b[${back}D` : ""}`;

const found = { failing: false, forward: false };

test("what zsh looks for is read from the row below its line", async (t) => {
  assert.deepEqual(await read(t, zsh("echo one", 8, "bck-i-search: ec_")), {
    query: "ec",
    match: "echo one",
    caret: 0,
    ...found,
  });
  assert.deepEqual(await read(t, zsh("", 0, "bck-i-search: _")), {
    query: "",
    match: "",
    caret: 0,
    ...found,
  });
  assert.deepEqual(await read(t, zsh("echo one", 8, "failing bck-i-search: eczz_")), {
    query: "eczz",
    match: "echo one",
    caret: 0,
    failing: true,
    forward: false,
  });
});

test("what zsh looks for may be longer than its row", async (t) => {
  const query = "a".repeat(50);
  const search = await read(t, zsh("echo one", 8, `failing bck-i-search: ${query}_`));
  assert.equal(search?.query, query);
});

test("what bash looks for is read from the place of its prompt", async (t) => {
  assert.deepEqual(await read(t, bash("(reverse-i-search)`ec': echo one", 8)), {
    query: "ec",
    match: "echo one",
    caret: 0,
    ...found,
  });
  assert.deepEqual(await read(t, bash("(failed reverse-i-search)`zz': echo one", 8)), {
    query: "zz",
    match: "echo one",
    caret: 0,
    failing: true,
    forward: false,
  });
  // Over more than one row.
  const long = `echo ${"b".repeat(60)}`;
  const search = await read(t, bash(`(reverse-i-search)\`bb': ${long}`, 0));
  assert.deepEqual([search?.match, search?.caret], [long, long.length]);
});

test("what is no search is not read as one", async (t) => {
  assert.equal(await read(t, "echo one"), null);
  // A list that a picker, or a completion, shows below the line.
  assert.equal(await read(t, zsh("ec", 0, "> echo one\r\n  echo two")), null);
  assert.equal(await read(t, zsh("ec", 0, "bck-i-search: ec_\r\necho one")), null);
  assert.equal(await read(t, zsh("ec", 0, "my bck-i-search: ec_")), null);
  // Typed, or printed, and not in the place of a prompt.
  assert.equal(await read(t, "echo '(reverse-i-search)`ec': echo one'"), null);
});

test("a quote in what bash looks for is told from the one that ends it", () => {
  const one = "(reverse-i-search)`';': echo 'a';'b': c";
  assert.deepEqual(parseBashSearch("(reverse-i-search)`b': echo 'a': b", 23 + 9), {
    query: "b",
    match: "echo 'a': b",
    caret: 9,
    ...found,
  });
  assert.equal(parseBashSearch(one, one.length)?.query, "';");
  // Both ways are possible, so neither is taken.
  const two = "(reverse-i-search)`a': a': a': a";
  assert.equal(parseBashSearch(two, two.length), null);
  assert.equal(parseBashSearch("(reverse-i-search)`ec", 21), null, "it is being drawn");
  assert.equal(parseBashSearch("(reverse-i-search)`ec': echo one", 10), null, "cursor before it");
  assert.equal(parseBashSearch("(reverse-i-search)`ec': git log", 31), null, "half of it is old");
});

test("a search towards newer commands says so", () => {
  assert.equal(parseZshSearch("fwd-i-search: ec_")?.forward, true);
  assert.equal(parseBashSearch("(i-search)`ec': echo", 20)?.forward, true);
  assert.equal(parseZshSearch("bck-i-search: ec"), null);
});

test("the part that was found is at the cursor, on either side of it", () => {
  const at = (query: string, caret: number, failing = false) =>
    foundIn({ query, match: "echo Echo", caret, failing, forward: false });
  assert.deepEqual(at("echo", 5), [5, 9]);
  assert.deepEqual(at("echo", 4), [0, 4]);
  assert.equal(at("", 5), null);
  assert.equal(at("echo", 2), null);
  assert.equal(at("echo", 5, true), null);
});

test("the raw text of a search is known wherever it stands", () => {
  for (const raw of ["(reverse-i-search)`ec': ", "x (failed reverse-i-search)`", "bck-i-search: e_"]) {
    assert.equal(looksLikeSearch(raw), true, raw);
  }
  assert.equal(looksLikeSearch("grep i-search file"), false);
});
