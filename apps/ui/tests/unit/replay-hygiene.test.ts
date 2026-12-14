// What keeps recorded terminal sessions fit for a public repository: the
// leak list and the scrub (scripts/replay/scrub.mjs) and the gate that reads
// every committed scenario and fixture (`node scripts/replay.mjs check`).
//
// Everything that looks like a secret or a person's path below is put
// together from pieces at run time, so that this file holds none.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";

import { PROMPT_READY, TEST_MARK_KEY, expandRecipe, placeBlocks, recordedDigest } from "../../../../scripts/replay/scenario.mjs";
import { findLeaksInStream, machineIdentity, replacementsFor, scrubBytes } from "../../../../scripts/replay/scrub.mjs";

const REPLAY_DIR = path.join("apps", "ui", "tests", "replay");
const bytes = (text: string): Buffer => Buffer.from(text, "latin1");
const rulesIn = (text: string, markKey: string | null = null): string[] =>
  [...new Set(findLeaksInStream(bytes(text), { markKey }).map((leak) => leak.rule))].sort();

const HOME = ["", "Us" + "ers", "someone"].join("/");
const KEY_ID = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
const HOST_TOKEN = "gh" + "p_" + "a1B2".repeat(9);
const PEM = "-----BEGIN OPENSSH PRIV" + "ATE KEY-----";

test("a recipe can paste, resize, come back and flood, and says so when it is told half of it", () => {
  const [paste, resize, back, after, flood] = expandRecipe([
    { paste: "a\nb", send: "a\rb", asks: true },
    { resize: [60, 20] },
    { reattach: true },
    { type: "x" },
    { pty: "go\r", flood: 9 },
  ]);
  assert.deepEqual([paste.paste, paste.asks, Buffer.from(paste.sent, "base64").toString(), paste.box], ["a\nb", true, "a\rb", null]);
  assert.deepEqual([resize.resize, resize.sent], [[60, 20], ""]);
  assert.deepEqual([back.reattach, after.box], [true, null], "the box is not known to show the line before the next prompt");
  assert.equal(flood.flood, 9);
  const [, again, ask, on] = expandRecipe([{ type: "l" }, { reattach: true, asked: true, snap: "back" }, { type: "s" }]);
  assert.deepEqual([again.reattach, again.box, again.snap], [true, null, null]);
  assert.deepEqual([ask.asked, ask.box, ask.snap, on.box], [true, "l", "back", "ls"], "the answer tells where the line begins");
  for (const item of [{ paste: "a" }, { paste: "", send: "" }, { resize: [60] }, { reattach: false }, { asked: true }, { reattach: true, asked: 1 }, { pty: "q", flood: 1 }, { type: "a", flood: 2 }]) {
    assert.throws(() => expandRecipe([item]), /^Error: recipe: /, JSON.stringify(item));
  }
});

test("the scrub keeps the length that a mark gives of its text right, and leaves a wrong one wrong", () => {
  const key = `k=${TEST_MARK_KEY}`;
  const mark = (content: string, count = content.length) =>
    `\x1b]133;G;${key};n=${String(count).padStart(6, "0")};${key};${content};${key}\x07`;
  const names = [{ what: "rig", from: "/somewhere/else/home/rig", to: "/home/rig" }];
  const scrub = (text: string) => scrubBytes(bytes(text), names).toString("latin1");
  const there = "main;cwd=file://rig/somewhere/else/home/rig/proj";
  const here = "main;cwd=file://rig/home/rig/proj";
  assert.equal(scrub(`a${mark(there)}b${mark(there)}`), `a${mark(here)}b${mark(here)}`);
  assert.equal(scrub(mark(there, 7)), mark(here, 7), "a hook that counts wrong is still seen to");
  assert.equal(scrub(mark("main;cwd=file://rig/srv")), mark("main;cwd=file://rig/srv"));
});

