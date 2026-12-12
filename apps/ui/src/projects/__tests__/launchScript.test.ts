// The script a project tab types to start its agent in the hidden tmux
// (../launch.ts). It is run for real here, by each shell this machine has,
// with a shell function in place of every program it looks for. Functions win
// over PATH, so whatever is installed, no tmux, zellij or brew is ever
// started.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { AgentSpecDto } from "../../lib/ipc";
import { RESET_AFTER_TUI, WIPE_SCREEN, muxSessionName, projectLaunchScript } from "../launch";
import { TETHRA_TMUX_CONF, TETHRA_TMUX_SOCKET } from "../tmuxConf";

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/dash"].filter((shell) => existsSync(shell));

const PROJECT = "0f8fad5b-d9cb-469f-a165-70867728950e";

/**
 * macOS holds back this much typed text. It is the most one line can have
 * while a shell starts, and text further back than this behind a line end can
 * be damaged by bash.
 */
const TYPED_AHEAD = 1022;

const AGENT: AgentSpecDto = {
  id: "agent",
  name: "Agent",
  command: "agent",
  // One that needs quotes, and last a word that means something to a shell.
  args: ["--resume", "two words", "then"],
  persistent: true,
  docsUrl: null,
  status: "active",
  successor: null,
  byokEnv: [],
  supportsOpenaiCompat: false,
  installMacos: null,
  installLinux: null,
  installWindows: null,
  installDefault: null,
};

/**
 * One line of $LOG for each call, its words separated by `|`. tmux also keeps
 * the configuration file it is given as it is at that moment, and what
 * answers for the agent keeps the key it was given.
 */
const STAND_INS = `
command() {
  [ "$1" = -v ] || return 1
  case " $HAVE " in *" $2 "*) return 0 ;; esac
  return 1
}
note() {
  printf '%s' "$1" >> "$LOG"
  shift
  printf '|%s' "$@" >> "$LOG"
  echo >> "$LOG"
}
key() { /bin/sh -c 'printf %s "$TEST_KEY"' > "$SEEN/key"; }
tmux() { note tmux "$@"; cat "$4" > "$SEEN/started"; key; }
zellij() { note zellij "$@"; pwd > "$SEEN/directory"; key; }
agent() { note agent "$@"; pwd > "$SEEN/directory"; key; }
brew() { note brew "$@"; HAVE="$HAVE tmux"; }
`;

interface Setup {
  shell: string;
  remote?: boolean;
  /** The programs that are there. */
  have: string;
  /** The text of the key file; `null` for a file that is gone. */
  keys?: string | null;
  /** The name of the project's directory. */
  name?: string;
}

interface Run {
  /** The calls in order. The configuration file's path reads `CONF`. */
  calls: string[];
  /** The project's directory. */
  directory: string;
  stdout: string;
  stderr: string;
  /** What a stand-in kept under this name. */
  seen: (name: string) => string | undefined;
  /** The files left in the temporary directory. */
  left: string[];
}

/** Runs the script of a project tab. */
function launch(t: TestContext, setup: Setup): Run {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tethra-launch-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, setup.name ?? "it's a $HOME project");
  const seen = path.join(root, "seen");
  const temporary = path.join(root, "tmp");
  for (const made of [directory, seen, temporary]) mkdirSync(made);
  const log = path.join(root, "log");
  writeFileSync(log, "");
  const keyFile = path.join(temporary, "key file");
  if (typeof setup.keys === "string") writeFileSync(keyFile, setup.keys);

  const script = projectLaunchScript({
    projectId: PROJECT,
    path: directory,
    agent: AGENT,
    remote: setup.remote ?? false,
    byokEnvPath: setup.keys === undefined ? undefined : keyFile,
  });
  const file = path.join(root, "script");
  writeFileSync(file, STAND_INS + script);
  const result = spawnSync(setup.shell, [file], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      TMPDIR: temporary,
      HAVE: setup.have,
      LOG: log,
      SEEN: seen,
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `exit status; stderr: ${result.stderr}`);
  const conf = /[^|\n]*\/tethra-tmux\.[^|\n]*/g;
  const calls = readFileSync(log, "utf8");
  for (const given of calls.match(conf) ?? []) {
    assert.equal(path.dirname(given), temporary, "the configuration file is in the temporary directory");
  }
  return {
    calls: calls.replace(conf, "CONF").split("\n").slice(0, -1),
    directory,
    stdout: result.stdout,
    stderr: result.stderr,
    seen: (name) => {
      const kept = path.join(seen, name);
      return existsSync(kept) ? readFileSync(kept, "utf8") : undefined;
    },
    left: readdirSync(temporary),
  };
}

const attach = (directory: string) =>
  `tmux|-L|${TETHRA_TMUX_SOCKET}|-f|CONF|new-session|-A|-s|${muxSessionName(PROJECT)}|-c|${directory}|--|agent|--resume|two words|then`;

const text = (lines: string[]) => lines.map((line) => `${line}\n`).join("");

/** The bytes the wipe and the reset print, with nothing between them. */
function wipeAndReset(): string {
  return spawnSync("/bin/sh", ["-c", `${WIPE_SCREEN}; ${RESET_AFTER_TUI}`], { encoding: "utf8" }).stdout;
}

