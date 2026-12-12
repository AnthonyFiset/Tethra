// What the prompt panel shows is decided by pure functions (../panelState.ts):
// which state it is in, whether the running program is asking for a secret,
// how elapsed time reads, and how a long path or branch name is shortened.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatElapsed,
  isSecretPrompt,
  middleTruncate,
  panelView,
  shortenPath,
  type PanelInputs,
  type PanelView,
} from "../panelState";

/** An idle prompt in the active pane with the keyboard in the editor. */
const IDLE: PanelInputs = {
  active: true,
  runningCmd: false,
  interactive: false,
  uncover: false,
  localCmd: null,
  connection: undefined,
  secret: false,
  focused: true,
};

function view(change: Partial<PanelInputs> = {}): PanelView {
  return panelView({ ...IDLE, ...change });
}

test("the state table: one state for every combination the panel can be in", () => {
  const table: Array<[string, Partial<PanelInputs>, PanelView]> = [
    [
      "idle, focused",
      {},
      { state: "idle", editorShown: true, readOnly: false, rail: "accent", dimContext: false },
    ],
    [
      "idle, focus elsewhere",
      { focused: false },
      { state: "idle", editorShown: true, readOnly: false, rail: "quiet", dimContext: false },
    ],
    [
      "idle in a pane that is not the active one",
      { active: false, focused: false },
      { state: "idle", editorShown: true, readOnly: false, rail: "quiet", dimContext: true },
    ],
    [
      "a command is running",
      { runningCmd: true },
      { state: "running", editorShown: false, readOnly: true, rail: "quiet", dimContext: false },
    ],
    [
      "the alternate screen is up",
      { interactive: true },
      { state: "running", editorShown: false, readOnly: true, rail: "quiet", dimContext: false },
    ],
    [
      "the running program asks for a secret",
      { runningCmd: true, secret: true },
      { state: "secret", editorShown: false, readOnly: true, rail: "quiet", dimContext: false },
    ],
    [
      "the shell shows its own prompt",
      { uncover: true },
      { state: "shellUi", editorShown: true, readOnly: true, rail: "accent", dimContext: false },
    ],
    [
      "a local slash command",
      { localCmd: "/cl" },
      { state: "local", editorShown: true, readOnly: false, rail: "accent", dimContext: false },
    ],
    [
      "reconnecting",
      { connection: "reconnecting", active: false, focused: false },
      { state: "reconnecting", editorShown: false, readOnly: true, rail: "quiet", dimContext: true },
    ],
    [
      "connecting for the first time",
      { connection: "connecting", active: false, focused: false },
      { state: "reconnecting", editorShown: false, readOnly: true, rail: "quiet", dimContext: true },
    ],
    [
      "the session has ended",
      { connection: "closed", active: false, focused: false },
      { state: "ended", editorShown: false, readOnly: true, rail: "quiet", dimContext: true },
    ],
  ];
  for (const [name, change, want] of table) {
    assert.deepEqual(view(change), want, name);
  }
});

test("a connection that is up, or not reported, changes nothing", () => {
  assert.deepEqual(view({ connection: "connected" }), view({ connection: undefined }));
  assert.equal(view({ connection: "connected", runningCmd: true }).state, "running");
});

test("when several things are true the outermost one wins", () => {
  // The link first: nothing can be typed into a session that is not there.
  assert.equal(view({ connection: "closed", runningCmd: true, secret: true }).state, "ended");
  assert.equal(view({ connection: "reconnecting", runningCmd: true }).state, "reconnecting");
  assert.equal(view({ connection: "reconnecting", localCmd: "/clear" }).state, "reconnecting");
  // Then the running program: its keys are not the editor's.
  assert.equal(view({ runningCmd: true, localCmd: "/clear" }).state, "running");
  assert.equal(view({ runningCmd: true, uncover: true }).state, "running");
  assert.equal(view({ interactive: true, secret: true }).state, "secret");
  // Then the local command, which is typed in the editor even when the shell's line is not mirrored.
  assert.equal(view({ uncover: true, localCmd: "/" }).state, "local");
});