describe("the leak list", () => {
  test("what the rig writes is clean", () => {
    const session =
      "\x1b]133;A\x07\x1b]133;B\x07\x1b]7;file://rig/home/rig/proj\x07rig@rig proj % ls\r\n" +
      "notes.txt\tREADME.md\r\nalice@example.com,95%\r\n\x1b]133;G;main\x07";
    assert.deepEqual(rulesIn(session), []);
    assert.deepEqual(rulesIn(`\x1b]133;A;k=${TEST_MARK_KEY}\x07`, TEST_MARK_KEY), []);
  });

  test("a path under /Users/, a working directory on another host, a mark with another key", () => {
    assert.deepEqual(rulesIn(`cd ${HOME}/project\r\n`), ["home-path"]);
    // A recording made on Linux: only the rig lives under /home.
    assert.deepEqual(rulesIn("/home/" + "someone/project\r\n"), ["other-home"]);
    assert.deepEqual(rulesIn("/home/" + "rigged/project\r\n"), ["other-home"], "a name that only starts like the rig's");
    assert.deepEqual(rulesIn("ls /home/ /home/rig /home/rig/proj /home/rig.\r\n"), ["other-home"]);
    assert.deepEqual(rulesIn("ls /home/ /home/rig /home/rig/proj\r\n"), []);
    assert.deepEqual(rulesIn("\x1b]7;file://buildbox.example.net/home/rig\x07"), ["osc7-host"]);
    assert.deepEqual(rulesIn("\x1b]7;file://rigged/home/rig\x07"), ["osc7-host"], "a name that only starts like the rig's");
    // The same report as a field of the mark that names the branch.
    const branch = (url: string) => rulesIn(`\x1b]133;G;main;d=1;cwd=${url};k=${TEST_MARK_KEY}\x07`, TEST_MARK_KEY);
    assert.deepEqual(branch("file://rig/home/rig/proj"), []);
    assert.deepEqual(branch("file://buildbox.example.net/home/rig/proj"), ["osc7-host"]);
    assert.deepEqual(branch("file://rigged/home/rig/proj"), ["osc7-host"]);
    assert.deepEqual(rulesIn("ls src;cwd=/tmp make\r\n"), [], "a variable of that name is no report");
    const otherKey = "ffeeddccbbaa99887766554433221100";
    assert.deepEqual(rulesIn(`\x1b]133;A;k=${otherKey}\x07`, TEST_MARK_KEY), ["mark-key"]);
    assert.deepEqual(rulesIn(`\x1b]133;A;k=${TEST_MARK_KEY}\x07`, null), ["mark-key"], "a scenario without a key may carry none");
  });

  test("secret patterns", () => {
    assert.deepEqual(rulesIn(`${KEY_ID}\r\n`), ["aws-key"]);
    assert.deepEqual(rulesIn(`${HOST_TOKEN}\r\n`), ["github-token"]);
    assert.deepEqual(rulesIn(`${PEM}\r\n`), ["private-key"]);
    assert.deepEqual(rulesIn("export DB_PASS" + "WORD=correct-horse-battery\r\n"), ["secret-assignment"]);
    assert.deepEqual(rulesIn("curl https://deploy:s3cr3tvalue@" + "example.com/x\r\n"), ["url-credentials"]);
    assert.deepEqual(rulesIn("ping 10.20.30.40\r\n"), ["private-address"]);
    assert.deepEqual(rulesIn("someone@corp-mail.io\r\n"), ["address"]);
    assert.deepEqual(rulesIn("id 123e4567-e89b-12d3-a456-426614174000\r\n"), ["uuid"]);
  });

  test("a secret is found however its assignment is written", () => {
    const name = "DB_PASS" + "WORD";
    const value = "correct-horse-battery";
    for (const line of [
      `${name}=${value}`,
      `export ${name}="${value}"`,
      `${name}='${value}'`,
      `${name} = "correct horse battery"`,
      `${name.toLowerCase()}: "${value}"`,
      `{"${name.toLowerCase()}": "${value}"}`,
      `{"${name.toLowerCase()}":"${value}"}`,
      `'api-${"key"}' => '${value}'`,
      // The closing quote is on a row that was never printed.
      `${name}="correct horse battery st`,
    ]) {
      assert.deepEqual(rulesIn(`${line}\r\n`), ["secret-assignment"], line.replace(value, "..."));
    }
    // Names without a value, and values that say nothing.
    for (const line of ["Password: ", `${name}=`, `${name}=""`, "token: none", "3 tokens, 2 secrets", '"password": null']) {
      assert.deepEqual(rulesIn(`${line}\r\n`), [], line);
    }
  });

  test("keys and tokens by the form their issuers give them", () => {
    const run = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    assert.deepEqual(rulesIn("-----BEGIN PGP PRIV" + "ATE KEY BLOCK-----\r\n"), ["private-key"]);
    assert.deepEqual(rulesIn("PuTTY-User-" + "Key-File-3: ssh-ed25519\r\n"), ["private-key"]);
    for (const token of ["AI" + "za" + run.slice(1), "sk" + "_live_" + run, "npm" + "_" + run, "gl" + "pat-" + run, "ts" + "key-auth-" + run]) {
      assert.deepEqual(rulesIn(`e${token}\r\n`), ["service-token"], token.slice(0, 5));
    }
    assert.deepEqual(rulesIn("Authoriz" + "ation: Basic c29tZW9uZTpodW50ZXIy\r\n"), ["basic-auth"]);
  });

  test("a secret is found wherever it sits in the stream", () => {
    // Straight after the echo of a key, with no space between.
    assert.deepEqual(rulesIn(`h${KEY_ID}`), ["aws-key"]);
    assert.deepEqual(rulesIn(`e${HOST_TOKEN}h`), ["github-token"]);
    // Straight after a colour sequence, whose last byte is a letter.
    assert.deepEqual(rulesIn(`\x1b[32m${KEY_ID}\x1b[0m`), ["aws-key"]);
    // With a colour sequence in the middle of it.
    assert.deepEqual(rulesIn(`${HOME.slice(0, 7)}\x1b[1msomeone\x1b[0m/x`), ["home-path"]);
    assert.deepEqual(rulesIn(`${KEY_ID.slice(0, 8)}\x1b[1m${KEY_ID.slice(8)}\x1b[0m`), ["aws-key"]);
  });

  test("a finding names the rule and where, and never prints what it found", () => {
    const [leak] = findLeaksInStream(bytes(`token ${HOST_TOKEN}`), {});
    assert.equal(leak.rule, "github-token");
    assert.equal(leak.at, 6);
    assert.equal(leak.found, `${HOST_TOKEN.slice(0, 6)}... (${HOST_TOKEN.length} bytes)`);
    // A short one is cut as well: here six characters would be all of it.
    const [name] = findLeaksInStream(bytes("owner: farrow"), { identity: { login: "farrow" } });
    assert.equal(name.found, "fa... (6 bytes)");
  });

  test("the machine that checks counts too: its own login, home and host names", () => {
    const identity = { home: "/home/mfarrow", login: "mfarrow", hosts: ["farrow-desk.lan", "farrow-desk"] };
    const found = findLeaksInStream(bytes("mfarrow@Farrow-Desk:/home/mfarrow$ "), { identity }).map((leak) => leak.why);
    assert.deepEqual([...new Set(found)].sort(), [
      "a home directory that is not the rig's",
      "this machine's home path",
      "this machine's host name",
      "this machine's login",
    ]);
    // Names too common to tell anything are not looked for.
    assert.deepEqual(findLeaksInStream(bytes("runner@ubuntu:~$ "), { identity: { home: "/home/runner", login: "runner", hosts: ["ubuntu"] } }), []);
  });

  test("a short name is not looked for at the start of another word", () => {
    const identity = { home: "/home/" + "mark", login: "mark", hosts: [] };
    const own = (text: string) => findLeaksInStream(bytes(text), { identity }).filter((leak) => leak.rule === "this-machine").length;
    const scrub = (text: string) => scrubBytes(bytes(text), replacementsFor(identity)).toString("latin1");
    for (const text of ['{"markKey":null}', "paid at the market", "Markdown", "MARKER"]) {
      assert.equal(own(text), 0, text);
      assert.equal(scrub(text), text);
    }
    // In front of it anything may stand: the end of a colour sequence, output
    // without a line break. Behind it, an "s" that ends the word.
    const seen: [string, string][] = [
      ["mark@", "rig@"],
      ["\x1b[1mmark\x1b[0m", "\x1b[1mrig\x1b[0m"],
      ["donemark ", "donerig "],
      ["marks-mini", "rigs-mini"],
      ["Mark's", "rig's"],
      ["MARK2", "rig2"],
      ["mark", "rig"],
    ];
    for (const [text, scrubbed] of seen) {
      assert.ok(own(text) > 0, text);
      assert.equal(scrub(text), scrubbed);
    }
    // A long one starts no other word: there it counts whatever follows.
    const long = { home: "/home/" + "mfarrower", login: "mfarrower", hosts: [] };
    assert.equal(scrubBytes(bytes("git@example.com:mfarrowerlabs/x"), replacementsFor(long)).toString("latin1"), "git@example.com:riglabs/x");
    assert.equal(findLeaksInStream(bytes("mfarrowerlabs"), { identity: long }).length, 1);
  });

  test("every name the system knows the machine and its user by is looked for, and replaced", () => {
    const names: Record<string, string> = {
      ComputerName: "Someone\u2019s Mac mini",
      LocalHostName: "Someones-Mac-mini",
      HostName: "studio.someone-lan",
      "-F": "Some One",
    };
    const asked = (answers: Record<string, string>) => (_program: string, args: string[]) => answers[args[args.length - 1]] ?? "";
    const mac = machineIdentity("darwin", asked(names));
    for (const name of Object.values(names)) {
      const recorded = Buffer.from(`Darwin ${name} 27.0.0\r\n`, "utf8");
      const rules = findLeaksInStream(recorded, { identity: mac }).map((leak) => leak.rule);
      assert.deepEqual([...new Set(rules)], ["this-machine"], name);
      assert.equal(scrubBytes(recorded, replacementsFor(mac)).toString("utf8"), "Darwin rig 27.0.0\r\n", name);
    }
    const entry = "someone:x:1000:1000:Some One,room 4,,:/home/" + "someone:/bin/zsh";
    assert.equal(machineIdentity("linux", (program) => (program === "getent" ? entry : "")).fullName, "Some One");
    // A system that has none of these programs still has a login and a host name.
    assert.deepEqual(machineIdentity("darwin", () => ""), machineIdentity("linux", () => ""));
  });
});

