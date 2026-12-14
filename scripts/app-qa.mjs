#!/usr/bin/env node
// Checks of the real app: a local terminal from its first prompt to `exit`, with
// the real shell, the real IPC and the real WebKit.
//
//   node scripts/app-qa.mjs             start the app unseen, check it, stop it
//   node scripts/app-qa.mjs --final     and take what the app cannot do yet for a failure
//   node scripts/app-qa.mjs --running   check the app that dev-app.mjs has up, and
//                                       close the tabs that are open in it
//
// One line for each check:
//   PASS
//   FAIL     with what was seen; a picture of the page is kept
//   MISSING  not available on this branch: the app says itself that it does not
//            do this yet. Never a pass; with --final it counts as a failure.
//
// A page that WebKit does not draw stands still, and checks of it would say
// nothing. So the frames are counted before and after, and too few of them
// fail the run.
//
// Exit code: 0 nothing failed; 1 something did; 2 usage or setup error.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { connectApp } from "./lib/running-app.mjs";
import { REPO } from "./lib/worktree.mjs";

const USAGE = "usage: node scripts/app-qa.mjs [--final] [--running]";
const OUT = path.join(REPO, "target", "dev", "app-qa");
const DEV_APP = path.join(REPO, "scripts", "dev-app.mjs");

const known = ["--final", "--running"];
const options = new Set(process.argv.slice(2));
for (const option of options) {
  if (!known.includes(option)) {
    console.error(`app-qa: unknown argument ${JSON.stringify(option)}\n\n${USAGE}`);
    process.exit(2);
  }
}

/** What a check throws when the app does not claim to do the thing. */
class Missing extends Error {}

// ------------------------------------------------------------- in the page

/** Runs in the page, in front of every check: what they have in common. */
function inPage() {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (what, test, ms = 10_000) => {
    for (const end = Date.now() + ms; ; await pause(25)) {
      const found = await test();
      if (found) return found;
      if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    }
  };
  // Every tab has a box; the one in front shows, and the others are inert.
  const box = () =>
    [...document.querySelectorAll("textarea[data-tethra-prompt-input]")].find(
      (box) => box.checkVisibility() && box.closest("[inert]") === null,
    );
  const rows = (id) => {
    const all = dev.snapshot(id, { scrollback: 1000 });
    const text = [...all.scrollback, ...all.viewport].map((row) => row.trimEnd());
    while (text.length > 0 && text.at(-1) === "") text.pop();
    return text;
  };
  const blocks = (id) => dev.chrome(id).blocks.filter((block) => block.id !== "active");
  const atPrompt = (id) => dev.blocks(id).state === "input" && /%$/.test(rows(id).at(-1) ?? "");
  /** Types a line into the input box and presses Enter. */
  const enter = async (id, line) => {
    await until("a prompt", () => atPrompt(id));
    await until("the input box to have the keys", () => document.activeElement === box());
    dev.type(line);
    await until(`the shell to show ${line}`, () => rows(id).join("").includes(line.trim()));
    dev.key("Enter");
  };
  /** The same, and waits for its block. */
  const run = async (id, line) => {
    const before = blocks(id).length;
    await enter(id, line);
    await until(`the block of ${line}`, () => blocks(id).length > before && atPrompt(id));
    return blocks(id).at(-1);
  };
  const question = () => document.querySelector("[role=dialog], [role=alertdialog]");
  /** How many pixels of a part of the page differ from its first one. */
  const inked = async ({ x, y, w, h }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${await dev.picture()}`;
    await image.decode();
    const scale = image.width / window.innerWidth;
    const canvas = new OffscreenCanvas(Math.round(w * scale), Math.round(h * scale));
    const context = canvas.getContext("2d");
    context.drawImage(image, -x * scale, -y * scale);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    for (let i = 4; i < data.length; i += 4) {
      if (Math.abs(data[i] - data[0]) + Math.abs(data[i + 1] - data[1]) + Math.abs(data[i + 2] - data[2]) > 60) count++;
    }
    return count;
  };
  return { pause, until, box, rows, blocks, atPrompt, enter, run, question, inked };
}

/**
 * Runs `check` in the page with what `inPage` gives and with `input`, which has
 * to be JSON. It is sent as text, so it sees nothing of this file.
 */
const onPage = (app, check, input = {}) =>
  app.eval(`const page = (${inPage})();\nreturn (${check})(page, ${JSON.stringify(input)});`);

/**
 * The same while the app has two windows: in the first one, or in the other.
 * Their pages ask for work in turn, so it is given until the right one has it.
 */
async function inWindow(app, which, check, input = {}) {
  const here = `window.__TAURI_INTERNALS__.metadata.currentWebview.label === "main"`;
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    const answer = await app.eval(`if (${here} !== ${which === "first"}) return null;
      const page = (${inPage})();\nreturn [await (${check})(page, ${JSON.stringify(input)})];`);
    if (answer) return answer[0];
  }
  throw new Error(`the ${which} window does not answer`);
}

/** Closes every window but the first, as a person does or, when it has to go, at once. */
const closeWindows = (app, how) =>
  app.eval(`const { invoke } = window.__TAURI_INTERNALS__;
    const others = (await invoke("plugin:window|get_all_windows")).filter((label) => label !== "main");
    // Not awaited: the page may be the one that goes.
    setTimeout(() => others.forEach((label) => invoke("plugin:window|${how}", { label })), 50);
    return others.length;`);

function expect(what, seen, expected) {
  const [a, b] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${what}: expected ${b}, saw ${a}`);
}