test("a secret prompt only counts while a program is running", () => {
  assert.equal(view({ secret: true }).state, "idle");
  assert.equal(view({ secret: true, uncover: true }).state, "shellUi");
});

test("reading a secret prompt changes the status line and nothing a key depends on", () => {
  const connections = [undefined, "connected", "connecting", "reconnecting", "closed"] as const;
  let compared = 0;
  for (const active of [true, false])
    for (const runningCmd of [true, false])
      for (const interactive of [true, false])
        for (const uncover of [true, false])
          for (const localCmd of [null, "/clear"])
            for (const connection of connections)
              for (const focused of [true, false]) {
                const inputs = { active, runningCmd, interactive, uncover, localCmd, connection, focused };
                const plain = panelView({ ...inputs, secret: false });
                const asking = panelView({ ...inputs, secret: true });
                // The state names differ only between "running" and "secret".
                const state = asking.state === "secret" ? "running" : asking.state;
                assert.deepEqual({ ...asking, state }, plain, JSON.stringify(inputs));
                compared += 1;
              }
  assert.equal(compared, 320);
});

test("the rail is the accent colour only where the editor is the place to type and has focus", () => {
  for (const state of [{}, { uncover: true }, { localCmd: "/" }]) {
    assert.equal(view({ ...state, focused: true }).rail, "accent");
    assert.equal(view({ ...state, focused: false }).rail, "quiet");
    assert.equal(view({ ...state, focused: undefined }).rail, "quiet");
  }
  for (const state of [
    { runningCmd: true },
    { runningCmd: true, secret: true },
    { connection: "reconnecting" as const },
    { connection: "closed" as const },
  ]) {
    assert.equal(view({ ...state, focused: true }).rail, "quiet");
  }
});

test("the textarea is read-only exactly where its keys are not edits of the line", () => {
  assert.equal(view().readOnly, false);
  assert.equal(view({ localCmd: "/clear" }).readOnly, false);
  assert.equal(view({ uncover: true }).readOnly, true);
  // As before this module existed: the uncovered prompt keeps the box read-only, also in local mode.
  assert.equal(view({ uncover: true, localCmd: "/clear" }).readOnly, true);
  assert.equal(view({ runningCmd: true }).readOnly, true);
  assert.equal(view({ interactive: true }).readOnly, true);
});

test("the context row is dimmed in a pane that is not the active one, whatever the state", () => {
  assert.equal(view({ active: false }).dimContext, true);
  assert.equal(view({ active: false, runningCmd: true }).dimContext, true);
  assert.equal(view({ active: true, runningCmd: true }).dimContext, false);
});

const SECRET_PROMPTS = [
  "[sudo] password for dev: ",
  "Password:",
  "Password: ",
  "dev@build-box's password: ",
  "dev@198.51.100.7's password:",
  "(dev@build-box) Password: ",
  "doas (dev@build-box) password: ",
  "Enter passphrase for key '/x': ",
  "Enter passphrase for key '/home/dev/.ssh/id_ed25519': ",
  "Enter passphrase (empty for no passphrase): ",
  "Enter same passphrase again: ",
  "Passphrase: ",
  "Password for 'https://git.example.com': ",
  "Password for 'https://dev@git.example.com:8443': ",
  "Enter password: ",
  "Enter host password for user 'dev':",
  "Password for user postgres: ",
  "New password: ",
  "Retype new password: ",
  "(current) UNIX password: ",
  "Verification code: ",
  "Enter PEM pass phrase:",
  "Passcode or option (1-3): ",
  "Enter PIN for 'Signing key': ",
  "BECOME password: ",
  "[sudo: authenticate] Password: ",
];

