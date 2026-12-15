// programReplies.ts in the app's own terminal: what a program that asks about
// the terminal gets, and what never arrives at a prompt or in the app's tmux.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";

import { setSessionMultiplexed } from "../paste";
import { paletteColour } from "../programReplies";
import {
  createTerminal,
  disposeTerminal,
  resetTerminal,
  scheduleFlushBlockPhases,
  suppressTerminalUserInput,
  writeTerminal,
} from "../registry";
import { currentTheme, listThemes, setTheme } from "../theme";

const ESC = "\u001b";
const ST = `${ESC}\\`;
const ASK = {
  primary: `${ESC}[c`,
  secondary: `${ESC}[>c`,
  name: `${ESC}[>q`,
  red: `${ESC}]4;1;?\u0007`,
  text: `${ESC}]10;?${ST}`,
  background: `${ESC}]11;?\u0007`,
  cursor: `${ESC}]12;?${ST}`,
  scheme: `${ESC}[?996n`,
};
const { version } = JSON.parse(readFileSync("apps/ui/package.json", "utf8")) as { version: string };

const colour = (hex: string): string =>
  `rgb:${[1, 3, 5].map((at) => hex.slice(at, at + 2).repeat(2)).join("/")}`;
const theme = () => {
  const { def } = currentTheme();
  return {
    red: `${ESC}]4;1;${colour(def.ansi[1])}${ST}`,
    text: `${ESC}]10;${colour(def.foreground)}${ST}`,
    background: `${ESC}]11;${colour(def.background)}${ST}`,
    cursor: `${ESC}]12;${colour(def.cursor)}${ST}`,
    scheme: `${ESC}[?997;${def.appearance === "dark" ? 1 : 2}n`,
  };
};
const KIND = { primary: `${ESC}[?1;2c`, secondary: `${ESC}[>0;276;0c`, name: `${ESC}P>|Tethra(${version})${ST}` };

let opened = 0;
function bench(t: TestContext) {
  const id = `program-replies-${++opened}`;
  const sent: string[] = [];
  const { terminal } = createTerminal(id, {
    onInput: (data) => sent.push(new TextDecoder().decode(data)),
    onResize: () => undefined,
  });
  terminal.resize(100, 30);
  t.after(() => disposeTerminal(id));
  return {
    id,
    terminal,
    sent,
    print: (data: string) => writeTerminal(id, new TextEncoder().encode(data)),
    mark: (phase: "promptStart" | "outputStart" | "commandEnd") => scheduleFlushBlockPhases(id, { phase }),
    wait: (ms = 90) => new Promise<void>((done) => setTimeout(done, ms)),
  };
}

test("a running program hears what the terminal is and what its colours are, in one write", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(Object.values(ASK).join(""));
  await wait();
  const colours = theme();
  assert.deepEqual(sent, [
    KIND.primary + KIND.secondary + KIND.name +
      colours.red + colours.text + colours.background + colours.cursor + colours.scheme,
  ]);
  // The app's guard behind the lock screen knows the form of each of them
  // (session_cmds/reply.rs): a name has no blank in it.
  assert.match(KIND.name, /^\u001bP>\|[\w.()+-]+\u001b\\$/);
});

test("a question that arrives in pieces is one question", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  mark("outputStart");
  for (const char of `${ASK.background}${ASK.name}${ASK.primary}`) print(char);
  await wait();
  assert.deepEqual(sent, [theme().background + KIND.name + KIND.primary]);
});

test("the answer is the theme's, whatever a program has set", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(`${ESC}]11;rgb:dead/beef/cafe\u0007${ESC}]4;1;#123456\u0007${ESC}]10;#abcdef\u0007`);
  print(`${ESC}]10;?;?;?\u0007${ESC}]4;1;?;300;?;x;?;250;?;2;#000000;7\u0007`);
  await wait();
  const { text, background, cursor, red } = theme();
  assert.deepEqual(sent, [`${text}${background}${cursor}${red}${ESC}]4;250;rgb:bcbc/bcbc/bcbc${ST}`]);
  assert.deepEqual(
    [16, 21, 196, 231, 232, 255, 256, -1, 1.5].map((index) => paletteColour([], index)),
    [
      "rgb:0000/0000/0000", "rgb:0000/0000/ffff", "rgb:ffff/0000/0000", "rgb:ffff/ffff/ffff",
      "rgb:0808/0808/0808", "rgb:eeee/eeee/eeee", undefined, undefined, undefined,
    ],
  );
});

