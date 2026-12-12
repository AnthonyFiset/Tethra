/**
 * What Tethra says when it asks before writing text to a terminal, and which
 * parts of that text it draws.
 *
 * The question is the user's only chance to see what is about to be sent, so
 * two things hold for the preview. Everything in the text can be reached:
 * the fold in the middle and the cut at the end of a long line are things
 * the user opens, and a text too long to draw says how much of it is not
 * drawn. And nothing in a drawn line is invisible: a tab is its own part, to
 * be drawn as a mark, and a character without a shape of its own, or a space
 * of another kind than the usual one, is replaced by a visible one.
 */

import { DISPLAY_MARK, displaySafe } from "./displaySafe";
import { countLines, type PasteReason } from "./ptyText";
import { countText, sizeText } from "./sizeText";

/**
 * What is known about the program that will receive the text:
 * - "block": it takes the text as one block;
 * - "lines": it takes each line break as Enter;
 * - "pane": the terminal brackets pastes, but for a multiplexer, and nothing
 *   says what the program in the pane does with them;
 * - "unverified": the terminal brackets pastes, and nothing confirms that the
 *   shell at the prompt asked for that.
 */
export type Receiver = "block" | "lines" | "pane" | "unverified";

export interface PasteQuestionFacts {
  /** A paste, or text the app inserts at the user's request. */
  kind: "paste" | "insert";
  /** Why the user is asked; never empty. */
  reasons: readonly PasteReason[];
  receiver: Receiver;
  /** Lines in the text as it will be sent. */
  lines: number;
  /** Control characters and sequences that were removed from it. */
  removed: number;
  /** Its size in UTF-8. */
  bytes: number;
  /** False when Enter is sent after the last line as well. */
  lastLineWaits: boolean;
  /** The question replaced the one the user had just answered. */
  changed: boolean;
  /** False when a text that is on its way cannot be stopped any more. */
  stoppable?: boolean;
}

export interface PasteQuestionCopy {
  title: string;
  /** One entry for each thing the user is told, in reading order. */
  sentences: string[];
  /** The label of the button that goes ahead. */
  confirm: string;
}

function linesSentence(facts: PasteQuestionFacts): string {
  const last = facts.lastLineWaits ? " The last line waits for you." : "";
  switch (facts.receiver) {
    case "pane":
      return `Inside tmux, Tethra cannot see whether the program takes pasted text as one block. If it does not, each line is sent as if you pressed Enter after it.${last}`;
    case "unverified":
      return `Tethra cannot confirm that the shell takes this text as one block. If it does not, each line is sent as if you pressed Enter after it.${last}`;
    default:
      return `Each line is sent as if you pressed Enter after it.${last}`;
  }
}

/**
 * What a yes does, in one word. An insert is "Run" when something is sure to
 * run: each line break is an Enter, or an Enter follows the text. A paste
 * stays "Paste"; that is what the user asked for.
 */
function yesVerb(facts: PasteQuestionFacts): "Paste" | "Insert" | "Run" {
  if (facts.kind === "paste") return "Paste";
  const linesRun = facts.receiver === "lines" && facts.reasons.includes("multiline");
  return linesRun || !facts.lastLineWaits ? "Run" : "Insert";
}

export function pasteQuestionCopy(facts: PasteQuestionFacts): PasteQuestionCopy {
  const verb = yesVerb(facts);
  const titles: Record<PasteReason, string> = {
    multiline: `${verb} ${verb === "Run" ? "these " : ""}${countText(facts.lines, "line")}?`,
    controlsRemoved: `${verb} text that had hidden control characters?`,
    tab: `${verb} text that contains tabs?`,
    large: `${verb} ${sizeText(facts.bytes)}?`,
  };
  const sentences: Record<PasteReason, () => string> = {
    multiline: () => linesSentence(facts),
    controlsRemoved: () =>
      `Tethra removed ${countText(facts.removed, "control character")}. ${
        facts.removed === 1 ? "It" : "They"
      } can make a terminal run something other than what you see. Check the text below before you ${verb.toLowerCase()} it.`,
    tab: () =>
      "A tab can act as the Tab key: the program may complete the word before it, and that can change what runs.",
    large: () =>
      facts.stoppable === false
        ? "It is sent in pieces, and it cannot be stopped once it is on its way."
        : "It is sent in pieces. You can cancel while it is being sent.",
  };
  const said = facts.reasons.map((reason) => sentences[reason]());
  if (facts.changed) {
    said.unshift("Something changed in the terminal while this was open. Check again before you go on.");
  }
  return {
    title: titles[facts.reasons[0] ?? "multiline"],
    sentences: said,
    confirm: verb,
  };
}

