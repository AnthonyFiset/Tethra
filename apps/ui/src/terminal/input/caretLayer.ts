// The layer over the prompt box's text field. It is what the user sees of the
// line: the field draws one colour and its own caret, and the line has the
// terminal's cursor, its parts told apart, and what is suggested behind it.
//
// The field under it has the same text, unseen, in the same type and with the
// same line breaks, so that a click and a selection are where the characters
// are. The layer is also what gives the box its height: a field does not grow
// with its text.

import { tokenize, type Token, type TokenKind } from "./highlight";

export interface LayerText {
  text: string;
  /** Null while an input method shows a caret of its own. */
  caret: number | null;
  suggestion: string;
  /** It is a command line, and its parts are told apart. */
  command?: boolean;
  /** The part of it that the shell's search has found. */
  found?: readonly [number, number] | null;
  /** Where in it the commands begin that the shell does not know. */
  unknown?: readonly number[];
}

export interface LayerParts {
  /** Everything in front of the cursor. */
  before: string;
  /**
   * What the cursor stands on: one character, or a blank at the end. Nothing
   * in front of a line end: that has no shape, and a blank could need room.
   */
  at: string;
  /** `at` is the beginning of the suggestion. */
  atSuggested: boolean;
  after: string;
  suggestion: string;
}

const characters = new Intl.Segmenter("en", { granularity: "grapheme" });

function firstCharacter(text: string): string {
  for (const { segment } of characters.segment(text)) return segment;
  return "";
}

/** How the text falls apart around the cursor. */
export function layerParts({ text, caret, suggestion }: LayerText): LayerParts {
  if (caret === null) {
    // Without something in it, the last row is none.
    const open = text.endsWith("\n") && suggestion === "" ? " " : suggestion;
    return { before: text, at: "", atSuggested: false, after: "", suggestion: open };
  }
  const before = text.slice(0, caret);
  const rest = text.slice(caret);
  if (rest !== "") {
    const at = rest.startsWith("\n") ? "" : firstCharacter(rest);
    return { before, at, atSuggested: false, after: rest.slice(at.length), suggestion };
  }
  // At the end it stands on a blank. That goes to the next row when this one
  // is full, as the terminal's cursor does.
  const at = firstCharacter(suggestion);
  return {
    before,
    at: at || " ",
    atSuggested: at !== "",
    after: "",
    suggestion: suggestion.slice(at.length),
  };
}

/** A run of characters that are drawn alike. */
export interface LayerPiece {
  kind: TokenKind | "suggestion" | "found" | "unknown";
  caret: boolean;
  text: string;
}

type Part = Omit<Token, "kind"> & { kind: TokenKind | "found" | "unknown" };

/** The parts of the line. Together they are all of it. */
function partsOf({ text, command, found, unknown = [] }: LayerText): readonly Part[] {
  if (command) {
    return tokenize(text).map((part) =>
      part.kind === "command" && unknown.includes(part.start) ? { ...part, kind: "unknown" } : part,
    );
  }
  const [start, end] = found ?? [0, 0];
  const parts: Part[] = [
    { start: 0, end: start, kind: "text" },
    { start, end, kind: "found" },
    { start: end, end: text.length, kind: "text" },
  ];
  return parts.filter((part) => part.end > part.start);
}

/** Everything the layer draws, in order. `tokens` are those of the line. */
export function layerPieces(shown: LayerText, tokens: readonly Part[]): LayerPiece[] {
  const { before, at, atSuggested, after, suggestion } = layerParts(shown);
  const atEnd = shown.caret !== null && at === "";
  const pieces: LayerPiece[] = [];
  const add = (kind: LayerPiece["kind"], text: string, caret = false) => {
    if (text !== "" || (caret && atEnd)) pieces.push({ kind, caret, text });
  };
  const caret = before.length;
  const behind = caret + at.length;
  let drawn = false;
  const cursor = (kind: LayerPiece["kind"]) => {
    if (!drawn) add(kind, at, true);
    drawn = true;
  };
  for (const { start, end, kind } of tokens) {
    add(kind, shown.text.slice(start, Math.min(end, caret)));
    if (end > caret) cursor(kind);
    if (after !== "") add(kind, shown.text.slice(Math.max(start, behind), Math.max(end, behind)));
  }
  cursor(atSuggested ? "suggestion" : "text");
  add("suggestion", suggestion);
  return pieces;
}