const NOT_SECRET_PROMPTS = [
  "",
  "dev@build-box:~/src$ ",
  "Username for 'https://git.example.com': ",
  "Enter your name: ",
  "Password: hunter2",
  "Passwords do not match.",
  "Changing password for dev.",
  "Sorry, try again.",
  "Updating passwords database: ",
  "Waiting for the disk to spin: ",
  "password_max_age: ",
  "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
  "password: see the manual for details, then press Enter to go on with the installation: ",
  "error: wrong password: key 'a:b' rejected, next: ",
];

test("lines that ask for a secret are recognised", () => {
  assert.ok(SECRET_PROMPTS.length >= 20);
  for (const line of SECRET_PROMPTS) {
    assert.equal(isSecretPrompt(line), true, JSON.stringify(line));
  }
});

test("lines that do not ask for a secret are left alone", () => {
  assert.ok(NOT_SECRET_PROMPTS.length >= 10);
  for (const line of NOT_SECRET_PROMPTS) {
    assert.equal(isSecretPrompt(line), false, JSON.stringify(line));
  }
});

test("a secret prompt is read whatever its letter case and trailing blanks", () => {
  assert.equal(isSecretPrompt("PASSWORD:"), true);
  assert.equal(isSecretPrompt("enter pin:   "), true);
  assert.equal(isSecretPrompt("Password: "), true);
});

test("a secret prompt's colon is at most 40 characters after its word", () => {
  const after = (count: number) => `Password ${"x".repeat(count - 1)}:`;
  assert.equal(isSecretPrompt(after(40)), true);
  assert.equal(isSecretPrompt(after(41)), false);
  // What is quoted does not count: the prompt may name a long path or address.
  const quoted = `'${"p".repeat(200)}'`;
  assert.equal(isSecretPrompt(`Password for ${quoted} ${"x".repeat(34)}:`), true);
  assert.equal(isSecretPrompt(`Password for ${quoted} ${"x".repeat(35)}:`), false);
});

test("a hostile row cannot stall the check", () => {
  const started = Date.now();
  for (const filler of ["'", "\"", "' ", ":", "password "]) {
    assert.equal(typeof isSecretPrompt(`password ${filler.repeat(4000)} x`), "boolean");
    assert.equal(typeof isSecretPrompt(`password ${filler.repeat(4000)}:`), "boolean");
  }
  // Only the end of a row is read. Blanks that do not end the row would cost
  // the square of their number otherwise.
  assert.equal(isSecretPrompt(`password${" ".repeat(100_000)}x`), false);
  assert.ok(Date.now() - started < 1000, "each check is linear in the row length");
});

test("elapsed time reads as seconds, then minutes and seconds, then hours and minutes", () => {
  const second = 1000;
  const minute = 60 * second;
  const hour = 60 * minute;
  const table: Array<[number, string]> = [
    [0, "0s"],
    [999, "0s"],
    [8 * second, "8s"],
    [59 * second + 999, "59s"],
    [minute, "1m 00s"],
    [minute + 4 * second, "1m 04s"],
    [12 * minute + 34 * second, "12m 34s"],
    [59 * minute + 59 * second, "59m 59s"],
    [hour, "1h 00m"],
    [hour + 2 * minute + 59 * second, "1h 02m"],
    [26 * hour + 15 * minute, "26h 15m"],
  ];
  for (const [ms, want] of table) {
    assert.equal(formatElapsed(ms), want, `${ms} ms`);
  }
});

test("elapsed time never shows a negative or broken value", () => {
  assert.equal(formatElapsed(-5000), "0s");
  assert.equal(formatElapsed(Number.NaN), "0s");
  assert.equal(formatElapsed(Number.POSITIVE_INFINITY), "0s");
});