describe("the scrub", () => {
  test("names the rig where the recording machine was named, and nothing else changes", () => {
    const root = "/private/var/tmp/work/rig/plain";
    const identity = { roots: [root], home: HOME, login: "someone", fullName: "Some One", hosts: ["Someones-Mini.local", "Someones-Mini"] };
    const counts: Record<string, number> = {};
    const recorded =
      `\x1b]7;file://rig${root}/home/rig/proj\x07` +
      `${root}/home/rig/proj\r\n${root}/tmp/zsh1\r\n${root}/bin/tmux\r\n` +
      `${HOME}/.config\r\nsomeone  staff  SOMEONES-MINI.LOCAL\r\nSome One\r\n\xe2\x9e\x9c  \x00\xff`;
    const scrubbed = scrubBytes(bytes(recorded), replacementsFor(identity), counts).toString("latin1");
    assert.equal(
      scrubbed,
      "\x1b]7;file://rig/home/rig/proj\x07/home/rig/proj\r\n/tmp/rig/zsh1\r\n/opt/rig/bin/tmux\r\n" +
        "/home/rig/.config\r\nrig  staff  rig\r\nrig\r\n\xe2\x9e\x9c  \x00\xff",
    );
    assert.deepEqual(counts, { "rig home": 2, "rig temp": 1, "rig files": 1, "home path": 1, "host name": 1, "full name": 1, login: 1 });
    assert.deepEqual(findLeaksInStream(bytes(scrubbed), { identity }), []);
  });

  test("a login or host name of two or three letters is replaced where it is a word of its own", () => {
    const names = replacementsFor({ login: "bo", hosts: ["m2a", "10"] });
    const scrub = (text: string) => scrubBytes(bytes(text), names).toString("latin1");
    assert.equal(scrub("-rw-r--r--  1 bo  staff  219 notes.txt\r\n"), "-rw-r--r--  1 rig  staff  219 notes.txt\r\n");
    assert.equal(scrub("\x1b[32mbo\x1b[0m@m2a ~ % "), "\x1b[32mrig\x1b[0m@rig ~ % ");
    assert.equal(scrub("uid=501(bo) total 10\r\n"), "uid=501(rig) total 10\r\n");
    assert.equal(scrub("boot about bo_x xbo\r\n"), "boot about bo_x xbo\r\n");
  });
});