const sameAs = (a: LayerPiece) => (b: LayerPiece | undefined) =>
  b !== undefined && a.kind === b.kind && a.caret === b.caret && a.text === b.text;

export class CaretLayer {
  private shown: LayerText = { text: "", caret: null, suggestion: "" };
  private tokens: readonly Part[] = [];
  /** What is drawn, each piece with its element at the same place. */
  private pieces: LayerPiece[] = [];
  private elements: HTMLElement[] = [];
  private cursor: HTMLElement | null = null;

  constructor(
    private readonly layer: HTMLElement,
    /** What scrolls when the text has more rows than the box grows to. */
    private readonly scroller: HTMLElement,
  ) {
    // Another one may have drawn here before.
    layer.replaceChildren();
  }

  draw(next: LayerText): void {
    const { shown } = this;
    if (
      next.text === shown.text &&
      next.caret === shown.caret &&
      next.suggestion === shown.suggestion &&
      next.command === shown.command &&
      next.unknown?.join() === shown.unknown?.join() &&
      next.found?.join() === shown.found?.join()
    ) {
      return;
    }
    if (
      next.text !== shown.text ||
      next.command !== shown.command ||
      next.unknown?.join() !== shown.unknown?.join() ||
      next.found?.join() !== shown.found?.join()
    ) {
      this.tokens = partsOf(next);
    }
    this.shown = { ...next };
    this.put(layerPieces(next, this.tokens));
    this.reveal();
  }

  /**
   * Draws `pieces`. What stands in front of the change and behind it keeps its
   * elements: a character typed into a long line is the work of one piece.
   */
  private put(pieces: LayerPiece[]): void {
    const { pieces: was, elements } = this;
    const most = Math.min(pieces.length, was.length);
    let front = 0;
    // A new element for the cursor each time: it is lit when it has moved.
    while (front < most && !pieces[front].caret && sameAs(pieces[front])(was[front])) front += 1;
    let back = 0;
    while (back < most - front) {
      const piece = pieces[pieces.length - 1 - back];
      if (piece.caret || !sameAs(piece)(was[was.length - 1 - back])) break;
      back += 1;
    }
    const page = this.layer.ownerDocument;
    const made = pieces.slice(front, pieces.length - back).map(({ kind, caret, text }) => {
      const span = page.createElement("span");
      span.dataset.kind = kind;
      if (caret) span.className = text === "" ? "tin-caret tin-caret-end" : "tin-caret";
      span.textContent = text;
      return span;
    });
    const behind = elements[was.length - back] ?? null;
    for (const old of elements.splice(front, was.length - back - front, ...made)) old.remove();
    for (const span of made) this.layer.insertBefore(span, behind);
    this.pieces = pieces;
    this.cursor = elements[pieces.findIndex(({ caret }) => caret)] ?? null;
  }

  /** Brings the cursor's row into view, or the last one when there is no cursor. */
  reveal(): void {
    const { cursor, layer, scroller } = this;
    const room = scroller.clientHeight;
    if (scroller.scrollHeight <= room) return;
    const style = getComputedStyle(layer);
    const row = Number.parseFloat(style.lineHeight);
    const edge = Number.parseFloat(style.paddingTop);
    if (!cursor) {
      scroller.scrollTop = scroller.scrollHeight;
      return;
    }
    const middle = cursor.offsetTop + cursor.offsetHeight / 2 - edge;
    const top = Math.floor(middle / row) * row;
    const rows = room - 2 * edge;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + row > scroller.scrollTop + rows) scroller.scrollTop = top + row - rows;
  }

  /** How far from the left edge of the page the character at `offset` stands. Null when it has no place. */
  leftOf(offset: number): number | null {
    let begins = 0;
    for (const [i, { text }] of this.pieces.entries()) {
      const at = offset - begins;
      begins += text.length;
      const node = this.elements[i]?.firstChild;
      if (at >= text.length || !node) continue;
      const character = this.layer.ownerDocument.createRange();
      character.setStart(node, at);
      character.setEnd(node, at + 1);
      return character.getBoundingClientRect().left;
    }
    return null;
  }

  /** Something in the line is selected: there is no cursor to see then. */
  selecting(on: boolean): void {
    this.layer.toggleAttribute("data-selecting", on);
  }
}