test("nothing arrives at a prompt", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  const all = `${Object.values(ASK).join("")}${ESC}P$qm${ST}`;
  // The program that asked has ended before the answer is due.
  mark("outputStart");
  print(all);
  mark("commandEnd");
  mark("promptStart");
  await wait();
  // Output at the prompt, from a job in the background.
  print(all);
  await wait();
  assert.deepEqual(sent, []);
});

test("where the cursor is hears the program that asked, or the shell at its prompt, and nobody else", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  // The place is the one at the question, whatever is printed until the answer.
  print(`one\r\ntwo${ESC}[6n${ESC}[?6n three\r\n`);
  await wait(10);
  assert.deepEqual(sent.splice(0), [], "it waits: the command can be over by now");
  await wait();
  assert.deepEqual(sent.splice(0), [`${ESC}[2;4R${ESC}[?2;4R`]);

  // `cat` of a file that has the question in it.
  print(`${ESC}[6n\r\n`);
  mark("commandEnd");
  mark("promptStart");
  await wait();
  assert.deepEqual(sent.splice(0), []);

  // The line editor asks, and waits for it.
  print(`$ ${ESC}[6n`);
  await wait(10);
  assert.deepEqual(sent.splice(0), [`${ESC}[4;3R`]);

  // tmux answers its programs itself, and would type this one.
  setSessionMultiplexed(id, true);
  t.after(() => setSessionMultiplexed(id, false));
  mark("outputStart");
  print(`${ESC}[6n`);
  await wait();
  assert.deepEqual(sent.splice(0), [`${ESC}[4;3R`], "no tmux has shown itself: it is a plain shell");
});

test("a file full of questions is no program that asks", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  mark("outputStart");
  // It goes by for longer than an answer is held.
  for (let part = 0; part < 4; part += 1) {
    print(`a line of text ${ASK.background}${ASK.primary}\r\n`.repeat(250));
    await wait(25);
  }
  mark("commandEnd");
  mark("promptStart");
  await wait();
  assert.deepEqual(sent, []);
  // The same without a line end.
  mark("outputStart");
  print(ASK.background);
  print("no end ".repeat(1000));
  await wait();
  assert.deepEqual(sent, []);
});

test("a thousand questions get a thousand answers, and what is typed meanwhile stays whole", async (t) => {
  const { terminal, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(ASK.primary.repeat(1000));
  await wait(10);
  terminal.input("x");
  await wait();
  assert.deepEqual(sent, ["x", KIND.primary.repeat(1000)]);
});

test("a setting that is asked for waits as the rest does", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(`${ESC}P$qm${ST}`);
  await wait(10);
  assert.deepEqual(sent, []);
  await wait();
  assert.deepEqual(sent, [`${ESC}P1$r0m${ST}`]);
});

test("nothing is sent while the app types a command for the user", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  suppressTerminalUserInput(id, 300);
  print(Object.values(ASK).join(""));
  await wait();
  assert.deepEqual(sent, []);
  await wait(250);
});

test("the app's tmux hears of colours at once, also at a prompt, and never what would be typed", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  setSessionMultiplexed(id, true);
  const { scheme, text, background, red } = theme();
  // At the start, and when the connection is another one. The shell in the
  // pane may be anywhere.
  const attached = `${ASK.scheme}${ASK.primary}${ASK.secondary}${ASK.name}${ASK.text}${ASK.background}${ASK.cursor}`;
  print(attached);
  await wait(10);
  assert.deepEqual(sent.splice(0).sort(), [scheme, text, background].sort());
  mark("promptStart");
  print(attached);
  await wait(10);
  assert.deepEqual(sent.splice(0), [scheme, text, background]);
  await wait();
  assert.deepEqual(sent, []);
  // What it hands on for a program is an answer for that program.
  print(ASK.red);
  mark("outputStart");
  print(ASK.red);
  await wait();
  assert.deepEqual(sent, [red]);
});