/** Lines drawn before the fold, and after it. */
export const PREVIEW_HEAD_LINES = 12;
export const PREVIEW_TAIL_LINES = 3;
/** The most lines the preview draws once the fold is open, */
export const PREVIEW_MAX_LINES = 5000;
/** and the most characters, counted over the lines before the fold. */
export const PREVIEW_MAX_CHARS = 400_000;
/** The most characters of one line that are drawn, */
export const PREVIEW_LINE_CHARS = 2000;
/** and the most once the user has opened that line. */
export const PREVIEW_OPEN_LINE_CHARS = 200_000;
/**
 * What a tab or a stand-in for an unseen character takes of those limits.
 * Each is drawn as an element of its own, and that costs a window far more
 * than a character: a megabyte of tabs would hold it for a minute and a half.
 */
export const PREVIEW_MARK_CHARS = 10;

export interface PreviewLine {
  /** The line's number in the text, from 1. */
  number: number;
  /**
   * The line, cut at each TAB: a tab stood between every two neighbours.
   * No part holds a character that draws nothing; `DISPLAY_MARK` stands
   * where one was.
   */
  parts: string[];
  /** Characters at the end of the line that are not drawn. */
  cut: number;
  /** The user has opened the line: it is drawn up to the larger limit. */
  open: boolean;
}

export interface PastePreview {
  /** Lines in the text. */
  total: number;
  /** The first lines. */
  head: PreviewLine[];
  /** Lines between `head` and `tail` that are not drawn. */
  hidden: number;
  /** The last lines; empty when `head` reaches the end of the text. */
  tail: PreviewLine[];
}

export interface PreviewOptions {
  /** The fold is open: every line is drawn, or as many as the preview holds. */
  all: boolean;
  /** The numbers of the long lines the user has opened. */
  open?: ReadonlySet<number>;
}

/** The index after the code point at `at`. */
function nextCodePoint(text: string, at: number): number {
  const unit = text.charCodeAt(at);
  const next = text.charCodeAt(at + 1);
  return at + (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1);
}

/** The index just after the first `count` code points of `text`. */
function endOfCodePoints(text: string, count: number): number {
  let at = 0;
  for (let seen = 0; seen < count && at < text.length; seen++) at = nextCodePoint(text, at);
  return at;
}

/** How many code points `text` holds from index `from` on. */
function codePointsFrom(text: string, from: number): number {
  let count = 0;
  for (let at = from; at < text.length; count++) at = nextCodePoint(text, at);
  return count;
}

/**
 * What is drawn as nothing, or as a space that a shell takes for a letter.
 * Here each one has to be seen: after `cd build<no-break space>; rm -rf *`
 * the cd fails and rm runs where it is. The display filter keeps some of
 * these, because in a label they shape the text around them. The first
 * group is what stays here: an emoji made of several characters is seen.
 */