describe("recipes and expectations", () => {
  test("a recipe becomes one step per key, each with what the input box must then show", () => {
    const steps = expandRecipe([{ type: "ls" }, { enter: true, snap: "after ls" }, { local: "/c" }, { key: "Tab" }, { pty: "q" }]);
    assert.deepEqual(
      steps.map((step) => [step.label, step.key?.key ?? null, Buffer.from(step.sent, "base64").toString("latin1"), step.box, step.snap]),
      [
        ['key "l"', "l", "l", "l", null],
        ['key "s"', "s", "s", "ls", null],
        ["Enter", "Enter", "\r", "", "after ls"],
        ['key "/"', "/", "", "/", null],
        ['key "c"', "c", "", "/c", null],
        // After a key whose effect only the shell knows, the box is not judged.
        ["key Tab", "Tab", "\t", null, null],
        ['to the shell "q"', null, "q", null, null],
      ],
    );
    assert.deepEqual(steps.map((step) => Boolean(step.local)), [false, false, false, true, true, false, false]);
    // A label is a name for the reader of a report, not a second copy of a long paste.
    assert.equal(expandRecipe([{ pty: "z".repeat(5000) }])[0].label, `to the shell "${"z".repeat(40)}..."`);
    assert.throws(() => expandRecipe([{ dance: true }]), /unknown item/);
  });

  test("Enter waits for the prompt mark, signed or not, and for nothing less", () => {
    const [enter] = expandRecipe([{ enter: true }]);
    assert.equal(enter.wait.until, PROMPT_READY);
    const prompt = new RegExp(PROMPT_READY);
    const signed = `\x1b]133;B;k=${TEST_MARK_KEY}`;
    for (const mark of ["\x1b]133;B\x07", "\x1b]133;B\x1b\\", `${signed}\x07`, `${signed}\x1b\\`]) {
      assert.match(`$ \r\n${mark}$ `, prompt);
    }
    // The other marks, a longer letter, and a mark of which the end is still to come.
    for (const bytes of ["\x1b]133;A\x07", `\x1b]133;C;k=${TEST_MARK_KEY}\x07`, "\x1b]133;BB\x07", signed, `${signed}\x1b`]) {
      assert.doesNotMatch(bytes, prompt);
    }
  });

  test("an item of which a part would be left out of the recording is refused", () => {
    // The Enter of this one was never pressed, and nothing said so.
    assert.throws(() => expandRecipe([{ type: "ls", enter: true }]), /item \{"type":"ls","enter":true\} holds "type" and "enter"; one item does one thing/);
    assert.throws(() => expandRecipe([{ type: "ls" }, { enter: true, snaps: "after ls" }]), /unknown field "snaps"/);
    assert.throws(() => expandRecipe([{ type: "x", ctrl: true }]), /unknown field "ctrl"/, "a field of another kind of item");
    assert.throws(() => expandRecipe([{ type: "", snap: "nothing typed" }]), /types nothing/);
    for (const item of ["ls", null, ["ls"]]) assert.throws(() => expandRecipe([item]), /unknown item/);
    // Every field the format has is still taken.
    assert.equal(
      expandRecipe([
        { type: "ls", quiet: 80, first: 500, max: 5000, snap: "typed", label: "the s", box: "ls" },
        { enter: true, shift: true, send: "\n", until: "none", box: null },
        { key: "c", ctrl: true, alt: false, shift: false, send: "\x03", until: "prompt" },
        { pty: "q", until: "prompt" },
        { pause: 10 },
        { snap: "the end" },
      ]).length,
      7,
    );
  });

  test("\"expect.blocks\" is matched to the commands from the end", () => {
    assert.deepEqual(placeBlocks(["echo hi", "clear", "echo hi"], ["echo hi"]), [2]);
    assert.deepEqual(placeBlocks(["a", "b", "c"], ["a", "c"]), [0, 2]);
    assert.deepEqual(placeBlocks(["a", "b"], []), []);
    assert.equal(placeBlocks(["a", "b"], ["b", "a"]), null);
    assert.equal(placeBlocks(["a"], ["a", "a"]), null);
  });
});