test("a host without tmux has a plain shell in the same tab", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  setSessionMultiplexed(id, true);
  const all = Object.values(ASK).join("");
  // Nobody has asked anything before its first prompt.
  mark("promptStart");
  mark("outputStart");
  print(all);
  mark("commandEnd");
  mark("promptStart");
  await wait();
  assert.deepEqual(sent, []);
  mark("outputStart");
  print(`${ASK.primary}${ASK.background}`);
  await wait();
  assert.deepEqual(sent, [KIND.primary + theme().background]);
});

test("a program that has asked to hear of it is told of another theme", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  const was = currentTheme().def;
  t.after(() => setTheme(was));
  const [dark, light] = (["dark", "light"] as const).map((kind) =>
    listThemes().find((def) => def.appearance === kind && def.id !== was.id));
  assert.ok(dark && light);
  mark("outputStart");
  print(`${ESC}[?2031$p`);
  setTheme(light);
  print(`${ESC}[?2031h${ESC}[?2031$p`);
  await wait(5);
  setTheme(dark);
  setTheme(light);
  assert.deepEqual(sent.splice(0), [
    `${ESC}[?2031;2$y`, `${ESC}[?2031;1$y`, `${ESC}[?997;1n`, `${ESC}[?997;2n`,
  ]);
  // It was killed: the shell has not asked.
  mark("commandEnd");
  mark("promptStart");
  await wait(5);
  setTheme(dark);
  await wait();
  assert.deepEqual(sent, []);
});

test("on a host without tmux a question at the prompt does not make tmux of it", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  setSessionMultiplexed(id, true);
  mark("promptStart");
  // What something in the background prints, or the rest of a file behind a
  // mark of its own.
  print(ASK.primary + ASK.background + ASK.text + ASK.scheme);
  await wait();
  assert.deepEqual(sent, []);
  // Nor are the answers of the next command given without their moment.
  mark("outputStart");
  print(ASK.primary + ASK.background);
  mark("commandEnd");
  await wait();
  assert.deepEqual(sent, []);
  mark("outputStart");
  print(ASK.primary + ASK.background);
  await wait();
  assert.deepEqual(sent, [KIND.primary + theme().background]);
});

test("a terminal that is reset has the colours of its theme again", async (t) => {
  const { id, terminal, print, wait } = bench(t);
  const back: number[] = [];
  // All 256, the text, the background and the cursor.
  for (const which of [104, 110, 111, 112]) {
    terminal.parser.registerOscHandler(which, (data) => {
      if (!data) back.push(which);
      return false;
    });
  }
  print(`${ESC}]10;#0d0d0d\u0007${ESC}]4;1;#0d0d0d\u0007nobody can read this`);
  await wait();
  assert.deepEqual(back, []);
  resetTerminal(id);
  await wait();
  assert.deepEqual(back, [104, 110, 111, 112]);
});

test("more questions than any program has get no answer", async (t) => {
  const { sent, print, mark, terminal } = bench(t);
  // A fixed 90ms returns while a long query is still being parsed, and the
  // next question is then counted with that burst and dropped with it.
  const write = terminal.write.bind(terminal);
  let idle = Promise.resolve();
  terminal.write = ((data: string | Uint8Array, callback?: () => void) => {
    idle = new Promise<void>((done) => {
      write(data, () => {
        callback?.();
        // The reply gate holds one burst for 40ms after the first answer.
        setTimeout(done, 80);
      });
    });
  }) as typeof terminal.write;
  mark("outputStart");
  // All 256 colours at once is what some ask for.
  print(`${ESC}]4;${Array.from({ length: 256 }, (_, index) => `${index};?`).join(";")}\u0007`);
  await idle;
  assert.equal(sent.join("").split("rgb:").length - 1, 256);
  sent.length = 0;
  print(`${ESC}]4${";1;?".repeat(200_000)}\u0007`);
  await idle;
  assert.deepEqual(sent, []);
  print(ASK.background.repeat(20_000));
  await idle;
  assert.deepEqual(sent, []);
  print(ASK.background);
  await idle;
  assert.deepEqual(sent, [theme().background]);
});
