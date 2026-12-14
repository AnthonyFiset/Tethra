// terminal/input/completion.ts: the shell's answer, and the list that is made of it.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  indexOf,
  isPlain,
  lookFurther,
  moreText,
  narrowed,
  parseAnswer,
  rowsOf,
  tookOnly,
  tooLong,
  type Answer,
} from "../completion";
import type { LineAt } from "../lineModel";

const line = (text: string, caret = text.length): LineAt => ({ text, caret });

function read(body: string): Answer {
  const answer = parseAnswer(body);
  assert.ok(answer, body);
  return answer;
}

const left = (answer: Answer, at: LineAt): string[] | undefined =>
  narrowed(answer, at)?.map(({ candidate }) => candidate.shown);

const GIT = read(
  "C;4;4;7;7;git che" +
    ";check-attr;;display attributes;plumbing-commands" +
    ";checkout;;checkout a branch;main-commands" +
    ";cherry;;find commits;plumbing-commands" +
    ";cherry-pick;;apply changes;plumbing-commands",
);

test("an answer is read with its candidates, and with what the shell has escaped", () => {
  const answer = read(
    String.raw`C;2;4;4;4;cat ;a\x3bb;a\\\x3bb;x\x0ay;files;two dirs/;two\\ dirs/;;directories`,
  );
  assert.deepEqual(answer, {
    total: 2,
    at: { text: "cat ", caret: 4 },
    start: 4,
    candidates: [
      { shown: "a;b", written: "a\\;b", about: "x\ny", tag: "files" },
      { shown: "two dirs/", written: "two\\ dirs/", about: "", tag: "directories" },
    ],
  });
  // A name that needs no quotes is told once.
  assert.equal(GIT.candidates[1].written, "checkout");
  // The shell counts characters, whatever a string makes of them.
  const wide = read("C;0;5;7;6;echo 🙂b");
  assert.deepEqual([wide.start, wide.at], [5, { text: "echo 🙂b", caret: 7 }]);
});

test("what is not an answer is none", () => {
  for (const body of [
    "I;v=1;s=zsh;c=1",
    "C",
    "C;0;0;0;0",
    "C;1;0;0;0;;name",
    "C;x;0;0;0;",
    "C;-1;0;0;0;",
    "C;0;0;0;3;ls",
    "C;0;2;2;1;ls",
    "C;1;0;0;0;;a;;;;b;;;",
  ]) {
    assert.equal(parseAnswer(body), null, body);
  }
});

test("typing narrows the list and deleting widens it", () => {
  const all = ["check-attr", "checkout", "cherry", "cherry-pick"];
  assert.deepEqual(left(GIT, line("git che")), all);
  assert.deepEqual(left(GIT, line("git chec")), ["check-attr", "checkout"]);
  assert.deepEqual(left(GIT, line("git cherry")), ["cherry", "cherry-pick"]);
  assert.deepEqual(left(GIT, line("git chex")), []);
  assert.deepEqual(left(GIT, line("git cherry ")), [], "the word is at its end");
  // Only from the front of a name.
  const any = read("C;2;3;3;3;ls ;ab;;;;ba;;;");
  assert.deepEqual(left(any, line("ls b")), ["ba"]);
  // In front of the word something stands, or behind it. That stays.
  const middle = read("C;2;4;5;5;cat a | wc;ab;;;;ac;;;");
  assert.deepEqual(left(middle, line("cat ab | wc", 6)), ["ab"]);
  // Any other line is not the one the shell was asked about.
  assert.equal(narrowed(GIT, line("git ch")), null);
  assert.equal(narrowed(GIT, line("git che", 5)), null);
  assert.equal(narrowed(GIT, line("got che")), null);
  assert.equal(narrowed(middle, line("cat ab | w", 6)), null);
});

test("the path in front of a name is no part of it", () => {
  const path = read(String.raw`C;2;4;18;18;cat one/two\\ dirs/;ab;;;;three/;;;`);
  assert.deepEqual(left(path, line("cat one/two\\ dirs/th", 20)), ["three/"]);
  const option = read("C;2;5;13;13;make --file=ma;main;;;;map;;;".replace("5;13;13", "5;14;14"));
  assert.deepEqual(left(option, line("make --file=mai")), ["main"]);
  // A name with a blank goes on as the shell writes it.
  const blank = read(String.raw`C;2;4;5;5;cat t;two dirs/;two\\ dirs/;;;top;;;`);
  assert.deepEqual(left(blank, line("cat two\\ d")), ["two dirs/"]);
});

test("a shell that looks inside the names is followed there", () => {
  const inside = read("C;3;4;5;5;cat x;b!x;b\\\\!x;;;notes.txt;;;;readme.txt;;;");
  assert.deepEqual(left(inside, line("cat x")), ["b!x", "notes.txt", "readme.txt"]);
  assert.deepEqual(left(inside, line("cat xt")), ["notes.txt", "readme.txt"]);
  assert.deepEqual(left(inside, line("cat xn")), []);
  assert.deepEqual(left(read("C;2;3;4;4;ls X;axb;;;;bxa;;;"), line("ls Xb")), ["axb"]);
  // What ends the part in front of the names is in all of them here, and is not looked for.
  const folders = read("C;2;3;6;6;cd ../;one/;;;;two/;;;");
  assert.deepEqual(left(folders, line("cd ../o")), ["one/"]);
  // Other letters may follow on what is there, as behind that of a mode.
  const modes = read("C;3;6;7;7;chmod u;a;;;;g;;;;u;;;");
  assert.deepEqual(left(modes, line("chmod ug")), ["g"]);
});