// ------------------------------------------------------------------ the gate

interface Gate {
  status: number | null;
  output: string;
}

/** `node scripts/replay.mjs check` on a tree. */
function check(root: string | null, ...more: string[]): Gate {
  const args = ["scripts/replay.mjs", "check", ...(root ? ["--root", root] : []), ...more];
  const done = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: done.status, output: done.stdout + done.stderr };
}

interface Stored {
  covers: string[];
  recipe: Record<string, unknown>[];
  markKey?: string | null;
  captured: { integration: string };
  expect: { status: string; checks: string[]; fails?: string[]; screen?: Record<string, unknown>[] };
  scrub?: { version: number; digest: string };
  steps: { sent: string; out: string }[];
}

/**
 * A copy of the committed fixtures and of one committed scenario, changed by
 * `spoil`. The stamp is renewed unless `stamp` is false: a leak must be found
 * in a file whose stamp is in order, too.
 */
function tree(t: TestContext, spoil: (scenario: Stored, root: string) => void, stamp = true): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "tethra-replay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(REPLAY_DIR, "fixtures"), path.join(root, "fixtures"), { recursive: true });
  mkdirSync(path.join(root, "scenarios"));
  const name = "plain-commands-zsh.json";
  const scenario = JSON.parse(readFileSync(path.join(REPLAY_DIR, "scenarios", name), "utf8")) as Stored;
  spoil(scenario, root);
  if (stamp && scenario.scrub) scenario.scrub.digest = recordedDigest(scenario.steps);
  writeFileSync(path.join(root, "scenarios", name), JSON.stringify(scenario));
  return root;
}