const UNSEEN =
  /([#*0-9]\ufe0f\u20e3|\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{1,6}\u{e007f}|\p{Extended_Pictographic}[\ufe0e\ufe0f\u{1f3fb}-\u{1f3ff}]?(?:\u200d\p{Extended_Pictographic}[\ufe0e\ufe0f\u{1f3fb}-\u{1f3ff}]?)*)|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u2800\ufffc]|(?! )\p{Zs}|\p{Default_Ignorable_Code_Point}/gu;

/** A part of a line with a stand-in for every character that cannot be seen. */
function visible(part: string): string {
  const marked = part.replace(UNSEEN, (_, emoji?: string) => emoji ?? DISPLAY_MARK);
  return displaySafe(marked, Number.MAX_SAFE_INTEGER);
}

/** How far into `drawn` a limit of `room` characters reaches, and what of it is used. */
function fit(drawn: string, room: number): { end: number; used: number } {
  let used = 0;
  let end = 0;
  while (end < drawn.length) {
    const takes = drawn[end] === "\t" || drawn[end] === DISPLAY_MARK ? PREVIEW_MARK_CHARS : 1;
    if (used + takes > room) break;
    used += takes;
    end = nextCodePoint(drawn, end);
  }
  return { end, used };
}

/** A line as it is drawn, and what it takes of the limit for all lines together. */
function previewLine(
  number: number,
  raw: string,
  open: boolean,
): { line: PreviewLine; used: number } {
  const limit = open ? PREVIEW_OPEN_LINE_CHARS : PREVIEW_LINE_CHARS;
  // No more than this can fit; the rest of a line of megabytes is only counted.
  const looked = raw.length > limit ? endOfCodePoints(raw, limit) : raw.length;
  const drawn = raw.slice(0, looked).split("\t").map(visible).join("\t");
  const { end, used } = fit(drawn, limit);
  return {
    line: {
      number,
      parts: drawn.slice(0, end).split("\t"),
      // Every character is drawn as one, so both remainders count characters.
      cut: codePointsFrom(raw, looked) + codePointsFrom(drawn, end),
      open,
    },
    used,
  };
}

/**
 * The parts of `text` that the question draws. With the fold closed these
 * are the first twelve lines and the last three, when the text is longer
 * than that. With it open they are every line, or as many as the preview
 * holds, with the rest counted in `hidden`. A long line is cut unless it has
 * been opened.
 */
export function pastePreview(text: string, options: PreviewOptions): PastePreview {
  const total = countLines(text);
  const open = options.open ?? new Set<number>();
  const most = options.all ? PREVIEW_MAX_LINES : PREVIEW_HEAD_LINES + PREVIEW_TAIL_LINES;
  // A fold that hides a single line would take the room of the line it hides.
  const whole = options.all ? total <= most : total <= most + 1;
  const headCount = whole ? total : most - PREVIEW_TAIL_LINES;

  const head: PreviewLine[] = [];
  let start = 0;
  let drawn = 0;
  for (let number = 1; number <= headCount; number++) {
    // Many long lines together are more text than a window can lay out.
    if (drawn > PREVIEW_MAX_CHARS) break;
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    const { line, used } = previewLine(number, text.slice(start, end), open.has(number));
    drawn += used;
    head.push(line);
    start = end + 1;
  }

  // Whatever the head leaves out is followed by the last lines of the text.
  const tailCount = head.length < total ? Math.min(PREVIEW_TAIL_LINES, total - head.length) : 0;
  const tail: PreviewLine[] = [];
  // The last line ends before the text's own trailing newline, if it has one.
  let end = text.endsWith("\n") ? text.length - 1 : text.length;
  for (let number = total; number > total - tailCount; number--) {
    const lineStart = end === 0 ? 0 : text.lastIndexOf("\n", end - 1) + 1;
    tail.unshift(previewLine(number, text.slice(lineStart, end), open.has(number)).line);
    end = lineStart - 1;
  }

  return { total, head, hidden: total - head.length - tail.length, tail };
}

/** Whether every line of `text` is drawn once the fold is open. */
export function previewHoldsAll(text: string): boolean {
  return pastePreview(text, { all: true }).hidden === 0;
}

/** Whether any line of `text` holds more than `chars` UTF-16 units. */
export function hasLineLongerThan(text: string, chars: number): boolean {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    if (end - start > chars) return true;
    start = end + 1;
  }
  return false;
}
