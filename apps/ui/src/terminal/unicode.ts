/**
 * How many cells a character takes, and how one that is made of several code
 * points is drawn (pure/clusters.ts says which and why).
 *
 * Widths follow whoever moves the cursor. In a session that the app started
 * inside tmux they are tmux's. Anywhere else they are those of the Unicode 11
 * table, code point by code point, as the line editors of zsh and bash count.
 * The `unicodeWidths` preference can ask for tmux's in every session.
 *
 * Whatever its width, such a character is drawn as one. Left to itself xterm
 * draws the text of a row in one piece, the browser makes one picture of the
 * code points, and everything after it moves to the left.
 */

import { Unicode11Addon } from "@xterm/addon-unicode11";
import type { IUnicodeVersionProvider, Terminal } from "@xterm/xterm";
import { subscribePref } from "../lib/prefs";
import type { FeatureContext } from "./features";
import { NARROW, clusterRanges, joinsCharacters, tmuxProperties } from "./pure/clusters";

/** The name of the addon's table. */
const TABLE = "11";
const TMUX = "11-tmux";

let table: IUnicodeVersionProvider | undefined;

/** The addon's table. It gives it to a terminal, and to nobody else. */
function unicode11(): IUnicodeVersionProvider {
  if (table) return table;
  let given: IUnicodeVersionProvider | undefined;
  const taker = { unicode: { register: (one: IUnicodeVersionProvider) => void (given = one) } };
  new Unicode11Addon().activate(taker as unknown as Terminal);
  if (!given) throw new Error("the Unicode 11 addon registered no table");
  return (table = given);
}

interface Widths {
  setMultiplexed(on: boolean): void;
  setDrawnByUs(on: boolean): void;
  /** Gives another terminal the widths of tmux. */
  lend(to: Terminal): void;
  opened(): void;
}

const sessions = new Map<string, Widths>();

/** Choose the widths of a new terminal, and go on choosing them. */
export function installUnicode(ctx: FeatureContext): void {
  const { sessionId, terminal } = ctx;
  const widths = unicode11();
  const wcwidth = (code: number): 0 | 1 | 2 => widths.wcwidth(code);
  const canWiden = (): boolean => terminal.buffer.active.cursorX < terminal.cols;

  // xterm asks a joiner about every piece of every row it draws, so there is
  // none before the first character that needs it, and most sessions print
  // none. xterm takes one only once the terminal is open.
  let open = false;
  let needed = false;
  const drawWhole = (): void => {
    if (open && needed) drawClusters(terminal);
  };
  const notice = (code: number): void => {
    if (needed || !joinsCharacters(code)) return;
    needed = true;
    drawWhole();
  };

  terminal.unicode.register({
    version: TABLE,
    wcwidth,
    charProperties: (code, preceding) => {
      if (code >= 0x20 && code < 0x7f) return NARROW;
      notice(code);
      return widths.charProperties(code, preceding);
    },
  });
  const ofTmux = (room: () => boolean): IUnicodeVersionProvider => ({
    version: TMUX,
    wcwidth,
    charProperties: (code, preceding) => {
      if (code >= 0x20 && code < 0x7f) return NARROW;
      notice(code);
      return tmuxProperties(code, preceding, wcwidth, room);
    },
  });
  terminal.unicode.register(ofTmux(canWiden));

  let multiplexed = false;
  // Control mode draws the pane's bytes, so the cursor moves as the program
  // counted, not as tmux's screen did.
  let drawnByUs = false;
  const choose = (): void => {
    // The app keeps tmux on the normal screen. The other multiplexer a project
    // may run in takes the alternate one, and counts code points.
    const drawnByTmux = multiplexed && !drawnByUs && terminal.buffer.active.type === "normal";
    const clusters = drawnByTmux || ctx.pref("unicodeWidths") === "clusters";
    const version = clusters ? TMUX : TABLE;
    if (terminal.unicode.activeVersion !== version) terminal.unicode.activeVersion = version;
  };
  choose();

  const own: Widths = {
    setMultiplexed: (on) => {
      multiplexed = on;
      choose();
    },
    setDrawnByUs: (on) => {
      drawnByUs = on;
      choose();
    },
    lend: (to) => {
      to.unicode.register(ofTmux(() => to.buffer.active.cursorX < to.cols));
      to.unicode.activeVersion = TMUX;
    },
    opened: () => {
      open = true;
      drawWhole();
    },
  };
  sessions.set(sessionId, own);
  ctx.onDispose(terminal.buffer.onBufferChange(choose));
  ctx.onDispose({ dispose: subscribePref("unicodeWidths", choose) });
  ctx.onDispose({
    dispose: () => {
      if (sessions.get(sessionId) === own) sessions.delete(sessionId);
    },
  });
}

/** Say whether the app started a session inside a multiplexer. */
export function setMultiplexedWidths(sessionId: string, multiplexed: boolean): void {
  sessions.get(sessionId)?.setMultiplexed(multiplexed);
}

/** This session draws the pane itself, so widths are not tmux's screen. */
export function setDrawnByUs(sessionId: string, on: boolean): void {
  sessions.get(sessionId)?.setDrawnByUs(on);
}

/** Has `to` count cells as tmux does. Its rows can then be the session's. */
export function lendWidths(sessionId: string, to: Terminal): void {
  sessions.get(sessionId)?.lend(to);
}

/** Say that a session's terminal has been opened. */
export function widthsOpened(sessionId: string): void {
  sessions.get(sessionId)?.opened();
}

/** Draw every character of several code points as one, in the cells it has. */
function drawClusters(terminal: Terminal): void {
  terminal.registerCharacterJoiner((text) => {
    const ranges = clusterRanges(text);
    // The WebGL renderer draws cell by cell and moves nothing. After a range
    // it was given it takes the cells that follow for the same character.
    return ranges.length > 0 && terminal.element?.querySelector(".xterm-rows") ? ranges : [];
  });
}