test("a path that fits is shown whole, with the home directory as ~ when it is known", () => {
  assert.equal(shortenPath("/home/dev/src/tethra/apps/ui", "/home/dev", 80), "~/src/tethra/apps/ui");
  assert.equal(shortenPath("/home/dev", "/home/dev", 80), "~");
  assert.equal(shortenPath("/home/dev/", "/home/dev", 80), "~");
  assert.equal(shortenPath("/home/dev/src", "/home/dev/", 80), "~/src");
  assert.equal(shortenPath("/srv/app", "/home/dev", 80), "/srv/app");
  assert.equal(shortenPath("/", undefined, 80), "/");
  assert.equal(shortenPath("", undefined, 80), "");
});

test("the home directory is never guessed", () => {
  assert.equal(shortenPath("/home/dev/src/tethra", undefined, 80), "/home/dev/src/tethra");
  assert.equal(shortenPath("/Users/dev/src", "", 80), "/Users/dev/src");
  // A directory whose name merely starts like the home directory is not inside it.
  assert.equal(shortenPath("/home/developer/src", "/home/dev", 80), "/home/developer/src");
  // Home at the root would turn every path into ~.
  assert.equal(shortenPath("/srv/app", "/", 80), "/srv/app");
});

test("a path that does not fit loses whole leading segments, so its end stays readable", () => {
  const path = "/home/dev/src/tethra/apps/ui";
  assert.equal(shortenPath(path, "/home/dev", 20), "~/src/tethra/apps/ui");
  assert.equal(shortenPath(path, "/home/dev", 19), "…/tethra/apps/ui");
  assert.equal(shortenPath(path, "/home/dev", 16), "…/tethra/apps/ui");
  assert.equal(shortenPath(path, "/home/dev", 15), "…/apps/ui");
  assert.equal(shortenPath(path, "/home/dev", 9), "…/apps/ui");
  assert.equal(shortenPath(path, "/home/dev", 8), "…/ui");
  assert.equal(shortenPath(path, undefined, 20), "…/src/tethra/apps/ui");
  assert.equal(shortenPath("/var/log/nginx", undefined, 12), "…/log/nginx");
});

test("the last segment is always kept, however small the room", () => {
  assert.equal(shortenPath("/home/dev/src/tethra/apps/ui", "/home/dev", 1), "…/ui");
  assert.equal(shortenPath("/home/dev/src/tethra/apps/ui", "/home/dev", 0), "…/ui");
  assert.equal(shortenPath("/home/dev/src/tethra/apps/ui", "/home/dev", Number.NaN), "…/ui");
  assert.equal(shortenPath("/a/very-long-directory-name", undefined, 5), "…/very-long-directory-name");
  // Nothing to drop: one segment is shown as it is.
  assert.equal(shortenPath("/usr", undefined, 2), "/usr");
  assert.equal(shortenPath("~", undefined, 0), "~");
});

test("path lengths are counted in characters, not in UTF-16 units", () => {
  // Six characters after the marker; each emoji is two UTF-16 units.
  assert.equal(shortenPath("/data/😀😀/ab", undefined, 7), "…/😀😀/ab");
  assert.equal(shortenPath("/data/😀😀/ab", undefined, 6), "…/ab");
});

test("a long name is cut in the middle and keeps both ends", () => {
  assert.equal(middleTruncate("main", 32), "main");
  const exact = "a".repeat(32);
  assert.equal(middleTruncate(exact, 32), exact);
  const long = "feature/terminal-parity/input-panel-chrome-and-states";
  const cut = middleTruncate(long, 32);
  assert.equal(cut, "feature/terminal…rome-and-states");
  assert.equal(Array.from(cut).length, 32);
  assert.ok(long.startsWith(cut.split("…")[0]));
  assert.ok(long.endsWith(cut.split("…")[1]));
});

test("cutting a name never splits a character", () => {
  const name = "😀".repeat(40);
  const cut = middleTruncate(name, 9);
  assert.equal(cut, `${"😀".repeat(4)}…${"😀".repeat(4)}`);
  assert.equal(middleTruncate("abcdef", 1), "…");
  assert.equal(middleTruncate("abcdef", 2), "a…");
});
