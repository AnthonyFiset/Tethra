// Has xterm's DOM renderer draw text in the colours of textColours.ts.
//
// The renderer makes one element for neighbouring cells that look alike. For
// each it calls a method of its own that may adjust the colour for contrast,
// and when that method says it did, the renderer sets no colour itself. The
// method is replaced here, on the one object a terminal has for it. It is the
// only place that knows the colour, the cell and what is behind it, the
// selection and find matches included.
//
// It is private to xterm. Where it is missing, or another renderer is at work,
// xterm's own minimum contrast takes its place: cruder, because it also moves
// colours a program chose, but black text stays readable.
import type { IBufferCell, Terminal } from "@xterm/xterm";

import type { ContrastPref } from "../../lib/prefs";
import { BACKGROUND_INK, DEFAULT_INK, FULL_CONTRAST, NAMED_CONTRAST, type TextColours } from "./textColours";
import type { ResolvedTheme } from "./types";

/** A colour as xterm keeps it: 0xrrggbbaa. */
interface XtermColour {
  readonly rgba: number;
}

interface XtermColours {
  readonly foreground: XtermColour;
  readonly background: XtermColour;
  readonly ansi: readonly XtermColour[];
}

type Cell = Pick<IBufferCell, "getChars" | "isDim" | "isInverse" | "isBgDefault">;

type SetColour = (
  element: HTMLElement,
  back: XtermColour,
  colour: XtermColour,
  cell: Cell,
  backOverride: XtermColour | undefined,
  colourOverride: XtermColour | undefined,
) => boolean;

/** The part of xterm's DOM renderer that makes the elements of a row. */
export interface RowFactory {
  readonly _themeService: { readonly colors: XtermColours };
  _applyMinimumContrast: SetColour;
  createRow: (...args: never[]) => HTMLElement[];
}

/**
 * Lines, blocks and separators, which xterm too treats as fills when it looks
 * after contrast.
 */
const SHAPE = /^[─-▟-]/;
const PIECES = /[─-▟-]+|[^─-▟-]+/g;

/** xterm's own minimum contrast, for a terminal whose colours cannot be set one by one. */
const FALLBACK: Readonly<Record<ContrastPref, number>> = {
  named: NAMED_CONTRAST,
  all: FULL_CONTRAST,
  off: 1,
};

const rgb = (colour: XtermColour): number => Math.floor((colour.rgba >>> 0) / 0x100);
const isOpaque = (colour: XtermColour): boolean => (colour.rgba & 0xff) === 0xff;

/**
 * Have `rows` colour its text as `look` says. Returns the way to stop, after
 * which the object is as it was.
 */
