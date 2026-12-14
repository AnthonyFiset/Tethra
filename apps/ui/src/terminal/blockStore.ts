import type { IMarker, Terminal } from "@xterm/xterm";

// Where the rows of old commands are. xterm moves a marker with its row, and
// every marker costs time for every line that a full scrollback drops: with
// three for each of 2,000 commands a long output parses several times slower.
// The rows above the screen are never written again. What can still happen to
// them is that the oldest are dropped, that another width lays them out anew,
// and that all of them are wiped. One marker is enough to follow that.

/** A row of the normal screen or its scrollback that is followed wherever it
 * goes. A marker of the terminal is one. */
export interface RowAnchor {
  /** Its row now; below zero once it is gone. */
  readonly line: number;
  readonly isDisposed: boolean;
  dispose(): void;
}

/** Moves a marker of the terminal in place. Its row is read-only in xterm's
 * types and a plain field in the object behind them. A new marker would not do:
 * while the alternate screen is shown none can be set on the normal one, and
 * one that is off when the width changes again is moved by a wrong number. A
 * row that `ScrollbackRows` follows is none: `shift` puts all of those right. */
export function lower(marker: RowAnchor, by: number): void {
  if (marker instanceof HeldRow || marker.isDisposed) return;
  (marker as { line: number }).line += by;
}

/**
 * Tells how far xterm puts its markers wrong. Where a narrower terminal lays a
 * full scrollback out anew, it takes the rows that are added above the oldest
 * line that stays for rows it dropped, and every marker ends up that many rows
 * too high. The line the cursor is in is never laid out anew, so a marker on
 * the cursor's row is off by just that number.
 */
export class MarkerCheck {
  private probe: IMarker | null = null;
  private cols = 0;

  constructor(private readonly terminal: Terminal) {}

  /** Has to be called after everything that is written, and before the
   * alternate screen is shown. */
  follow(): void {
    const { active } = this.terminal.buffer;
    if (active.type !== "normal") return;
    this.cols = this.terminal.cols;
    if (this.probe?.line === active.baseY + active.cursorY) return;
    this.probe?.dispose();
    this.probe = this.terminal.registerMarker(0);
  }

  /** The rows that have to be added to every marker, once after each change of
   * the width. Has to be called at once, before anything is written. */
  missing(): number {
    const { cols, buffer } = this.terminal;
    if (cols === this.cols) return 0;
    this.cols = cols;
    if (!this.probe || this.probe.isDisposed) return 0;
    const missing = buffer.normal.baseY + buffer.normal.cursorY - this.probe.line;
    lower(this.probe, missing);
    return missing;
  }

  clear(): void {
    this.probe?.dispose();
    this.probe = null;
  }
}

export class HeldRow implements RowAnchor {
  gone = false;
  constructor(
    private readonly rows: ScrollbackRows,
    /** The line of text it is in, counted from any one line downwards. A line
     * stays one line at every width. */
    public textLine: number,
    /** Cells from the start of that line to the start of the row. */
    public cells: number,
    /** Its row when the rows were last counted. */
    public at: number,
  ) {}
  get line(): number {
    return this.rows.rowOf(this);
  }
  get isDisposed(): boolean {
    return this.line < 0;
  }
  dispose(): void {
    if (this.gone) return;
    this.gone = true;
    this.rows.released();
  }
}

/** Rows of the scrollback that are followed with one marker between them. */
export class ScrollbackRows {
  /** On the first row of the newest line that is held. */
  private marker: IMarker | null = null;
  private markerLine = 0;
  /** The row the marker had when the rows were last counted. */
  private markerAt = 0;
  /** The width they were counted at. */
  private cols = 0;
  /** Oldest first. */
  private held: HeldRow[] = [];
  private free = 0;

  constructor(private readonly terminal: Terminal) {}

  /**
   * Follows `row` from now on. It has to be above the screen, and not above a
   * row that is held already. null when it cannot be held: the line it is in
   * has lost its start, or the alternate screen is shown, where no marker can
   * be set.
   */
  hold(row: number): RowAnchor | null {
    const { active, normal } = this.terminal.buffer;
    if (active.type !== "normal" || row < 0 || row >= normal.baseY) return null;
    this.count();
    const start = this.startOf(row);
    if (start === null) return null;
    let textLine = this.markerLine + 1;
    if (this.marker) {
      const from = this.marker.line;
      if (start < from) return null;
      textLine = this.markerLine;
      for (let at = from + 1; at <= start; at++) if (!this.isWrapped(at)) textLine += 1;
    }
    this.standOn(start, textLine);
    const cells = (row - start) * this.terminal.cols;
    const held = new HeldRow(this, textLine, cells, row + this.markerAt - start);
    this.held.push(held);
    return held;
  }