for (const shell of SHELLS) {
  for (const remote of [false, true]) {
    const where = remote ? "on a host" : "on this machine";

    test(`${shell} ${where}: the agent starts in tmux, which gets its settings`, (t) => {
      const run = launch(t, { shell, remote, have: "tmux zellij brew" });
      assert.deepEqual(run.calls, [attach(run.directory)]);
      assert.equal(run.seen("started"), text(TETHRA_TMUX_CONF));
      assert.deepEqual(run.left, [], "nothing is left in the temporary directory");
      // Wiped before anything else can print, reset after everything else.
      assert.equal(run.stdout, wipeAndReset());
      assert.equal(run.stderr, "");
    });
  }

  test(`${shell}: without tmux the agent runs in zellij, and without either on its own`, (t) => {
    const zellij = launch(t, { shell, have: "zellij" });
    assert.deepEqual(zellij.calls, [`zellij|attach|-c|${muxSessionName(PROJECT)}|--|agent|--resume|two words|then`]);
    assert.equal(zellij.seen("directory"), `${zellij.directory}\n`);
    assert.equal(zellij.stdout, wipeAndReset());

    const alone = launch(t, { shell, have: "brew" });
    assert.deepEqual(alone.calls, ["agent|--resume|two words|then"]);
    assert.equal(alone.seen("directory"), `${alone.directory}\n`);
    assert.equal(alone.stdout, wipeAndReset());
    assert.match(alone.stderr, /no tmux\/zellij/);
  });

  test(`${shell}: a path arrives as it is, whatever is in it`, (t) => {
    const name = "d\u00e9j\u00e0 \u65e5\u672c 100% `it's` \\101\t!x";
    const tmux = launch(t, { shell, have: "tmux", name });
    assert.equal(path.basename(tmux.directory), name);
    assert.deepEqual(tmux.calls, [attach(tmux.directory)]);
    const alone = launch(t, { shell, have: "", name });
    assert.equal(alone.seen("directory"), `${alone.directory}\n`);
  });

  test(`${shell}: a host without a multiplexer gets tmux from Homebrew if it has that`, (t) => {
    const run = launch(t, { shell, remote: true, have: "brew" });
    assert.deepEqual(run.calls, ["brew|install|tmux", attach(run.directory)]);
    const without = launch(t, { shell, remote: true, have: "" });
    assert.deepEqual(without.calls, ["agent|--resume|two words|then"]);
  });

  test(`${shell}: the agent gets the keys, and their file is gone`, (t) => {
    const run = launch(t, { shell, have: "tmux", keys: "TEST_KEY='a b'\n" });
    assert.deepEqual(run.calls, [attach(run.directory)]);
    assert.equal(run.seen("key"), "a b");
    assert.deepEqual(run.left, []);
  });

  test(`${shell}: a key file that is not there does not stop the launch`, (t) => {
    const run = launch(t, { shell, have: "tmux", keys: null });
    assert.deepEqual(run.calls, [attach(run.directory)]);
  });
}

test("the script arrives whole although it is typed", () => {
  const directories = [
    "/work/app",
    `/Users/someone/Documents/Code/${"a-rather-long-directory-name/".repeat(4)}app`,
    `/Users/someone/Documents/${"\u65e5\u672c\u8a9e/".repeat(6)}app`,
  ];
  for (const remote of [false, true]) {
    for (const directory of directories) {
      for (const byokEnvPath of [undefined, `/var/folders/ab/${"c".repeat(30)}/T/tethra-byok-${PROJECT}.env`]) {
        const script = projectLaunchScript({ projectId: PROJECT, path: directory, agent: AGENT, remote, byokEnvPath });
        const which = JSON.stringify({ remote, directory, byokEnvPath });
        const bytes = new TextEncoder().encode(script);
        assert.equal(bytes[bytes.length - 1], 10, "the last line is entered too");
        const ends = [...bytes.keys()].filter((at) => bytes[at] === 10);
        for (const [i, end] of ends.entries()) {
          const length = end - (i === 0 ? 0 : ends[i - 1] + 1);
          assert.ok(length < TYPED_AHEAD, `a line of ${length} bytes: ${which}`);
        }
        // Text that is more than this behind a line end can be damaged.
        const exposed = ends.filter((end) => bytes.length - (end + 1) > TYPED_AHEAD);
        assert.ok(exposed.length <= 2, `${exposed.length} line ends with that much text behind them: ${which}`);
        // A line editor reads it. Without a UTF-8 locale bash takes the
        // bytes of any other character for editing keys; a tab completes;
        // `!` before anything but a space recalls a line of the history.
        assert.ok(/^[\n -~]*$/.test(script), `only plain characters: ${which}`);
        assert.ok(!/![^ ]/.test(script), `no history expansion: ${which}`);
      }
    }
  }
});

test("an agent that needs no multiplexer is started by one plain line", () => {
  const plain = { projectId: PROJECT, path: "/work/it's app", remote: false };
  const start = "agent --resume 'two words' then\n";
  assert.equal(
    projectLaunchScript({ ...plain, agent: { ...AGENT, persistent: false } }),
    `cd '/work/it'\\''s app' && ${start}`,
  );
  assert.equal(projectLaunchScript({ ...plain, agent: AGENT, muxAvailable: false, cwdAlreadySet: true }), start);
  assert.equal(
    projectLaunchScript({ ...plain, agent: AGENT, platform: "windows" }),
    "agent --resume 'two words' then\r\n",
  );
});
