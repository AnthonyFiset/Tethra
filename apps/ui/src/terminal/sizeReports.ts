/**
 * Answers the three questions a program can ask about the terminal's size:
 * `CSI 14 t` (its pixels), `CSI 16 t` (the pixels of one cell) and `CSI 18 t`
 * (rows and columns). Programs that draw pictures need them.
 *
 * An answer is written to the input of whoever reads the terminal then, so
 * it must not arrive at a prompt, where a shell takes it for typing. It is
 * held for a moment, dropped when the command that asked has ended by then
 * (pure/replyGate.ts), and leaves as xterm's own answers do: through onData,
 * where the app stops everything a terminal says by itself during an insert.
 *
 * Nobody is answered
 * - while the shell is at its prompt: it has not asked;
 * - in a session whose screen the app's tmux draws. tmux answers its programs
 *   by itself, and asks only once, when it starts. It believes the answer
 *   over the size its PTY has, and the tab is still finding its size then.
 *
 * No other window report is answered. The one for the title would let output
 * put text of its choice on the command line.
 */

import type { Terminal } from "@xterm/xterm";
import type { FeatureContext } from "./features";
import { isSessionMultiplexed } from "./paste";
import { onPromptEvent } from "./promptState";
import { ReplyGate } from "./pure/replyGate";

const ESC = "\u001b";

interface Size {
  width: number;
  height: number;
}

/** What xterm has measured; nothing before it has been drawn. */
export function pixels(terminal: Terminal): { canvas: Size; cell: Size } | undefined {
  const css = (
    terminal as unknown as {
      _core?: { _renderService?: { dimensions?: { css?: { canvas: Size; cell: Size } } } };
    }
  )._core?._renderService?.dimensions?.css;
  return css && css.cell.width > 0 && css.cell.height > 0 ? css : undefined;
}

/** The answer to `question`, with the size the terminal has now. */
function report(terminal: Terminal, question: string): string {
  if (question === "18") return `${ESC}[8;${terminal.rows};${terminal.cols}t`;
  const size = pixels(terminal);
  if (!size) return "";
  const [kind, of] = question === "14" ? [4, size.canvas] : [6, size.cell];
  return `${ESC}[${kind};${of.height.toFixed(0)};${of.width.toFixed(0)}t`;
}

export function installSizeReports(ctx: FeatureContext): void {
  const { sessionId, terminal } = ctx;
  // What is held is the question. The size may change before it is answered.
  const gate = new ReplyGate({
    send: (questions) => {
      const asked = questions.trimEnd().split(" ");
      const text = asked.map((question) => report(terminal, question)).join("");
      if (text) terminal.input(text, false);
    },
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    afterParsed: (then) => terminal.write("", then),
    now: () => Date.now(),
  });

  const drawnByTmux = (): boolean =>
    isSessionMultiplexed(sessionId) && terminal.buffer.active.type === "normal";

  ctx.onDispose(
    terminal.parser.registerCsiHandler({ final: "t" }, (params) => {
      const [what, which] = params;
      if (what !== 14 && what !== 16 && what !== 18) return false;
      // `14;2` asks for the size of the screen, not the terminal's.
      if (what === 14 && which === 2) return true;
      if (ctx.prompt().phase !== "prompt" && !drawnByTmux()) gate.reply(`${what} `);
      return true;
    }),
  );
  ctx.onDispose(
    onPromptEvent(sessionId, (phase) => {
      if (phase === "commandEnd") gate.noteCommandEnd();
      else if (phase === "outputStart") gate.noteCommandStart();
      else gate.noteIntegrationSeen();
    }),
  );
  ctx.onDispose(gate);
}
