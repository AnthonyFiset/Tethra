/**
 * Characters made of several code points, most of them emoji: a family joined
 * by zero-width joiners, a hand with a skin tone, a flag made of two letters,
 * a sign that a selector turns into an emoji. Two questions are answered here:
 * which pieces of a row are one such character, so that it is drawn as one,
 * and how many cells it takes in a terminal that tmux draws.
 *
 * There is no one answer to the second question. The line editors of zsh and
 * bash and most plain programs add up the widths of the code points: a family
 * of three is six cells. tmux makes one character of them and gives it two.
 * Whoever moves the cursor has to be believed, or everything that follows on
 * the row stands in the wrong column.
 */

const ZWJ = 0x200d;
const EMOJI_SELECTOR = 0xfe0f;

/** A code point that makes one character of what stands before it and itself. */
const JOINS = /[\u200d\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u;

/** The same for one code point. */
export function joinsCharacters(code: number): boolean {
  return (
    code === ZWJ ||
    (code >= 0x1f3fb && code <= 0x1f3ff) ||
    (code >= 0x1f1e6 && code <= 0x1f1ff)
  );
}

let segmenter: Intl.Segmenter | undefined;

/**
 * The characters of `text` that a joiner, a skin tone or a pair of flag
 * letters holds together, as ranges of string indexes. A row without any
 * costs one look through it.
 */
export function clusterRanges(text: string): Array<[start: number, end: number]> {
  if (!JOINS.test(text)) return [];
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const ranges: Array<[number, number]> = [];
  for (const { segment, index } of segmenter.segment(text)) {
    // A single code point is in one cell already.
    if (segment.length > 2 && JOINS.test(segment)) ranges.push([index, index + segment.length]);
  }
  return ranges;
}

type Ranges = ReadonlyArray<readonly [first: number, last: number]>;

function within(ranges: Ranges, code: number): boolean {
  // Nearly every character that is asked for comes before the first emoji.
  if (code < ranges[0][0]) return false;
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (code < ranges[middle][0]) high = middle - 1;
    else if (code > ranges[middle][1]) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * Single code points that tmux gives two cells and the Unicode 11 table one:
 * emoji that are younger than the table, and the nine that tmux widens by
 * itself. Measured with tmux 3.7b.
 */
const WIDE_IN_TMUX: Ranges = [
  [0x261d, 0x261d], [0x26f9, 0x26f9], [0x270c, 0x270d],
  [0x1f3cb, 0x1f3cc], [0x1f574, 0x1f575], [0x1f590, 0x1f590],
  [0x1f6d5, 0x1f6d8], [0x1f6dc, 0x1f6df], [0x1f6fb, 0x1f6fc],
  [0x1f7f0, 0x1f7f0], [0x1f90c, 0x1f90c], [0x1f972, 0x1f972],
  [0x1f977, 0x1f979], [0x1f9a3, 0x1f9a4], [0x1f9ab, 0x1f9ad],
  [0x1f9cb, 0x1f9cc], [0x1fa70, 0x1faff],
];

/**
 * The emoji with which tmux joins a skin tone. It leaves the tone of the
 * others, such as a raised fist or a runner, a character of its own with two
 * more cells, and so they have to have them here. Measured with tmux 3.7b.
 */
const TAKES_TONE_IN_TMUX: Ranges = [
  [0x1f44b, 0x1f450], [0x1f466, 0x1f469], [0x1f46e, 0x1f46e],
  [0x1f470, 0x1f478], [0x1f47c, 0x1f47c], [0x1f481, 0x1f483],
  [0x1f485, 0x1f487], [0x1f4aa, 0x1f4aa], [0x1f575, 0x1f575],
  [0x1f57a, 0x1f57a], [0x1f590, 0x1f590], [0x1f595, 0x1f596],
  [0x1f645, 0x1f647], [0x1f64b, 0x1f64f], [0x1f6b4, 0x1f6b6],
  [0x1f926, 0x1f926], [0x1f937, 0x1f939], [0x1f93d, 0x1f93e],
  [0x1f9b5, 0x1f9b6], [0x1f9b8, 0x1f9b9], [0x1f9cd, 0x1f9cf],
  [0x1f9d1, 0x1f9df],
];

/**
 * What tmux goes by when it joins a character with the next one: the code
 * point it begins with, whatever has been joined with it since.
 */
const enum Kind {
  Other = 0,
  TakesTone = 1,
  /** A skin tone that had nothing to join. It joins an emoji that takes one. */
  Tone = 2,
  /** One letter of a flag. */
  HalfFlag = 3,
}

/** The most bytes tmux keeps of one character. What has no room is not joined. */
const ROOM = 32;

/**
 * The form in which xterm keeps what it knows of the character before the
 * cursor: a bit for "belongs to the one before it", two for the width, and
 * the rest for a state of our own: the kind, whether the character ends in a
 * joiner, and its length in bytes.
 */
function properties(
  kind: Kind,
  width: number,
  joined: boolean,
  bytes: number,
  joiner = false,
): number {
  return (
    (bytes << 6) | ((joiner ? 1 : 0) << 5) | (kind << 3) | (width << 1) | (joined ? 1 : 0)
  );
}

/** A character of plain ASCII. It joins nothing, and nearly all output is it. */
export const NARROW = properties(Kind.Other, 1, false, 1);

function utf8Bytes(code: number): number {
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/**
 * How `code` is written after a character with the properties `preceding` (0:
 * none), in a terminal that tmux draws. `tableWidth` is the width of a code
 * point that nothing joins.
 *
 * A joiner, a skin tone and the second letter of a flag change nothing of the
 * character's width, however many follow each other, and the emoji selector
 * makes every character two cells wide. After a joiner tmux adds whatever
 * comes, unless it is plain ASCII or the character has grown too long: the
 * last skin tone of two people who kiss stands by itself.
 *
 * A character that is in the last column when it becomes wider stays there:
 * `canWiden` says no. xterm would carry it to the next row, and on the last
 * row of the screen push everything up by one.
 */
export function tmuxProperties(
  code: number,
  preceding: number,
  tableWidth: (code: number) => number,
  canWiden: () => boolean = () => true,
): number {
  if (code >= 0x20 && code < 0x7f) return NARROW;

  const kind: Kind = (preceding >> 3) & 3;
  const before = (preceding >> 1) & 3;
  const afterJoiner = ((preceding >> 5) & 1) === 1;
  const length = preceding >> 6;
  const own = utf8Bytes(code);
  const bytes = length + own;
  const fits = bytes <= ROOM;
  const widened = (): number => (before === 2 || canWiden() ? 2 : before);

  const width =
    code === EMOJI_SELECTOR || code === ZWJ
      ? 0
      : within(WIDE_IN_TMUX, code)
        ? 2
        : tableWidth(code);
  if (width === 0) {
    if (before === 0) return properties(kind, 0, false, own);
    // tmux leaves out what has no room. It takes no cell here either.
    if (!fits) return properties(kind, before, true, length, afterJoiner);
    if (code === EMOJI_SELECTOR) return properties(kind, widened(), true, bytes);
    return properties(kind, before, true, bytes, code === ZWJ);
  }

  const halfFlag = code >= 0x1f1e6 && code <= 0x1f1ff;
  const tone = code >= 0x1f3fb && code <= 0x1f3ff;
  const takesTone = within(TAKES_TONE_IN_TMUX, code);
  if (before > 0 && fits) {
    if (kind === Kind.HalfFlag && halfFlag) return properties(Kind.Other, widened(), true, bytes);
    if (
      afterJoiner ||
      (kind === Kind.TakesTone && tone) ||
      (kind === Kind.Tone && takesTone)
    ) {
      return properties(kind, before, true, bytes);
    }
  }
  const next = halfFlag
    ? Kind.HalfFlag
    : tone
      ? Kind.Tone
      : takesTone
        ? Kind.TakesTone
        : Kind.Other;
  return properties(next, width, false, own);
}
