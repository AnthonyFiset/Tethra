// The layer over the prompt box's text field that draws what a field cannot:
// the terminal's own cursor, and what the shell suggests behind the line.
//
// It repeats the field's text, unseen, in the same type and with the same line
// breaks, so the cursor stands where the character is. It is also what gives
// the box its height: a field does not grow with its text.

export interface LayerText {
  text: string;
  /** Null while an input method shows a caret of its own. */
  caret: number | null;
  suggestion: string;
}

export interface LayerParts {
  /** Everything in front of the cursor. */
  before: string;
  /** What the cursor stands on: one character, or a blank at the end. */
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
    return { before: text, at: "", atSuggested: false, after: "", suggestion };
  }
  const before = text.slice(0, caret);
  const rest = text.slice(caret);
  if (rest !== "") {
    const at = firstCharacter(rest);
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

export class CaretLayer {
  private shown: LayerText = { text: "", caret: null, suggestion: "" };
  private cursor: HTMLElement | null = null;

  constructor(
    private readonly layer: HTMLElement,
    /** What scrolls when the text has more rows than the box grows to. */
    private readonly scroller: HTMLElement,
  ) {}

  draw(next: LayerText): void {
    const { shown } = this;
    if (
      next.text === shown.text &&
      next.caret === shown.caret &&
      next.suggestion === shown.suggestion
    ) {
      return;
    }
    this.shown = { ...next };
    const parts = layerParts(next);
    const page = this.layer.ownerDocument;
    const piece = (name: string, text: string): HTMLElement => {
      const span = page.createElement("span");
      span.className = name;
      span.textContent = text;
      return span;
    };
    // A new element for the cursor each time: it is lit when it has moved.
    this.cursor = parts.at === "" ? null : piece("tin-caret", parts.at);
    if (parts.atSuggested) this.cursor?.setAttribute("data-suggested", "true");
    const pieces: (HTMLElement | string)[] = [parts.before];
    if (this.cursor) pieces.push(this.cursor);
    pieces.push(parts.after);
    if (parts.suggestion !== "") pieces.push(piece("tin-suggestion", parts.suggestion));
    this.layer.replaceChildren(...pieces);
    this.reveal();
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

  /** Something in the line is selected: there is no cursor to see then. */
  selecting(on: boolean): void {
    this.layer.toggleAttribute("data-selecting", on);
  }
}