// -------------------------------------------------------------- the checks

/** The one tab that the checks use one after the other. */
let tab;

/** Opens a local terminal from the overview; resolves to its session at the first prompt. */
const openTab = (app) =>
  onPage(app, async ({ until, atPrompt, box }) => {
    const before = dev.sessions();
    dev.clickText("Local terminal");
    const id = await until("a new session", () => dev.sessions().find((session) => !before.includes(session)));
    await until("its prompt", () => atPrompt(id));
    await until("the input box to have the keys", () => document.activeElement === box());
    return id;
  });

/** Closes every tab, whatever state it is in, so that the overview shows. */
const closeTabs = (app) =>
  onPage(app, async ({ until, question, pause }) => {
    const closed = async () => {
      if (dev.sessions().length === 0) return dev.layout().terminal === null;
      const asked = question();
      const answer = [...(asked?.querySelectorAll("button") ?? [])].find((button) => /^close/i.test(button.innerText));
      // One after the other: each may ask whether to end what runs in it.
      (answer ?? (asked ? null : document.querySelector('aside button[aria-label^="Close "]')))?.click();
      await pause(100);
      return false;
    };
    // A shell that has nothing to do is kept for ten seconds: "Reopen" may bring it back.
    await until("the overview without a tab", closed, 20_000);
  });