  /**
   * Has to be called when rows of the scrollback may have come back onto the
   * screen, after those rows were let go: the marker must not be on a row that
   * a program can erase.
   */
  retreat(): void {
    this.count();
    let newest = this.held.length - 1;
    while (newest >= 0 && this.held[newest].gone) newest -= 1;
    const last = this.held[newest];
    // What is held next is in their place: the list has to stay in order.
    this.free -= this.held.length - 1 - newest;
    this.held.length = newest + 1;
    if (!last) {
      this.clear();
      return;
    }
    const start = this.startOf(this.rowOf(last));
    if (start !== null) this.standOn(start, last.textLine);
  }

  /** xterm has put the marker this many rows too high. */
  shift(missing: number): void {
    if (this.marker) lower(this.marker, missing);
  }

  /** Where the held rows are, for rows that are put between them. */
  places(): Map<HeldRow, number> {
    return new Map(this.held.filter((row) => !row.gone).map((row) => [row, this.rowOf(row)]));
  }

  /** Other rows were put in between: every held row is on the one that `places`
   * says now. */
  moveTo(places: ReadonlyMap<HeldRow, number>): void {
    const held = this.held.filter((row) => !row.gone && (places.get(row) ?? -1) >= 0);
    for (const row of this.held) row.gone ||= (places.get(row) ?? -1) < 0;
    const newest = held.at(-1);
    const start = newest ? this.startOf(places.get(newest) ?? -1) : null;
    this.held = held;
    this.free = 0;
    if (start === null) {
      this.clear();
      return;
    }
    this.marker?.dispose();
    this.marker = null;
    this.standOn(start, 0);
    let left = held.length - 1;
    for (let row = start, textLine = 0; row >= 0 && left >= 0; row--) {
      if (this.isWrapped(row)) continue;
      for (; left >= 0; left--) {
        const at = places.get(held[left]) ?? -1;
        if (at < row) break;
        held[left].textLine = textLine;
        held[left].cells = (at - row) * this.cols;
        held[left].at = at;
      }
      textLine -= 1;
    }
    held.slice(0, left + 1).forEach((row) => row.dispose());
  }

  /** Nothing is held any more. */
  clear(): void {
    for (const row of this.held) row.gone = true;
    this.held = [];
    this.free = 0;
    this.marker?.dispose();
    this.marker = null;
  }

  /** How many rows are kept in mind, with those that are let go and not
   * forgotten yet. */
  get size(): number {
    return this.held.length;
  }

  /** For `HeldRow`. */
  rowOf(row: HeldRow): number {
    if (!row.gone) this.count();
    if (row.gone || !this.marker) return -1;
    return Math.max(-1, row.at - this.markerAt + this.marker.line);
  }

  /** For `HeldRow`: one more was let go. */
  released(): void {
    this.free += 1;
    if (this.free < 64 || this.free * 2 < this.held.length) return;
    this.held = this.held.filter((row) => !row.gone);
    this.free = 0;
  }

  private isWrapped(row: number): boolean {
    return Boolean(this.terminal.buffer.normal.getLine(row)?.isWrapped);
  }

  /** The first row of the line of text `row` is in; null when it is gone. */
  private startOf(row: number): number | null {
    let start = row;
    while (start > 0 && this.isWrapped(start)) start -= 1;
    return this.isWrapped(start) ? null : start;
  }

  /** Puts the marker on `start`, the first row of `textLine`. */
  private standOn(start: number, textLine: number): void {
    const before = this.marker;
    if (before && before.line === start) return;
    const { baseY, cursorY } = this.terminal.buffer.normal;
    this.marker = this.terminal.registerMarker(start - (baseY + cursorY));
    // The rows were counted when the old marker had the row `markerAt`.
    this.markerAt = before ? this.markerAt + start - before.line : start;
    this.markerLine = textLine;
    this.cols = this.terminal.cols;
    before?.dispose();
  }

  /** Counts the rows anew where the width is another than it was. */
  private count(): void {
    if (!this.marker) return;
    if (this.marker.isDisposed) {
      // Its row left the scrollback, and every row above it did before.
      this.clear();
      return;
    }
    const { cols } = this.terminal;
    if (cols === this.cols) return;
    this.cols = cols;
    this.markerAt = this.marker.line;
    let left = this.held.length - 1;
    let textLine = this.markerLine;
    for (let row = this.marker.line; row >= 0 && left >= 0; row--) {
      if (this.isWrapped(row)) continue;
      for (; left >= 0 && this.held[left].textLine === textLine; left--) {
        this.held[left].at = row + Math.floor(this.held[left].cells / cols);
      }
      textLine -= 1;
    }
    // What is above the first line that is whole has lost its start.
    this.held.slice(0, left + 1).forEach((row) => row.dispose());
  }
}