test("small letters fit capital ones only where the shell takes them so", () => {
  const folds = read("C;2;3;4;4;cd d;Desktop/;;;;Downloads/;;;");
  assert.deepEqual(left(folds, line("cd do")), ["Downloads/"]);
  const exact = read("C;2;4;5;5;cat r;rB;;;;rb;;;");
  assert.deepEqual(left(exact, line("cat rb")), ["rb"]);
});

test("a row has what is typed of the name apart, and its description", () => {
  assert.deepEqual(rowsOf(narrowed(GIT, line("git che")) ?? [], GIT)[0], {
    typed: "che",
    name: "ck-attr",
    about: "display attributes",
    group: "",
    apart: false,
    spoken: "check-attr, display attributes, plumbing commands",
  });
});

test("kinds that stand together are told apart once, others not at all", () => {
  const told = (answer: typeof GIT, typed: string) =>
    rowsOf(narrowed(answer, line(typed)) ?? [], answer).map(({ group, apart }) => [group, apart]);
  const none = ["", false];

  const folders = "src;;;local-directories;sub;;;local-directories";
  const named = "~s1;;;named-directories;~s2;;;named-directories";
  const two = read(`C;4;3;3;3;cd ;${folders};${named}`);
  assert.deepEqual(told(two, "cd "), [
    ["local directories", false],
    none,
    ["named directories", true],
    none,
  ]);
  // As it is narrowed the rest stays as it was.
  assert.deepEqual(told(two, "cd su"), [["local directories", false]]);

  assert.deepEqual(told(GIT, "git che"), [none, none, none, none], "sorted by name, whatever the kind");
  assert.deepEqual(told(read("C;2;3;3;3;ls ;a;;;files;b;;;files"), "ls "), [none, none], "one kind");
  const single = read("C;2;3;3;3;cd ;src;;;local-directories;~s;;;named-directories");
  assert.deepEqual(told(single, "cd "), [none, none], "a line and a word for every row");
});

test("a name that was made to deceive is drawn as what it is, and a long one is cut", () => {
  const long = "n".repeat(500);
  const answer = read(
    `C;3;3;3;3;ls ;a\\x1b[31mred;;w\\x0aw;;c‮gnp.exe;;;;${long};;${"w".repeat(900)};`,
  );
  const rows = rowsOf(narrowed(answer, line("ls ")) ?? [], answer);
  for (const { name, about, spoken } of rows) {
    assert.doesNotMatch(name + about + spoken, /[\x00-\x1f\x7f-\x9f‮]/);
  }
  assert.ok(rows[2].name.length <= 120 && rows[2].about.length <= 256);
});

test("a list that was cut says so, and once something is typed offers to look again", () => {
  const cut = read("C;1234;4;4;4;big ;a1;;;;a2;;;");
  assert.equal(moreText(cut), "1,232 more. Type to narrow the list.");
  assert.equal(moreText(GIT), "");
  assert.equal(lookFurther(cut, line("big ")), "");
  assert.equal(lookFurther(cut, line("big f1")), "Look for more that begin with f1");
  assert.equal(lookFurther(cut, line("big f ")), "", "the word is at its end");
  assert.equal(lookFurther(cut, line("other")), "");
  assert.equal(lookFurther(GIT, line("git chex")), "", "it had them all");
});

test("a candidate is found in a later answer by its name", () => {
  const later = read("C;2;4;10;10;git cherry;cherry;;;x;cherry-pick;;;plumbing-commands");
  assert.equal(indexOf(GIT.candidates[3], later), 1);
  assert.equal(indexOf(GIT.candidates[2], later), 0, "of another kind now");
  assert.equal(indexOf(GIT.candidates[1], later), -1);
  assert.equal(tookOnly(GIT.candidates[1], read("C;1;4;13;13;git checkout ;checkout;;;")), true);
  assert.equal(tookOnly(GIT.candidates[1], read("C;1;4;11;11;git cherry ;cherry;;;")), false);
  assert.equal(tookOnly(GIT.candidates[1], read("C;0;4;12;12;git checkout")), false);
});

test("a line that the shell did not tell, or that the box cannot show, is known", () => {
  assert.equal(tooLong(read("C;0;0;0;0;"), line("ls")), true);
  assert.equal(tooLong(read("C;0;0;0;0;"), line("")), false);
  assert.equal(isPlain(read("C;0;0;1;1;\\x09")), false);
  assert.equal(isPlain(GIT), true);
});

test("two rows that put the same on the line are one, with what is said about either", () => {
  const twice = read(
    "C;5;9;10;10;git merge " +
      ";feature/one;;;visited" +
      ";main;;the trunk;branches" +
      ";feature/one;;feat: one;branches" +
      ";a b;a\\x5c b;;branches;a b;a b;;branches",
  );
  const rows = narrowed(twice, line("git merge ")) ?? [];
  assert.deepEqual(
    rows.map(({ candidate, index }) => [candidate.shown, candidate.about, index]),
    [["feature/one", "feat: one", 0], ["main", "the trunk", 1], ["a b", "", 3], ["a b", "", 4]],
  );
  assert.equal(narrowed(twice, line("git merge fea"))?.length, 1);
});
