/**
 * Answers what programs ask about the terminal itself: what it is (DA1, DA2,
 * XTVERSION), its colours (OSC 4, 10, 11 and 12), whether they are light or
 * dark (`CSI ? 996 n`, and mode 2031, which is told of a change), and where the
 * cursor is (`CSI 6 n`). Editors and agents choose their colours by it; some
 * wait for the answer before they draw anything.
 *
 * An answer is fixed or comes from the theme, never from what a program has
 * said: not even the colours a program has set are told to the next one.
 *
 * It is written to the input of whoever reads the terminal then, and a shell
 * takes it for typing. So it is held for a moment and dropped when the command
 * that asked has ended by then (pure/replyGate.ts), when more than a screen
 * has gone by since the question, as with `cat` of a file that has some in it,
 * when there are more questions than a program has, and at a prompt, where
 * nobody has asked.
 *
 * On this computer the app also sees how the terminal is read, and drops an
 * answer while whole lines are (platform-desktop, local_pty.rs). On a host it
 * cannot, so a question in the output of a command that runs on is answered
 * there, and the answer is typed when the command ends.
 *
 * In a session whose screen the app's tmux draws, tmux is who asks. It answers
 * its programs by itself, colours with what it has heard from here.
 * - It takes the answers about colours off its input whenever they come, so
 *   those are given at once. Without them a program in tmux gets no colour.
 * - What it is told of the terminal's kind later than five seconds after its
 *   question it types into the pane. A connection can stand still for that
 *   long, so that is not answered, and tmux does not need it.
 * - OSC 4 it hands on from the program in the pane, and the answer back.
 * A host without tmux gives such a tab a plain shell, and nobody says so. But
 * tmux asks for the terminal's kind as soon as it is attached, and a shell
 * comes to its prompt without that. Once it has, a question about the kind is
 * a program's, also one that something in the background asks at the prompt.
 *
 * xterm has answers of its own to most of these. The app drops them
 * (registry.ts): they come too early to be held, or say too much.
 */

import type { IMarker } from "@xterm/xterm";

import { version } from "../../package.json";
import type { FeatureContext } from "./features";
import { isSessionMultiplexed } from "./paste";
import { onPromptEvent } from "./promptState";
import { ReplyGate } from "./pure/replyGate";
import { currentTheme, onAppearanceChange } from "./theme";

const ESC = "\u001b";
const ST = `${ESC}\\`;

const PRIMARY = `${ESC}[?1;2c`;
const SECONDARY = `${ESC}[>0;276;0c`;
const NAME = `${ESC}P>|Tethra(${version})${ST}`;
/** What xterm says when it is asked for a setting (DECRQSS). */
const SETTING = /^\u001bP[01]\$r[^\u001b]*\u001b\\$/;

/**
 * The longest answer that is written. A program that wants all 256 colours
 * gets 7 KB. A file can hold a hundred thousand questions on one line.
 */
const ANSWER_MAX = 64 * 1024;

/** `#rrggbb` as terminals write a colour in an answer. */
function rgb(hex: string): string {
  const pairs = [1, 3, 5].map((at) => hex.slice(at, at + 2));
  return `rgb:${pairs.map((pair) => pair + pair).join("/")}`;
}

/** Colour `index` of the 256: the theme's sixteen, then those that all terminals share. */
export function paletteColour(ansi: readonly string[], index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return ansi[index] && rgb(ansi[index]);
  const steps =
    index > 231
      ? Array<number>(3).fill(8 + (index - 232) * 10)
      : [36, 6, 1].map((by) => {
          const step = Math.floor((index - 16) / by) % 6;
          return step && 55 + step * 40;
        });
  return rgb(`#${steps.map((step) => step.toString(16).padStart(2, "0")).join("")}`);
}

/** The answers to `4;<index>;?`, of which one question can hold several. */
function paletteAnswers(data: string): string {
  const words = data.split(";");
  let answers = "";
  for (let at = 0; at + 1 < words.length; at += 2) {
    if (words[at + 1] !== "?" || !/^\d{1,3}$/.test(words[at])) continue;
    const colour = paletteColour(currentTheme().def.ansi, Number(words[at]));
    if (colour) answers += `${ESC}]4;${Number(words[at])};${colour}${ST}`;
  }
  return answers;
}

