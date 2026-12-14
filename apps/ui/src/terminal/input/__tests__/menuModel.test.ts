// terminal/input/menuModel.ts: what the menu lists, and what a key does in it.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PastCommand } from "../history";
import type { KeyAction } from "../keymap";
import {
  ageOf,
  choiceStep,
  findIn,
  listed,
  menuStep,
  narrow,
  rowOf,
  TakingKey,
  wantedOf,
  withOlder,
} from "../menuModel";

const past = (text: string, change: Partial<PastCommand> = {}): PastCommand => ({
  text,
  status: "ok",
  exitCode: 0,
  at: 0,
  ...change,
});
const send = (bytes: string): KeyAction => ({ kind: "send", bytes }) as KeyAction;

test("the whole of what is typed comes before its letters one by one", () => {
  const list = ["git push", "docker ps", "cd apps", "ls"].map((text) => past(text));
  const texts = narrow(list, "ps").map(({ text }) => text);
  assert.deepEqual(texts, ["docker ps", "cd apps", "git push"]);
  assert.equal(narrow(list, "  "), list);
  assert.deepEqual(narrow(list, "zz"), []);
});

test("what the shell tells later moves nothing away from under the user", () => {
  const all = (...texts: string[]) => texts.map((text) => past(text, { status: "older" }));
  const here = [past("git here")];
  const menu = { past: here, older: all("git push", "echo git", "ls"), line: "git", row: 2 };
  assert.equal(listed(here, menu.older, "git")[2].text, "echo git");
  const { older, row } = withOlder(menu, all("git push", "git pull", "echo git", "cat git"));
  assert.equal(listed(here, older, "git")[row].text, "echo git");
  assert.equal(older.length, 5, "each is there once");
  // The first row is the first one, whatever that is.
  assert.equal(withOlder({ ...menu, past: [], row: 0 }, all("git new")).row, 0);
  // Found by its letters: the shell, asked for the whole, has nothing.
  const spread = withOlder({ ...menu, line: "gi ph", row: 0 }, []);
  assert.deepEqual(listed(here, spread.older, "gi ph").map(({ text }) => text), ["git push"]);
});

test("a small letter stands for a capital one, and not the other way round", () => {
  assert.deepEqual(findIn("make README", "readme")?.spans, [[5, 11]]);
  assert.equal(findIn("make readme", "README"), null);
  // A letter that gets longer as a small one must not move what is behind it.
  assert.deepEqual(findIn("echo İ one", "one")?.spans, [[7, 10]]);
});

test("the letters that were found one by one are marked as they stand", () => {
  assert.deepEqual(findIn("git push", "gi ph"), { spans: [[0, 2], [4, 5], [7, 8]], spread: true });
});

test("a row says in words what its signs say", () => {
  const now = 10 * 60_000;
  assert.equal(rowOf(past("ls"), "", now).spoken, "ls, succeeded, 10m ago");
  const failed = rowOf(past("for x\ndo\ndone", { status: "failed", exitCode: 2 }), "x", now);
  assert.equal(failed.spoken, "for x, 2 more lines, failed with exit status 2, 10m ago");
  assert.deepEqual([failed.text, failed.exit, failed.more], ["for x", "exit 2", "2 more lines"]);
  assert.deepEqual(failed.spans, [[4, 5]]);
  const unknown = rowOf(past("ls", { status: "unknown", exitCode: null, at: null }), "", now);
  assert.equal(unknown.spoken, "ls, ended, exit status not known");
});

test("a row is drawn without the characters that turn text around", () => {
  const row = rowOf(past("echo ‮gnp.exe"), "", 0);
  assert.ok(!row.text.includes("‮"));
  assert.ok(!row.spoken.includes("‮"));
});

test("an age has one unit", () => {
  const MINUTE = 60_000;
  const ages = [-5, 59_000, MINUTE, 59 * MINUTE, 60 * MINUTE, 47 * 60 * MINUTE, 48 * 60 * MINUTE];
  assert.deepEqual(ages.map(ageOf), ["just now", "just now", "1m ago", "59m ago", "1h ago", "1d ago", "2d ago"]);
});

test("the menu keeps the keys that are about the list, and no others", () => {
  for (const up of ["\x1b[A", "\x1bOA", "\x10"]) {
    assert.deepEqual(menuStep(send(up), 2, 5), { kind: "choose", row: 1 });
    assert.deepEqual(menuStep(send(up), 0, 5), { kind: "choose", row: 0 });
  }
  for (const down of ["\x1b[B", "\x1bOB", "\x0e"]) {
    assert.deepEqual(menuStep(send(down), 4, 5), { kind: "choose", row: 4 });
    assert.deepEqual(menuStep(send(down), -1, 5), { kind: "choose", row: 0 });
    assert.deepEqual(menuStep(send(down), -1, 0), { kind: "choose", row: -1 });
  }
  assert.deepEqual(menuStep({ kind: "submit", bytes: "\r" }, 1, 5), { kind: "take" });
  assert.deepEqual(menuStep(send("\x1b"), 1, 5), { kind: "close" });
  assert.deepEqual(menuStep({ kind: "history" }, 1, 5), { kind: "close" });
  for (const key of ["\x03", "\x12", "\x13"]) {
    assert.deepEqual(menuStep(send(key), 1, 5), { kind: "pass", leaves: true });
  }
  for (const key of ["\x1b[D", "\x15", "\x7f"]) {
    assert.deepEqual(menuStep(send(key), 1, 5), { kind: "pass", leaves: false });
  }
});