const written = (text: string) => (scenario: Stored) => {
  const step = scenario.steps[3];
  step.out = Buffer.concat([Buffer.from(step.out, "base64"), bytes(text)]).toString("base64");
};

describe("node scripts/replay.mjs check", () => {
  test("the committed scenarios and fixtures pass, and there are some", () => {
    const names = readdirSync(path.join(REPLAY_DIR, "scenarios")).filter((name) => name.endsWith(".json"));
    assert.ok(names.length >= 20, `${names.length} scenarios`);
    const { status, output } = check(null);
    assert.equal(status, 0, output);
    assert.match(output, new RegExp(`^replay check: ${names.length} scenarios are stamped and clean$`, "m"));
  });

  test("they pass for whoever runs the gate", () => {
    // The login of the person is on the leak list: here one that a field of
    // every scenario starts with, one in "March" and two that examples use.
    for (const login of ["mark", "marc", "alice", "carol"]) {
      const preload = `import os from "node:os"; const { userInfo } = os; os.userInfo = () => ({ ...userInfo(), username: "${login}" });`;
      const args = ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "scripts/replay.mjs", "check"];
      const done = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.equal(done.status, 0, `the gate fails for a person whose login is ${login}:\n${done.stdout}${done.stderr}`);
    }
  });

  test("an untouched copy passes; each way of spoiling it fails and is named", (t) => {
    const clean = check(tree(t, () => {}));
    assert.equal(clean.status, 0, clean.output);

    const spoiled: [RegExp, string][] = [
      [/output: home-path: a path under \/Users\//, tree(t, written(`${HOME}/project/notes.txt\r\n`))],
      [/output: other-home: a home directory that is not the rig's/, tree(t, written("/home/" + "someone/project/notes.txt\r\n"))],
      [/output: osc7-host: .* another host than rig/, tree(t, written("\x1b]7;file://buildbox.example.net/home/rig\x07"))],
      [/output: aws-key: /, tree(t, written(KEY_ID))],
      [/output: private-key: /, tree(t, written(`${PEM}\r\n`))],
      [/output: mark-key: /, tree(t, written("\x1b]133;A;k=ffeeddccbbaa99887766554433221100\x07"))],
      [/input: github-token: /, tree(t, (scenario) => (scenario.steps[2].sent = bytes(HOST_TOKEN).toString("base64")))],
      [/file text: home-path: /, tree(t, (scenario) => scenario.covers.push(`${HOME}/x`))],
      [/the recorded bytes changed after the scrub/, tree(t, written("one more harmless line\r\n"), false)],
      [/not scrubbed: scenario bytes are written by/, tree(t, (scenario) => delete scenario.scrub)],
      [/no "markKey"/, tree(t, (scenario) => delete scenario.markKey)],
      [/recipe: item \{"type":"ls","enter":true\} holds "type" and "enter"/, tree(t, (scenario) => scenario.recipe.push({ type: "ls", enter: true }))],
      [/names an unknown check "looks-fine"/, tree(t, (scenario) => scenario.expect.checks.push("looks-fine"))],
      [/"expect\.checks" must name the checks to judge/, tree(t, (scenario) => (scenario.expect.checks = []))],
      [
        /"expect\.screen" is judged by the check "screen-text", which "expect\.checks" does not name/,
        tree(t, (scenario) => (scenario.expect.screen = [{ snap: "end", includes: "ls" }])),
      ],
      [
        /"expect\.screen" item \{.*\}: unknown field "contains"/,
        tree(t, (scenario) => {
          scenario.expect.checks.push("screen-text");
          scenario.expect.screen = [{ snap: "end", contains: "ls" }];
        }),
      ],
      // A known defect must say which checks it excuses, and only checks the
      // scenario asks for; a required scenario excuses none.
      [/a known defect must name in "expect\.fails"/, tree(t, (scenario) => (scenario.expect.status = "known-defect:x-1"))],
      [
        /a known defect must name in "expect\.fails"/,
        tree(t, (scenario) => {
          scenario.expect.status = "known-defect:x-1";
          scenario.expect.fails = ["screen-text"];
        }),
      ],
      [/"expect\.fails" belongs to a known defect/, tree(t, (scenario) => (scenario.expect.fails = ["box-mirror"]))],
      [
        /^FAIL fixtures\/plain\/home\/\.netrc\n\s+secret-assignment: /m,
        tree(t, (_scenario, root) => {
          writeFileSync(path.join(root, "fixtures", "plain", "home", ".netrc"), "machine example.com pass" + "word=hunter2hunter2\n");
        }),
      ],
      // git keeps the path a link points to.
      [
        /^FAIL fixtures\/plain\/home\/\.linked\n\s+home-path: /m,
        tree(t, (_scenario, root) => symlinkSync(`${HOME}/.zshrc`, path.join(root, "fixtures", "plain", "home", ".linked"))),
      ],
      // An expectation under a mistyped name is one that nothing judges.
      [/unknown field "expect\.exit": nothing judges it/, tree(t, (scenario) => Object.assign(scenario.expect, { exit: [7, 7, 7, 7, 7] }))],
      // Bytes this gate would not decode: in a field it has not heard of, in a
      // folder below scenarios/, in a file of another kind.
      [/unknown field "original": nothing reads it/, tree(t, (scenario) => Object.assign(scenario, { original: bytes(`${HOME}/x`).toString("base64") }))],
      [
        /step 3: unknown field "before"/,
        tree(t, (scenario) => Object.assign(scenario.steps[3], { before: bytes(`${HOME}/x`).toString("base64") })),
      ],
      [
        /^FAIL scenarios\/drafts\/mine\.json\n\s+neither a scenario \(scenarios\/<name>\.json\) nor part of a fixture/m,
        tree(t, (scenario, root) => {
          mkdirSync(path.join(root, "scenarios", "drafts"));
          writeFileSync(path.join(root, "scenarios", "drafts", "mine.json"), JSON.stringify(scenario));
        }),
      ],
      [
        /^FAIL session\.b64\n\s+neither a scenario/m,
        tree(t, (_scenario, root) => writeFileSync(path.join(root, "session.b64"), bytes(`${HOME}/x`).toString("base64"))),
      ],
    ];
    for (const [pattern, root] of spoiled) {
      const { status, output } = check(root);
      assert.equal(status, 1, `${pattern}\n${output}`);
      assert.match(output, pattern);
      assert.match(output, /^replay check: 1 problem\(s\)$/m);
    }
  });

  test("what the gate found is not printed whole", (t) => {
    const { status, output } = check(tree(t, written(`${HOST_TOKEN}\r\n`)));
    assert.equal(status, 1, output);
    assert.equal(output.includes(HOST_TOKEN), false);
    assert.match(output, /github-token: .*: ghp_a1\.\.\. \(40 bytes\)/);
  });

  test("a recording with one very long word in it is read in a moment", (t) => {
    const root = tree(t, written(`${"aB3_".repeat(64 * 1024)}\r\n`));
    const args = ["scripts/replay.mjs", "check", "--root", root];
    const done = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
    assert.equal(done.status, 0, done.error?.message ?? done.stderr);
  });

  test("a recording made with other shell hooks is named, and fails only with --strict-stale", (t) => {
    const root = tree(t, (scenario) => (scenario.captured.integration = "0".repeat(40)));
    const named = check(root);
    assert.equal(named.status, 0, named.output);
    assert.match(named.output, /^recapture: 1 of 1 scenarios .* run: node scripts\/replay\.mjs capture --all$/m);
    const strict = check(root, "--strict-stale");
    assert.equal(strict.status, 1, strict.output);
    // One made with the hooks the source holds now has nothing to be named for.
    // Whether the committed ones are is for that flag to say, not for this
    // test: whoever changes the hooks would turn it red.
    const ask = 'import("./scripts/replay/scenario.mjs").then((tool) => console.log(tool.hooksId()))';
    const hooks = execFileSync(process.execPath, ["-e", ask], { encoding: "utf8" }).trim();
    const current = check(tree(t, (scenario) => (scenario.captured.integration = hooks)), "--strict-stale");
    assert.equal(current.status, 0, current.output);
    assert.doesNotMatch(current.output, /^recapture:/m);
  });
});