/** The answer about the text (10), the background (11) or the cursor (12). */
function ownColour(which: number): string {
  const { foreground, background, cursor } = currentTheme().def;
  const colour = { 10: foreground, 11: background, 12: cursor }[which];
  return colour ? `${ESC}]${which};${rgb(colour)}${ST}` : "";
}

const scheme = (): string =>
  `${ESC}[?997;${currentTheme().def.appearance === "dark" ? 1 : 2}n`;

/** What to do with something that xterm wants written to the PTY. */
type Verdict = "send" | "held" | undefined;
let sending = false;
const holders = new Map<string, (data: string) => void>();

/**
 * Asked by the terminal's owner about everything xterm sends: "send" for an
 * answer that has waited its time, "held" for one that waits from now on.
 */
export function programReply(sessionId: string, data: string): Verdict {
  if (sending) return "send";
  if (!SETTING.test(data)) return undefined;
  holders.get(sessionId)?.(data);
  return "held";
}

export function installProgramReplies(ctx: FeatureContext): void {
  const { sessionId, terminal } = ctx;
  const { parser } = terminal;
  // Through the terminal, as xterm's own: the owner stops everything that a
  // terminal says by itself while the app types a command for the user.
  const send = (text: string): void => {
    sending = true;
    try {
      if (text) terminal.input(text, false);
    } finally {
      sending = false;
    }
  };

  // Every line end, and how many there had been at the first question held.
  let lines = 0;
  let askedAt: number | undefined;
  // Its row, for text that goes on and on without a line end.
  let askedOn: { marker?: IMarker; buffer: string } | undefined;
  let held = 0;
  const noneHeld = (): void => {
    askedAt = undefined;
    askedOn?.marker?.dispose();
    askedOn = undefined;
    held = 0;
  };
  /** How many rows have gone by since the first question held. */
  const goneBy = (): number => {
    const ends = lines - (askedAt ?? lines);
    const { type, baseY, cursorY } = terminal.buffer.active;
    const { marker, buffer } = askedOn ?? {};
    if (!marker || buffer !== type) return ends;
    return marker.isDisposed ? Infinity : Math.max(ends, baseY + cursorY - marker.line);
  };
  const gate = new ReplyGate({
    send: (answers) => {
      const due = goneBy() <= terminal.rows && held <= ANSWER_MAX;
      noneHeld();
      if (due) send(answers);
    },
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    afterParsed: (then) => terminal.write("", then),
    now: () => Date.now(),
  });
  ctx.onDispose(terminal.onLineFeed(() => (lines += 1)));
  ctx.onDispose(gate);

  // Whether it is there, once that is known.
  let tmux: boolean | undefined;
  const drawnByTmux = (): boolean =>
    tmux !== false && isSessionMultiplexed(sessionId) && terminal.buffer.active.type === "normal";
  const atPrompt = (): boolean => ctx.prompt().phase === "prompt";

  const hold = (answer: string): void => {
    if (!answer) return;
    if (!gate.holding) {
      noneHeld();
      askedAt = lines;
      askedOn = { marker: terminal.registerMarker(0), buffer: terminal.buffer.active.type };
    }
    held += answer.length;
    if (held <= ANSWER_MAX) gate.reply(answer);
  };
  /** For a program, and not for the app's tmux. */
  const answer = (text: string): void => {
    if (!atPrompt() && !drawnByTmux()) hold(text);
  };
  /** For tmux as well, about the colours. */
  const answerAnybody = (text: string): void => {
    if (tmux && drawnByTmux()) send(text);
    else if (!atPrompt()) hold(text);
  };

  ctx.onDispose(
    parser.registerCsiHandler({ final: "c" }, ([kind = 0]) => {
      // No command runs that could have asked: tmux has been attached.
      if (ctx.prompt().phase !== "running" && isSessionMultiplexed(sessionId)) tmux ??= true;
      if (!kind) answer(PRIMARY);
      return true;
    }),
  );
  ctx.onDispose(
    parser.registerCsiHandler({ prefix: ">", final: "c" }, ([kind = 0]) => {
      if (!kind) answer(SECONDARY);
      return true;
    }),
  );
  ctx.onDispose(
    parser.registerCsiHandler({ prefix: ">", final: "q" }, ([kind = 0]) => {
      if (!kind) answer(NAME);
      return true;
    }),
  );
  ctx.onDispose(
    parser.registerOscHandler(4, (data) => {
      // Nobody sets or asks for so many, and xterm takes minutes over them.
      if (data.length > ANSWER_MAX) return true;
      // The same program as in a tab of its own: tmux only hands it on.
      if (!atPrompt()) hold(paletteAnswers(data));
      // A colour that is set is xterm's business.
      return false;
    }),
  );
  // `10;?;?` asks for 10 and for 11.
  const askedFrom = (first: number) => (data: string): boolean => {
    data.split(";").forEach((word, at) => {
      if (word !== "?") return;
      // tmux has no use for that of the cursor, and would type it out.
      if (first + at === 12) answer(ownColour(12));
      else answerAnybody(ownColour(first + at));
    });
    return false;
  };
  ctx.onDispose(parser.registerOscHandler(10, askedFrom(10)));
  ctx.onDispose(parser.registerOscHandler(11, askedFrom(11)));
  ctx.onDispose(parser.registerOscHandler(12, askedFrom(12)));
  // Where the cursor is. At a prompt the shell's line editor can ask, and xterm
  // tells it at once. So it does for `CSI 5 n` anywhere: shell functions have
  // text put at the next prompt by its answer.
  const cursorPlace = (prefix: string) => ([what]: (number | number[])[]): boolean => {
    if (what !== 6 || atPrompt()) return false;
    const { cursorX, cursorY } = terminal.buffer.active;
    // tmux tells its programs itself.
    if (!tmux || !drawnByTmux()) hold(`${ESC}[${prefix}${cursorY + 1};${cursorX + 1}R`);
    return true;
  };
  ctx.onDispose(parser.registerCsiHandler({ final: "n" }, cursorPlace("")));
  ctx.onDispose(parser.registerCsiHandler({ prefix: "?", final: "n" }, cursorPlace("?")));
  const holdSetting = (data: string): void => answer(data);
  holders.set(sessionId, holdSetting);
  ctx.onDispose({
    dispose: () => {
      if (holders.get(sessionId) === holdSetting) holders.delete(sessionId);
    },
  });

  // Light or dark. tmux takes this one off its input at any time, too, and
  // tells the programs that have asked it for changes.
  let listening = false;
  let told = currentTheme();
  ctx.onDispose(
    parser.registerCsiHandler({ prefix: "?", final: "n" }, ([what]) => {
      if (what !== 996) return false;
      answerAnybody(scheme());
      return true;
    }),
  );
  ctx.onDispose(
    parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, ([mode]) => {
      if (mode !== 2031) return false;
      send(`${ESC}[?2031;${listening ? 1 : 2}$y`);
      return true;
    }),
  );
  for (const final of ["h", "l"]) {
    ctx.onDispose(
      parser.registerCsiHandler({ prefix: "?", final }, (modes) => {
        if (modes.includes(2031)) listening = final === "h";
        return false;
      }),
    );
  }
  ctx.onDispose({
    dispose: onAppearanceChange((theme) => {
      if (theme === told) return;
      told = theme;
      if (listening && ((tmux && drawnByTmux()) || !atPrompt())) send(scheme());
    }),
  });

  ctx.onDispose(
    onPromptEvent(sessionId, (phase) => {
      tmux ??= false;
      if (phase === "commandEnd") {
        gate.noteCommandEnd();
        noneHeld();
        // A program that was killed has not said that it is done. What is on
        // in a session of tmux is tmux's own.
        if (!drawnByTmux()) listening = false;
      } else if (phase === "outputStart") gate.noteCommandStart();
      else gate.noteIntegrationSeen();
    }),
  );
}
