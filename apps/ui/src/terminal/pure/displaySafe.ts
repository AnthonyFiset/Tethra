/**
 * Text chosen by a program (a command label, a window title, a working
 * directory, a branch name, a link target, a notification) is drawn in
 * Tethra's own chrome only after it has passed through `displaySafe`.
 *
 * The terminal grid can show anything a program prints. Chrome is different:
 * the user reads it as Tethra speaking, so nothing in it may be invisible or
 * reorder the characters around it.
 *
 * - Line breaks and tabs become one space. A caller that wants to say "+2
 *   lines" counts the lines before calling.
 * - Other control characters (C0, DEL, C1) are removed.
 * - Characters that change the order of the text around them (bidirectional
 *   controls) or have no width (zero-width space, word joiner, soft hyphen,
 *   every other format character) are replaced by `DISPLAY_MARK`, so the
 *   reader can see that something is there.
 * - A zero-width joiner or non-joiner is kept where it shapes text: between
 *   two emoji, or between two letters outside ASCII. Tag characters are kept
 *   inside a flag sequence.
 * - A lone surrogate is replaced by `DISPLAY_MARK`.
 * - The result holds at most `max` code points; a cut ends in an ellipsis.
 */

export const DISPLAY_MARK = "�";

const ELLIPSIS = "…";
const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const VARIATION_SELECTOR_16 = 0xfe0f;
const BLACK_FLAG = 0x1f3f4;
const CANCEL_TAG = 0xe007f;

const FORMAT = /\p{Cf}/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;

function isLineBreakOrTab(cp: number): boolean {
  return (
    (cp >= 0x09 && cp <= 0x0d) || cp === 0x85 || cp === 0x2028 || cp === 0x2029
  );
}

function isControl(cp: number): boolean {
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

function isLoneSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

function isTag(cp: number): boolean {
  return cp >= 0xe0020 && cp <= CANCEL_TAG;
}

function isSkinTone(cp: number): boolean {
  return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

/** True when a joiner between `before` and `after` shapes the text. */
function joinerShapes(before: number | undefined, after: number | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  const a = String.fromCodePoint(before);
  const b = String.fromCodePoint(after);
  const emojiBefore =
    PICTOGRAPH.test(a) || before === VARIATION_SELECTOR_16 || isSkinTone(before);
  if (emojiBefore && PICTOGRAPH.test(b)) return true;
  return before > 0x7f && after > 0x7f && LETTER_OR_MARK.test(a) && LETTER_OR_MARK.test(b);
}

export function displaySafe(text: string, max = 200): string {
  const limit = Math.max(1, Math.floor(max));
  const out: string[] = [];
  let lastWasBreak = false;
  let inFlag = false;
  /** The code point before the one being read, and where the next one starts. */
  let before: number | undefined;
  let next = 0;

  // One piece more than the limit shows that the text is cut, and nothing
  // after that piece is read: a program chooses how long its text is, and a
  // label made from many megabytes must cost what a short one costs.
  while (next < text.length && out.length <= limit) {
    const cp = text.codePointAt(next) as number;
    const previous = before;
    before = cp;
    next += cp > 0xffff ? 2 : 1;

    if (isLineBreakOrTab(cp)) {
      if (!lastWasBreak) out.push(" ");
      lastWasBreak = true;
      inFlag = false;
      continue;
    }
    lastWasBreak = false;

    if (isControl(cp)) {
      inFlag = false;
      continue;
    }

    if (isLoneSurrogate(cp)) {
      out.push(DISPLAY_MARK);
      inFlag = false;
      continue;
    }

    if (isTag(cp)) {
      out.push(inFlag ? String.fromCodePoint(cp) : DISPLAY_MARK);
      if (cp === CANCEL_TAG) inFlag = false;
      continue;
    }
    inFlag = cp === BLACK_FLAG;

    if (cp === ZWJ || cp === ZWNJ) {
      const shapes = joinerShapes(previous, text.codePointAt(next));
      out.push(shapes ? String.fromCodePoint(cp) : DISPLAY_MARK);
      continue;
    }

    const ch = String.fromCodePoint(cp);
    out.push(FORMAT.test(ch) ? DISPLAY_MARK : ch);
  }

  if (out.length <= limit) return out.join("");

  const kept = out.slice(0, limit - 1);
  // A cut must not leave half of a joined sequence at the end.
  while (kept.length > 0) {
    const last = kept[kept.length - 1].codePointAt(0) as number;
    if (last === ZWJ || last === ZWNJ || last === VARIATION_SELECTOR_16 || isTag(last)) {
      kept.pop();
    } else {
      break;
    }
  }
  return kept.join("") + ELLIPSIS;
}

/** What a program wants to tell the user, with words before it that say so:
 * nobody is to take it for what Tethra says. Empty where nothing can be read. */
export function programMessage(text: string): string {
  const safe = displaySafe(text, 120).trim();
  return safe && `Program message: ${safe}`;
}