test("the Enter that took a row does nothing more while it is held", () => {
  const key = (type: string, repeat = false, name = "Enter") => ({ type, repeat, key: name });
  const taking = new TakingKey();
  assert.equal(taking.holds(key("keydown", true)), false, "it has taken nothing");
  taking.took();
  assert.equal(taking.holds(key("keydown", true)), true);
  assert.equal(taking.holds(key("keydown", true)), true);
  assert.equal(taking.holds(key("keyup")), false);
  assert.equal(taking.holds(key("keydown")), false, "the second Enter is one");
  assert.equal(taking.holds(key("keydown", true)), false);
  taking.took();
  assert.equal(taking.holds(key("keydown", false, "a")), false);
  assert.equal(taking.holds(key("keydown", true)), false);
});

test("the list of completions keeps Tab, the ends and the right arrow too", () => {
  const steps: [KeyAction, ReturnType<typeof choiceStep>][] = [
    [send("\t"), { kind: "choose", row: 2 }],
    [send("\x1b[Z"), { kind: "choose", row: 0 }],
    [send("\x1b[B"), { kind: "choose", row: 2 }],
    [{ kind: "goTo", end: "start", bytes: "\x01" } as KeyAction, { kind: "choose", row: 0 }],
    [{ kind: "goTo", end: "end", bytes: "\x05" } as KeyAction, { kind: "choose", row: 4 }],
    [send("\x1b[C"), { kind: "enter" }],
    [send("\x1bOC"), { kind: "enter" }],
    [{ kind: "submit", bytes: "\r" }, { kind: "take" }],
    [send("\x1b"), { kind: "close" }],
    // It follows what is typed and what is deleted behind the word. Nothing else.
    [send("\x7f"), { kind: "pass", leaves: false }],
    [send("\x03"), { kind: "pass", leaves: true }],
    [send("\x1b[D"), { kind: "pass", leaves: true }],
    [send("\x15"), { kind: "pass", leaves: true }],
    [{ kind: "goTo", end: "end", bytes: null } as KeyAction, { kind: "pass", leaves: true }],
  ];
  for (const [action, step] of steps) {
    assert.deepEqual(choiceStep(action, 1, 5), step, JSON.stringify(action));
  }
  // Tab goes round, and the arrows stop.
  assert.deepEqual(choiceStep(send("\t"), 4, 5), { kind: "choose", row: 0 });
  assert.deepEqual(choiceStep(send("\x1b[Z"), 0, 5), { kind: "choose", row: 4 });
  assert.deepEqual(choiceStep(send("\x1b[B"), 4, 5), { kind: "choose", row: 4 });
});

test("a key never takes the suggestion that an open list does not show", () => {
  const right: KeyAction[] = [
    send("\x1bf"),
    send("\x06"),
    { kind: "goTo", end: "end", bytes: null } as KeyAction,
  ];
  for (const action of right) {
    const name = JSON.stringify(action);
    assert.deepEqual(choiceStep(action, 1, 5, "ckout main"), { kind: "close" }, name);
    assert.deepEqual(choiceStep(action, 1, 5, ""), { kind: "pass", leaves: true }, name);
  }
  // Every other key does what it does without one.
  assert.deepEqual(choiceStep(send("\x03"), 1, 5, "ckout"), { kind: "pass", leaves: true });
  assert.deepEqual(choiceStep(send("\x1b[C"), 1, 5, "ckout"), { kind: "enter" });
  assert.deepEqual(choiceStep(send("\x7f"), 1, 5, "ckout"), { kind: "pass", leaves: false });
});

test("another key that took a row is held off in the same way, and only that one", () => {
  const key = (name: string) => ({ type: "keydown", repeat: true, key: name });
  const taking = new TakingKey();
  taking.took("ArrowRight");
  assert.equal(taking.holds(key("ArrowRight")), true);
  assert.equal(taking.holds(key("Enter")), false);
  assert.equal(taking.holds(key("ArrowRight")), false);
});

test("what ran in the tab comes before the shell's own history, and each command once", () => {
  const here = [past("git status"), past("ls")];
  const older = ["ls", "git log", "git status", "cargo test"].map((text) =>
    past(text, { status: "older", exitCode: null, at: null }),
  );
  const texts = (line: string) => listed(here, older, line).map(({ text }) => text);
  assert.deepEqual(texts(""), ["git status", "ls", "git log", "cargo test"]);
  assert.deepEqual(texts("git"), ["git status", "git log"]);
  const row = rowOf(listed(here, older, "log")[0], "log", 1000);
  assert.deepEqual([row.age, row.exit], ["", ""], "the shell does not say when, or how it ended");
  assert.match(row.spoken, /from the shell's history/);
});

test("the shell is asked again only for what its last answer may have left out", () => {
  assert.equal(wantedOf("", null), "");
  assert.equal(wantedOf(" git ", null), "git");
  const all = { query: "git", more: false };
  assert.equal(wantedOf("git lo", all), null);
  assert.equal(wantedOf("gi", all), "gi", "it is less than was asked for");
  assert.equal(wantedOf("git lo", { ...all, more: true }), "git lo");
  assert.equal(wantedOf("git", { ...all, more: true }), null);
  for (const line of ["a\nb", "a\tb", "\x1b[A", "x".repeat(101)]) assert.equal(wantedOf(line, null), null);
});
