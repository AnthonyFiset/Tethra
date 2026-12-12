// Reads the parts of a TrueType file that the tests of the glyph font look at.
// Outlines of simple glyphs only: the font has no composite glyphs.
import { readFileSync } from "node:fs";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Glyph {
  readonly advance: number;
  readonly leftSideBearing: number;
  /** The points of every contour. Empty for a glyph without ink. */
  readonly contours: ReadonlyArray<readonly Point[]>;
}

export interface TrueTypeFont {
  readonly unitsPerEm: number;
  readonly hhea: { readonly ascent: number; readonly descent: number; readonly lineGap: number };
  readonly os2: {
    readonly typoAscender: number;
    readonly typoDescender: number;
    readonly typoLineGap: number;
    readonly winAscent: number;
    readonly winDescent: number;
  };
  /** The glyph index of every character the font maps. */
  readonly characters: ReadonlyMap<number, number>;
  readonly glyphs: readonly Glyph[];
}

export function readTrueType(path: string): TrueTypeFont {
  const bytes = readFileSync(path);
  const file = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const tables = new Map<string, DataView>();
  for (let i = 0; i < file.getUint16(4); i++) {
    const record = 12 + i * 16;
    const tag = bytes.toString("latin1", record, record + 4);
    const start = file.byteOffset + file.getUint32(record + 8);
    tables.set(tag, new DataView(file.buffer, start, file.getUint32(record + 12)));
  }
  const table = (tag: string): DataView => {
    const found = tables.get(tag);
    if (!found) throw new Error(`${path} has no ${tag} table`);
    return found;
  };

  const head = table("head");
  const hhea = table("hhea");
  const os2 = table("OS/2");
  const glyphCount = table("maxp").getUint16(4);
  const outlines = readOutlines(table("glyf"), table("loca"), glyphCount, head.getInt16(50) === 1);
  const hmtx = table("hmtx");
  const advances = hhea.getUint16(34);

  return {
    unitsPerEm: head.getUint16(18),
    hhea: { ascent: hhea.getInt16(4), descent: hhea.getInt16(6), lineGap: hhea.getInt16(8) },
    os2: {
      typoAscender: os2.getInt16(68),
      typoDescender: os2.getInt16(70),
      typoLineGap: os2.getInt16(72),
      winAscent: os2.getUint16(74),
      winDescent: os2.getUint16(76),
    },
    characters: readCharacters(table("cmap")),
    glyphs: outlines.map((contours, index) => ({
      // Glyphs after the last advance share it and store only their bearing.
      advance: hmtx.getUint16(Math.min(index, advances - 1) * 4),
      leftSideBearing:
        index < advances
          ? hmtx.getInt16(index * 4 + 2)
          : hmtx.getInt16(advances * 4 + (index - advances) * 2),
      contours,
    })),
  };
}

function readCharacters(cmap: DataView): Map<number, number> {
  const characters = new Map<number, number>();
  for (let i = 0; i < cmap.getUint16(2); i++) {
    const at = cmap.getUint32(4 + i * 8 + 4);
    const format = cmap.getUint16(at);
    if (format !== 4) throw new Error(`character map format ${format} is not read here`);
    const segments = cmap.getUint16(at + 6) / 2;
    const ends = at + 14;
    const starts = ends + segments * 2 + 2;
    const deltas = starts + segments * 2;
    const offsets = deltas + segments * 2;
    for (let s = 0; s < segments; s++) {
      const first = cmap.getUint16(starts + s * 2);
      const last = cmap.getUint16(ends + s * 2);
      const delta = cmap.getUint16(deltas + s * 2);
      const offsetAt = offsets + s * 2;
      const offset = cmap.getUint16(offsetAt);
      for (let code = first; code <= last && code !== 0xffff; code++) {
        let glyph = code;
        if (offset !== 0) glyph = cmap.getUint16(offsetAt + offset + (code - first) * 2);
        if (offset === 0 || glyph !== 0) glyph = (glyph + delta) & 0xffff;
        if (glyph !== 0) characters.set(code, glyph);
      }
    }
  }
  return characters;
}

function readOutlines(
  glyf: DataView,
  loca: DataView,
  glyphCount: number,
  longOffsets: boolean,
): Point[][][] {
  const offset = (i: number): number =>
    longOffsets ? loca.getUint32(i * 4) : loca.getUint16(i * 2) * 2;
  const glyphs: Point[][][] = [];
  for (let i = 0; i < glyphCount; i++) {
    glyphs.push(offset(i) === offset(i + 1) ? [] : readContours(glyf, offset(i)));
  }
  return glyphs;
}

const X_SHORT = 2;
const Y_SHORT = 4;
const REPEAT = 8;
const X_SAME_OR_POSITIVE = 16;
const Y_SAME_OR_POSITIVE = 32;

function readContours(glyf: DataView, start: number): Point[][] {
  const contourCount = glyf.getInt16(start);
  if (contourCount < 0) throw new Error("composite glyphs are not read here");
  let at = start + 10;
  const ends: number[] = [];
  for (let i = 0; i < contourCount; i++, at += 2) ends.push(glyf.getUint16(at));
  at += 2 + glyf.getUint16(at); // the glyph's instructions

  const pointCount = contourCount === 0 ? 0 : ends[contourCount - 1] + 1;
  const flags: number[] = [];
  while (flags.length < pointCount) {
    const flag = glyf.getUint8(at++);
    flags.push(flag);
    if (flag & REPEAT) {
      for (let repeat = glyf.getUint8(at++); repeat > 0; repeat--) flags.push(flag);
    }
  }
  const coordinates = (short: number, sameOrPositive: number): number[] => {
    let value = 0;
    return flags.map((flag) => {
      if (flag & short) {
        const step = glyf.getUint8(at++);
        value += flag & sameOrPositive ? step : -step;
      } else if (!(flag & sameOrPositive)) {
        value += glyf.getInt16(at);
        at += 2;
      }
      return value;
    });
  };
  const xs = coordinates(X_SHORT, X_SAME_OR_POSITIVE);
  const ys = coordinates(Y_SHORT, Y_SAME_OR_POSITIVE);
  const points = xs.map((x, i) => ({ x, y: ys[i] }));
  return ends.map((end, i) => points.slice(i === 0 ? 0 : ends[i - 1] + 1, end + 1));
}