export function colourRows(rows: RowFactory, look: () => TextColours): () => void {
  /**
   * The index of every ink, by the object xterm hands on for it. Kept for as
   * long as the theme is in use: xterm makes new objects for another theme,
   * and for a colour that a program sets to its own liking, which is no ink of
   * the theme then.
   */
  let known: ResolvedTheme | undefined;
  let inks = new Map<XtermColour, number>();
  /** Elements of the row being made whose lines and text differ in colour. */
  let mixed = new Map<HTMLElement, { readonly line: string; readonly text: string }>();

  rows._applyMinimumContrast = function (
    this: RowFactory,
    element,
    back,
    colour,
    cell,
    backOverride,
    colourOverride,
  ) {
    // A decoration that states a text colour has been given it.
    if (colourOverride) return false;
    const colors = this._themeService.colors;
    const { theme, contrast, colourOf } = look();
    if (known !== theme) {
      known = theme;
      inks = new Map(colors.ansi.slice(0, DEFAULT_INK).map((ink, index) => [ink, index]));
      inks.set(colors.foreground, DEFAULT_INK);
    }
    // For a dim cell xterm passes its background at half opacity as an
    // override. Only an opaque one is a highlight.
    const highlight = backOverride && isOpaque(backOverride) ? backOverride : undefined;
    let drawn = colour;
    // Default text in reverse video is drawn in the background colour, though
    // the text colour is what is passed. On a highlight, which takes the place
    // of the reversed background, the text colour is the one that can be read.
    const reversed = colour === colors.foreground && Boolean(cell.isInverse()) && cell.isBgDefault();
    if (reversed && !highlight) drawn = colors.background;

    // The palette's own object stands for a background a program named. A
    // 24-bit one is made anew for every cell.
    const fill = highlight ? undefined : inks.get(back);
    const on = fill === DEFAULT_INK ? undefined : fill;

    const shape = SHAPE.test(cell.getChars());
    const glyph = {
      colour: rgb(drawn),
      ink: on !== undefined && drawn === colors.background ? BACKGROUND_INK : inks.get(drawn),
      back: rgb(highlight ?? back),
      on,
      dim: Boolean(cell.isDim()),
    };
    // A colour a program picked, at full strength: the common case in output
    // with many colours.
    if (glyph.ink === undefined && !glyph.dim && contrast !== "all") return false;
    const text = colourOf({ ...glyph, shape: false });
    const line = colourOf({ ...glyph, shape: true });
    const css = shape ? line : text;
    // Neighbours that look alike follow into this element whatever characters
    // they have, so a border brings the words behind it along.
    if (text !== line) mixed.set(element, { line, text });
    else if (!glyph.dim && !(reversed && highlight)) return false;
    element.setAttribute("style", `${element.getAttribute("style") ?? ""}color:${css};`);
    return true;
  };

  const { createRow } = rows;
  rows.createRow = function (this: RowFactory, ...args) {
    const elements = createRow.apply(this, args);
    if (mixed.size === 0) return elements;
    const differing = mixed;
    mixed = new Map();
    return elements.flatMap((element) => {
      const colours = differing.get(element);
      const pieces = colours && (element.textContent ?? "").match(PIECES);
      if (!pieces || pieces.length < 2) return [element];
      return pieces.map((piece) => {
        const part = element.cloneNode(false) as HTMLElement;
        part.textContent = piece;
        part.style.color = SHAPE.test(piece) ? colours.line : colours.text;
        return part;
      });
    });
  };

  // Both are methods of the class: without these the object has them again.
  return () => {
    Reflect.deleteProperty(rows, "_applyMinimumContrast");
    Reflect.deleteProperty(rows, "createRow");
  };
}

/** The row factory of the DOM renderer, if that is the renderer at work and it is as this file knows it. */
function rowFactoryOf(terminal: Terminal): RowFactory | undefined {
  const { _core } = terminal as unknown as {
    _core?: { _renderService?: { _renderer?: { value?: { _rowFactory?: Partial<RowFactory> } } } };
  };
  const rows = _core?._renderService?._renderer?.value?._rowFactory;
  if (
    typeof rows?._applyMinimumContrast !== "function" ||
    typeof rows.createRow !== "function" ||
    !((rows._themeService?.colors?.ansi?.length ?? 0) >= DEFAULT_INK)
  ) {
    return undefined;
  }
  return rows as RowFactory;
}

/** How the colours of a terminal's text are looked after. */
export type TextColouring = "each colour" | "xterm's minimum contrast" | "not open";

export interface TextKeeper {
  /** Bring what is on the screen to the colours in use. */
  update(): void;
  how(): TextColouring;
  stop(): void;
}

/**
 * Keep the text of `terminal` in the colours `look` gives, whichever renderer
 * draws it. A terminal that is not open yet draws nothing and is left alone
 * until `update` finds it open.
 */
export function keepTextColoured(terminal: Terminal, look: () => TextColours): TextKeeper {
  const before = terminal.options.minimumContrastRatio ?? 1;
  let how: TextColouring = "not open";
  let rows: RowFactory | undefined;
  let leaveRows = () => {};
  let drawn = look();

  /** Renderers come and go: WebGL replaces the first one, and gives way to another. */
  function settle(): void {
    if (!terminal.element) return;
    const found = rowFactoryOf(terminal);
    if (found !== rows || how === "not open") {
      leaveRows();
      rows = found;
      leaveRows = found ? colourRows(found, look) : () => {};
      how = found ? "each colour" : "xterm's minimum contrast";
      terminal.refresh(0, terminal.rows - 1);
    }
    const least = rows ? 1 : FALLBACK[look().contrast];
    if (terminal.options.minimumContrastRatio !== least) {
      terminal.options.minimumContrastRatio = least;
    }
  }

  settle();
  const watching = terminal.onRender(settle);
  return {
    update() {
      settle();
      const colours = look();
      if (colours === drawn) return;
      drawn = colours;
      // Only the rows something was written to are drawn again otherwise.
      terminal.refresh(0, terminal.rows - 1);
    },
    how: () => how,
    stop() {
      watching.dispose();
      leaveRows();
      if (how !== "not open") terminal.options.minimumContrastRatio = before;
    },
  };
}