const CHECKS = [
  [
    "the app starts and unlocks its own vault",
    async (app) => {
      const seen = await onPage(app, async () => ({
        vault: await dev.vault(),
        gate: document.querySelector("input[type=password]") !== null,
      }));
      expect("the vault", seen, { vault: { exists: true, unlocked: true, recoveryAvailable: false }, gate: false });
    },
  ],
  [
    "a local zsh opens and draws its first prompt",
    async (app) => {
      tab = await openTab(app);
      const seen = await onPage(
        app,
        async ({ rows, inked }, { id }) => {
          const screen = dev.layout().xtermScreen;
          const row = { x: screen.x, y: screen.y, w: screen.w, h: screen.h / dev.snapshot(id).rows };
          return { rows: rows(id), drawn: (await inked(row)) > 50, below: await inked({ ...row, y: row.y + 10 * row.h }) };
        },
        { id: tab },
      );
      expect("the screen", seen.rows, ["~ %"]);
      expect("the prompt is drawn", seen.drawn, true);
      expect("ink in an empty row", seen.below, 0);
    },
  ],
  [
    "a command gets a block with its exit status and its output",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ run }, { id, line }) => {
          const block = await run(id, line);
          return { status: block.status, exit: block.exitCode, output: dev.blockText(id, block.id, "output")?.text };
        },
        { id: tab, line: "echo 'two  spaces'; printf 'a\\tb\\n'" },
      );
      expect("the block", seen, { status: "ok", exit: 0, output: "two  spaces\na       b" });
    },
  ],
  [
    "and the exact text of the command",
    async (app) => {
      const signs = "~!@#$%^&*()_+-={}[]\\:;<>?,./|`";
      const line = `printf  '%s\\n' "a  b"  '${signs}' | cat`;
      const seen = await onPage(
        app,
        async ({ run }, { id, line }) => {
          const block = await run(id, line);
          return { verified: block.verified, command: block.commandText, output: dev.blockText(id, block.id, "output")?.text };
        },
        { id: tab, line },
      );
      expect("what the shell got", seen.output, `a  b\n${signs}`);
      if (!seen.verified) throw new Missing("the session is not verified, so no command text is shown");
      expect("the command", seen.command, line);
    },
  ],
  [
    "a command that fails is marked as failed",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ run, until }, { id }) => {
          const block = await run(id, "sh -c 'echo no >&2; exit 7'");
          const shown = await until("the exit status on the screen", () =>
            dev.snapshot(id).overlay.some((item) => item.text.includes("exit 7")),
          );
          return { status: block.status, exit: block.exitCode, output: dev.blockText(id, block.id, "output")?.text, shown };
        },
        { id: tab },
      );
      expect("the block", seen, { status: "failed", exit: 7, output: "no", shown: true });
    },
  ],
  [
    "vim has the screen to itself, and leaves it as it was",
    async (app) => {
      const text = `it's "here": (1 + 2) * 3 = 9!`;
      const note = path.join(app.root, "home", "note.txt");
      rmSync(note, { force: true }); // of an earlier run on this app
      const seen = await onPage(
        app,
        async ({ rows, enter, until, atPrompt, box, pause }, { id, text }) => {
          const before = rows(id);
          const count = dev.blocks(id).finished;
          await enter(id, "vim -u NONE -n note.txt");
          await until("vim", () => dev.snapshot(id).bufferType === "alternate" && dev.screenApp(id));
          await until("the box to go", () => dev.layout().promptPanel === null);
          const inside = { overlay: dev.snapshot(id).overlay.length };
          await until("the terminal to have the keys", () => document.activeElement?.classList.contains("xterm-helper-textarea"));
          await until("the file name", () => rows(id).at(-1)?.includes("note.txt"));
          dev.type(`i${text}`);
          await until("what was typed", () => dev.snapshot(id).viewport[0].trimEnd() === text);
          dev.key("Escape");
          await pause(1100); // Vim takes keys that follow Esc at once for one key.
          dev.type(":wq");
          dev.key("Enter");
          await until("the prompt", () => dev.snapshot(id).bufferType === "normal" && atPrompt(id));
          await until("the box to come back with the keys", () => document.activeElement === box());
          await until("vim's block", () => dev.blocks(id).finished > count);
          return { before, inside, after: rows(id), screenApp: dev.screenApp(id), overlay: dev.snapshot(id).overlay.length > 0 };
        },
        { id: tab, text },
      );
      expect("chrome over vim", seen.inside, { overlay: 0 });
      // The empty row is the one that stands between any two commands.
      expect("the screen after vim", seen.after, [...seen.before.slice(0, -1), "~ % vim -u NONE -n note.txt", "", "~ %"]);
      expect("the state after vim", [seen.screenApp, seen.overlay], [false, true]);
      expect("the file", readFileSync(note, "utf8"), `${text}\n`);
    },
  ],
  [
    "a command of several lines is changed in the box, and Escape takes no letter",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ blocks, until, atPrompt, box }, { id }) => {
          await until("a prompt", () => atPrompt(id) && document.activeElement === box());
          const before = blocks(id).length;
          const shows = (text) => until(`the box to show ${text}`, () => box().value === text);
          dev.key("Escape");
          dev.type("echo one");
          dev.key("Enter", { shiftKey: true });
          dev.type("echo tw");
          await shows("echo one\necho tw");
          dev.key("ArrowUp");
          dev.key("ArrowRight", { metaKey: true });
          dev.type("!");
          dev.key("ArrowDown");
          dev.key("ArrowRight", { metaKey: true });
          dev.type("o");
          await shows("echo one!\necho two");
          dev.key("Enter");
          await until("the block", () => blocks(id).length > before && atPrompt(id));
          const block = blocks(id).at(-1);
          const output = dev.blockText(id, block.id, "output")?.text;
          // It goes on, and is given up.
          dev.type("echo 'open");
          await shows("echo 'open");
          dev.key("Enter");
          const waits = () => /waits for the rest/.test(box()?.closest(".tin-panel").innerText ?? "");
          await until("the box to say that the shell waits for the rest", waits);
          dev.key("c", { ctrlKey: true });
          await until("a new prompt", () => atPrompt(id) && !waits());
          return { exit: block.exitCode, output };
        },
        { id: tab },
      );
      expect("what ran", seen, { exit: 0, output: "one!\ntwo" });
    },
  ],
  [
    "a paste of two lines never runs unasked",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ run, rows, blocks, until, question, pause, atPrompt, box }, { id }) => {
          const paste = "echo one\necho two\n";
          const seen = {};
          // This shell takes a paste as one block: it stands there and waits.
          let before = blocks(id).length;
          dev.paste(paste);
          await until("the pasted lines", () => rows(id).at(-1) === "echo two");
          await pause(300);
          seen.held = { asked: question() !== null, ran: blocks(id).length - before };
          dev.key("c", { ctrlKey: true });
          await until("a new prompt", () => atPrompt(id) && rows(id).at(-1) === "~ %");
          // This one would run each line as it comes.
          await run(id, "unset zle_bracketed_paste");
          before = rows(id);
          dev.paste(paste);
          const dialog = await until("the question", question);
          seen.question = dialog.innerText;
          seen.meanwhile = JSON.stringify(rows(id)) === JSON.stringify(before);
          dev.key("Escape");
          await until("the question to go", () => question() === null);
          await pause(300);
          seen.refused = JSON.stringify(rows(id)) === JSON.stringify(before);
          await until("the input box to have the keys", () => document.activeElement === box());
          return seen;
        },
        { id: tab },
      );
      expect("a paste at a prompt that holds it", seen.held, { asked: false, ran: 0 });
      if (!/echo one/.test(seen.question) || !/echo two/.test(seen.question)) {
        throw new Error(`the question does not show both lines: ${JSON.stringify(seen.question)}`);
      }
      expect("nothing is written before the answer, nor after a no", [seen.meanwhile, seen.refused], [true, true]);
    },
  ],
  [
    "Cmd+click on a web address opens it",
    async (app) => {
      // The app starts the program `open`. Here that is a file of the profile
      // which writes its argument down, and no browser.
      const file = path.join(app.root, "opened");
      const opened = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
      const address = "https://example.com/a?b=1&c=$(x)";
      const before = opened();
      const click = (metaKey) =>
        onPage(
          app,
          async ({ rows, pause }, { id, metaKey }) => {
            const row = dev.snapshot(id).viewport.findLastIndex((text) => text.startsWith("see https://"));
            await dev.clickCell(id, 10, row, { metaKey });
            await pause(700);
            return { row, rows: rows(id), question: document.querySelector("[role=dialog]")?.innerText };
          },
          { id: tab, metaKey },
        );
      const able = await onPage(
        app,
        async ({ run }, { id, address }) => {
          await run(id, `echo 'see ${address} now'`);
          return dev.caps().linkOpen;
        },
        { id: tab, address },
      );
      const plain = await click(false);
      expect("a click without Cmd", opened(), before);
      const withCmd = await click(true);
      if (!able) {
        expect("an app without links opened", opened(), before);
        throw new Missing("the app does not open links yet");
      }
      expect("what was opened", opened(), `${before}${address}\n`);
      expect("the screen after the clicks", withCmd.rows, plain.rows);
    },
  ],
  [
    "Cmd+click on a file path opens it as text, and shows a folder",
    async (app) => {
      // `open` is the same file of the profile. The home of the app has no editor.
      const file = path.join(app.root, "opened");
      const opened = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
      const home = realpathSync(path.join(app.root, "home"));
      const script = path.join(home, "qa files", "run me.command");
      mkdirSync(path.join(home, "qa files", "Some.app"), { recursive: true });
      writeFileSync(script, "#!/bin/sh\ntouch ran\n", { mode: 0o755 });
      const before = opened();
      const click = (text, metaKey) =>
        onPage(
          app,
          async ({ pause }, { id, text, metaKey }) => {
            const lines = dev.snapshot(id).viewport;
            const row = lines.findLastIndex((line) => line.includes(text) && !line.includes("echo"));
            await dev.clickCell(id, lines[row].indexOf(text) + 1, row, { metaKey });
            await pause(700);
          },
          { id: tab, text, metaKey },
        );
      await onPage(app, ({ run }, { id }) => run(id, `echo '"qa files/run me.command":3: here'; echo 'qa\\ files/Some.app'`), { id: tab });
      await click("run me", false);
      expect("a click without Cmd", opened(), before);
      await click("run me", true);
      expect("what was opened", opened(), `${before}-t\n${script}\n`);
      await click("Some.app", true);
      expect("what was shown", opened(), `${before}-t\n${script}\n-R\n${path.join(home, "qa files", "Some.app")}\n`);
    },
  ],
  [
    "only the tab in front has the keys",
    async (app) => {
      const overview = () => app.eval(`document.querySelector('button[aria-label="Home"]').click()`);
      await overview();
      const second = await openTab(app);
      const seen = await onPage(
        app,
        async ({ rows, until, box }, { first, second }) => {
          const last = () => [first, second].map((id) => rows(id).at(-1).replace(/^.*% ?/, ""));
          const typed = async (text, at) => {
            dev.type(text);
            await until(`the shell to show ${text}`, () => last()[at] === text);
            const seen = last();
            dev.key("c", { ctrlKey: true });
            await until("an empty line", () => last()[at] === "");
            return seen;
          };
          const inFront = await typed("echo second", 1);
          // Nothing but a click or a key of the app may lead to the other one.
          const behind = [...document.querySelectorAll("textarea, button, a, input, [tabindex]")].filter((e) => e.closest("[inert]"));
          const reached = behind.filter((e) => (e.focus(), document.activeElement === e)).length;
          dev.key("1", { metaKey: true });
          await until("the first tab's box to have the keys", () => document.activeElement === box());
          const back = await typed("echo first", 0);
          return { inFront, behind: behind.length > 0, reached, back };
        },
        { first: tab, second },
      );
      expect("what was typed, and where", seen, {
        inFront: ["", "echo second"],
        behind: true,
        reached: 0,
        back: ["echo first", ""],
      });
      await onPage(
        app,
        async ({ until, enter }, { first, second }) => {
          dev.key("2", { metaKey: true });
          // A young tab, and the status is that of the Ctrl-C: the user left
          // the shell all the same.
          await enter(second, "exit");
          await until("the second tab to close", () => dev.sessions().length === 1);
          if (dev.layout().terminal === null) dev.clickText("Local");
          await until("the first tab", () => dev.layout().terminal !== null && dev.sessions()[0] === first);
        },
        { first: tab, second },
      );
    },
  ],
  [
    "lock and unlock bring the local tab back",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ rows, until, run, question }, { id }) => {
          const before = rows(id);
          const gate = () => document.querySelector("input[type=password]");
          await dev.lock();
          await until("the lock screen", gate);
          const locked = !(await dev.vault()).unlocked;
          await dev.unlock();
          await until("the lock screen to go", () => !gate());
          // The app comes back at the overview, or at the tabs: a setting says
          // where. From the overview the tab is one click away.
          if (dev.layout().terminal === null) dev.clickText("Local");
          await until("the terminal", () => dev.layout().terminal !== null);
          const same = JSON.stringify(rows(id)) === JSON.stringify(before);
          const block = await run(id, "echo back");
          return { locked, same, sessions: dev.sessions().length, question: question() !== null, output: dev.blockText(id, block.id, "output")?.text };
        },
        { id: tab },
      );
      expect("the tab after the unlock", seen, { locked: true, same: true, sessions: 1, question: false, output: "back" });
    },
  ],
  [
    "a tab moves to a window of its own while it prints, and back",
    async (app) => {
      const printed = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`);
      const shown = ({ rows }, { id }) => rows(id).filter((row) => /^row \d+$/.test(row));
      try {
        await onPage(
          app,
          async ({ run, enter, rows, until }, { id }) => {
            await run(id, "who=me");
            await enter(id, "for i in $(seq 300); do echo row $i; sleep 0.01; done");
            await until("some of the rows", () => rows(id).includes("row 40"));
            dev.key("k", { metaKey: true });
            const move = () => [...document.querySelectorAll("[cmdk-item]")].find((item) => /move tab to new window/i.test(item.innerText));
            (await until("the command that moves the tab", move)).click();
          },
          { id: tab },
        );
        const there = await inWindow(
          app,
          "other",
          async ({ until, atPrompt, run }, { id }) => {
            await until("the tab", () => dev.sessions().includes(id));
            await until("the last row", () => atPrompt(id));
            const block = await run(id, "echo still $who");
            // The page fills its window: no title bar of the system stands above the one of the app.
            const { scaleFactor, inner } = await (async () => {
              const ask = (what) => window.__TAURI_INTERNALS__.invoke(`plugin:window|${what}`, { label: window.__TAURI_INTERNALS__.metadata.currentWebview.label });
              return { scaleFactor: await ask("scale_factor"), inner: await ask("inner_size") };
            })();
            const { visible: _, ...presence } = await dev.presence();
            return { output: dev.blockText(id, block.id, "output")?.text, filled: innerHeight * scaleFactor === inner.height, presence };
          },
          { id: tab },
        );
        expect("in its own window", there, {
          output: "still me",
          filled: true,
          presence: { dockIcon: false, active: false, windowsInTheWay: 0 },
        });
        expect("the rows there", await inWindow(app, "other", shown, { id: tab }), printed);
        await closeWindows(app, "close");
        const back = await inWindow(
          app,
          "first",
          async ({ until, run }, { id }) => {
            await until("the tab to come back", () => dev.sessions().includes(id));
            if (dev.layout().terminal === null) dev.clickText("Local");
            await until("the terminal", () => dev.layout().terminal !== null);
            const block = await run(id, "echo $who again");
            return { output: dev.blockText(id, block.id, "output")?.text, sessions: dev.sessions().length };
          },
          { id: tab },
        );
        expect("back in the first window", back, { output: "me again", sessions: 1 });
        expect("the rows here", await onPage(app, shown, { id: tab }), printed);
      } finally {
        await closeWindows(app, "destroy");
      }
    },
  ],
  [
    "`exit` closes the tab",
    async (app) => {
      const seen = await onPage(
        app,
        async ({ enter, until, pause }, { id }) => {
          const able = dev.caps().closeTabOnExit;
          await enter(id, "exit");
          if (able) await until("the tab to close", () => !dev.sessions().includes(id));
          else await pause(1500);
          return { able, gone: !dev.sessions().includes(id), shown: dev.layout().terminal !== null };
        },
        { id: tab },
      );
      if (!seen.able && !seen.gone) throw new Missing("the app keeps the tab of a shell that has ended");
      expect("the tab", [seen.gone, seen.shown], [true, false]);
    },
  ],
  [
    "a first tab starts as wide as its window, whatever the last one was",
    async (app) => {
      // A shell that takes itself for wider leaves a "%" above its prompt.
      await onPage(app, () => localStorage.setItem("tethra.ptySize", '{"cols":300,"rows":90}'));
      const id = await openTab(app);
      expect("the screen", await onPage(app, ({ rows }, { id }) => rows(id), { id }), ["~ %"]);
      await closeTabs(app);
    },
  ],
  [
    "output that comes too fast for tmux has no holes",
    async (app) => {
      // The directories in which the app has its programs looked for.
      if (!["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].some((dir) => existsSync(path.join(dir, "tmux")))) {
        throw new Missing("there is no tmux on this Mac");
      }
      const count = 3000;
      writeFileSync(path.join(OUT, "burst.txt"), Array.from({ length: count }, (_, row) => `row ${row + 1}\n`).join(""));
      // A project's tab runs in tmux. The overview reads the projects once, and
      // shows them only beside a host.
      const name = "app-qa burst";
      const made = await onPage(
        app,
        async (_page, { name, at }) => {
          const { invoke } = window.__TAURI_INTERNALS__;
          const host = { label: name, hostname: "127.0.0.1", port: 9, username: "nobody", identityId: null };
          const hostId = (await invoke("create_host", { host })).id;
          const projectId = (await invoke("create_project", { project: { name, location: { kind: "local", path: at } } })).id;
          setTimeout(() => location.reload(), 100);
          return { hostId, projectId };
        },
        { name, at: OUT },
      );
      try {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const seen = await onPage(
          app,
          async ({ until, pause }, { name, count }) => {
            const card = () =>
              [...document.querySelectorAll("[role=button], button")].find(
                (one) => one.checkVisibility() && one.innerText.startsWith(name) && !one.innerText.includes("127.0.0.1"),
              );
            (await until("the project", card)).click();
            const id = await until("its session", () => dev.sessions()[0]);
            const all = () => {
              const { scrollback, viewport } = dev.snapshot(id, { scrollback: 2 * count });
              return [...scrollback, ...viewport].map((row) => row.trimEnd()).filter((row) => row !== "");
            };
            await until("its prompt", () => /[%$]$/.test(all().at(-1) ?? ""));
            // The prompt box goes and comes while the project starts. Output in
            // the middle of that can lose rows (NEXT.md): nobody types as early.
            for (let [rows, since] = [0, Date.now()]; Date.now() - since < 700; await pause(50)) {
              if (rows !== dev.term(id).rows) [rows, since] = [dev.term(id).rows, Date.now()];
            }
            dev.term(id).input("cat burst.txt\r", true);
            await until("the last row", () => all().includes(`row ${count}`));
            // The rows are asked for once the output is calm.
            const rows = () => all().filter((row) => row.startsWith("row "));
            await until("the rows", () => rows().length >= count, 4000).catch(() => undefined);
            const found = rows();
            dev.term(id).input("exit\r", true);
            await pause(500);
            // A closed tab can be brought back for ten seconds.
            document.querySelector('aside button[aria-label^="Close "]')?.click();
            await until("the tab to be gone", () => dev.sessions().length === 0, 15_000);
            return { rows: found.length, wrong: found.findIndex((row, at) => row !== `row ${at + 1}`) };
          },
          { name, count },
        );
        expect("the rows, and the first one that is out of order", seen, { rows: count, wrong: -1 });
      } finally {
        await onPage(
          app,
          async (_page, { hostId, projectId }) => {
            const { invoke } = window.__TAURI_INTERNALS__;
            await invoke("delete_project", { id: projectId });
            await invoke("delete_host", { id: hostId });
          },
          made,
        );
      }
    },
  ],
];

// ------------------------------------------------------------------ running

const devApp = (command) => spawnSync(process.execPath, [DEV_APP, command], { stdio: ["ignore", "inherit", "inherit"] }).status;

/** That the page is drawn, so that what it shows counts, and out of everybody's way. */
async function ready(app) {
  const { visibility, perSecond } = await app.eval("return dev.frames()");
  if (visibility !== "visible" || perSecond < 20) {
    throw new Error(`WebKit does not draw the page (${visibility}, ${perSecond} frames a second), so nothing it shows counts`);
  }
  const { visible, ...seen } = await app.eval("return dev.presence()");
  if (!visible) expect("what can be seen of the app", seen, { dockIcon: false, active: false, windowsInTheWay: 0 });
}

async function main() {
  const app = connectApp();
  mkdirSync(OUT, { recursive: true });
  await ready(app);
  await closeTabs(app);
  const count = { PASS: 0, FAIL: 0, MISSING: 0 };
  for (const [index, [name, check]] of CHECKS.entries()) {
    let result = "PASS";
    let detail = "";
    try {
      await check(app);
    } catch (error) {
      result = error instanceof Missing ? "MISSING" : "FAIL";
      detail = `\n         ${error.message.split("\n").slice(0, 2).join("\n         ")}`;
      if (result === "FAIL") {
        const file = path.join(OUT, `${index + 1}.png`);
        await app.picture().then(
          (png) => {
            writeFileSync(file, png);
            detail += `\n         ${file}`;
          },
          () => undefined,
        );
      }
    }
    count[result] += 1;
    console.log(`${result.padEnd(8)} ${name}${detail}`);
    if (result !== "FAIL" || index + 1 === CHECKS.length) continue;
    try {
      await closeTabs(app);
      tab = await openTab(app);
    } catch (error) {
      console.log(`         and no other tab to go on with: ${error.message.split("\n")[0]}`);
      break;
    }
  }
  await ready(app);
  const left = CHECKS.length - count.PASS - count.FAIL - count.MISSING;
  console.log(
    `app-qa: ${count.PASS} passed, ${count.FAIL} failed, ${count.MISSING} not available on this branch` +
      (left > 0 ? `, ${left} not run` : ""),
  );
  return count.FAIL > 0 || left > 0 || (options.has("--final") && count.MISSING > 0) ? 1 : 0;
}

let code = 2;
const ours = !options.has("--running");
// The app is no child of this process, and would stay up without it.
for (const [signal, number] of [["SIGINT", 2], ["SIGTERM", 15]]) {
  process.once(signal, () => {
    if (ours) devApp("down");
    process.exit(128 + number);
  });
}
try {
  // `up` cleans up after itself, and does not touch an app that is up already.
  if (ours && devApp("up") !== 0) process.exit(2);
  code = await main();
} catch (error) {
  console.error(`app-qa: ${error.message}`);
} finally {
  if (ours && devApp("down") !== 0) code ||= 1;
}
process.exit(code);
