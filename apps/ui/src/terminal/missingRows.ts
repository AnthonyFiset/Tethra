/**
 * Puts back the rows that tmux did not pass on.
 *
 * In a session that runs in tmux the terminal shows what tmux draws. tmux
 * draws once for all that it has read from a pane, and what came and left the
 * screen within that is never drawn: output that comes fast gets to the
 * scrollback with holes, and a row at the edge of a hole may have only its
 * beginning. tmux itself has kept all of it.
 *
 * So the places where rows can be missing are noted while the output is parsed
 * (pure/scrollRuns.ts). Once the output is calm, tmux is asked for the rows it
 * has kept, one question for all the places. Where it is certain which rows
 * belong there (pure/missingRows.ts), they are put in. Where a place stays
 * open, copying says so.
 *
 * The other way round, a pager or an editor leaves rows behind that tmux has
 * never had among its own. Whether a program has the other screen is asked here
 * as well (takenScreen.ts), and once it has given it back, what it has drawn
 * goes for the rows that tmux has in that place (pure/givenBack.ts). Nothing
 * else is ever taken out or moved around.
 *
 * Terminals without tmux have nothing to do with any of this.
 */

import { Terminal, type IBuffer, type IMarker } from "@xterm/xterm";

import type { KeptRowsDto } from "../lib/generated/KeptRowsDto";
import { muxKeptRows } from "../lib/ipc";
import { keepBlocksOver, putBlocksBack, rowsOfBlocks, rowsOfCommands } from "./blocks";
import type { OutputFlow } from "./outputFlow";
import { planGivenBack } from "./pure/givenBack";
import { planFill, type Gap, type Kept, type Plan } from "./pure/missingRows";
import { createScrollRuns, rowsPassedOver, type ScrollRuns, type Stop } from "./pure/scrollRuns";
import { marginsOf, putRows, takeRowsOut, takesRows } from "./scrollbackRows";
import { forgetScreen, isGivenBack, screenTaken, type TakenScreen } from "./takenScreen";
import { lendWidths } from "./unicode";

/** The output is calm after this long without any. */
const CALM_MS = 300;
/** Two questions are this far apart, and ten times as long as one takes. */
const PAUSE_MS = 1000;
/** Less output than this, and tmux has not thrown any of it away. */
const FLOOD = 1024;
/** A place is given up after so many answers that did not settle it. */
const TRIES = 3;
/** Output that came while the host was asked makes its answer useless, but that
 * says nothing about the place. The pause is twice as long each time, so many
 * times. */
const BUSY_MAX = 4;
/** Where the host has not told, it is asked once more with output that comes
 * this much later, and twice as late each time after that. */
const AGAIN_MS = 5000;
const AGAIN_MAX_MS = 300_000;
/** More than the rows the terminal has since the first place are asked for:
 * so many times more, and so many at least. */
const TIMES = 8;
const ROWS_MIN = 1000;
/** Nobody is asked for more than this, whatever the scrollback holds. */
export const ROWS_MAX = 100_000;
/** What has to be the same above a place for it to be that one: so many rows,
 * with so many texts among them. */
const ABOVE = 40;
const ABOVE_TEXTS = 4;
/** The host is asked so soon after tmux has drawn the screen which one a program
 * has, and no output has to stop for it. While it goes on like that the pauses
 * get twice as long each time, so many times. */
const LOOK_MS = 100;
const LOOKS_MAX = 5;
/** How long another width waits for them, and how long after that none does. */
const WIDTH_MS = 400;
const WIDTH_PAUSE_MS = 2000;
/** How long a copy waits for the rows. */
const PATIENCE_MS = 2000;

export interface FillHost {
  sessionId: string;
  terminal: Terminal;
  flow: Pick<OutputFlow, "write" | "after">;
  /** A program has the whole screen. */
  hasScreen(): boolean;
  /** Rows were put in. */
  onFilled(): void;
  /** A place was given up, and tmux has left those rows out. */
  onMissing(): void;
  /** tmux has thrown output away, and has been calm since. Marks of the shell
   * can have been in it. `isCalm`: that is still so. */
  onThrownAway?(isCalm: () => boolean): void;
  /** No program had the other screen of tmux when the host was asked at `at`. */
  onNoOtherScreen?(at: number): void;
  /** The host has said whether the program that runs has it. */
  onScreenTold?(): void;
  /** The backend, which a test replaces. */
  ask?: typeof muxKeptRows;
}

interface Place {
  /** The first row that may not be whole, if the terminal still has it. null:
   * every row above the place is. */
  from: IMarker | null;
  /** The first row below the place. */
  to: IMarker;
  /** The row above that one. Both are noted at the top of the screen, and a
   * client that clears the screen takes the markers on it along. */
  above: IMarker;
  /** Of two things on the same row, the one that was noted first is above. */
  order: number;
  tries: number;
  /** "seen": no row was passed over, it is there for `cut` only. */
  state: "open" | "missing" | "seen";
  /** A program that the app does not know had the screen after it was noted,
   * and may have drawn there itself. */
  covered: boolean;
  /** What is above it and what is below it never stood together in tmux. */
  cut: boolean;
  /** tmux has told all it has, and the place is still open. */
  settled: boolean;
  /** The user has heard of it. */
  told: boolean;
}

/** A place, for a terminal that goes on with the same rows in another window.
 * Its rows are counted from the one the cursor is on upwards. */
export interface MovedPlace {
  from: number;
  to: number;
  cut: boolean;
  seen: boolean;
  /** tmux has told all it has. */
  settled: boolean;
}

/** Rows that were on the screen when a program cleared it. tmux has put them
 * above the screen, where this terminal has none of them. */
interface Cleared {
  /** The row of the terminal that they stood above. */
  above: IMarker;
  rows: string[];
  order: number;
}
/** The newest ones, at the most. */
const CLEARED_MAX = 50;

export interface Filler {
  /** Says in which session of tmux the terminal is; null: in none. */
  setMux(name: string | null): void;
  mux(): string | null;
  write(output: Uint8Array, received: number, onParsed?: () => void): void;
  cut(): void;
  /** tmux empties its history, and for a moment the terminal is not where tmux
   * is: nobody is asked until the function is called that this returns. It is
   * told whether the rows are gone here as well; "more": a program went on
   * printing, and what came before tmux had done it is still here. */
  clearing(): (isCleared: boolean | "more") => void;
  /** Whether another width has to wait a moment: lines that are broken at other
   * places are not found again next to a place where rows are missing, or where
   * some have to go. `then` is called when it need not any more. */
  holdsWidth(then: () => void): boolean;
  settled(limit: number): Promise<void>;
  missingIn(from: number, to: number): boolean;
  /** The places, for another terminal that has the same text. */
  give(): MovedPlace[];
  take(moved: readonly MovedPlace[]): void;
  dispose(): void;
}

const fillers = new Map<string, Filler>();

export function installMissingRows(host: FillHost): Filler {
  const { sessionId, terminal, flow, ask = muxKeptRows } = host;
  let mux: string | null = null;
  let runs: ScrollRuns = createScrollRuns();
  let places: Place[] = [];
  /** The row of the screen that the cursor was left on. */
  let rest = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notBefore = 0;
  /** Where the output began that the oldest open place is in: the cursor was
   * there when the output had been calm for the last time. */
  let begun: { row: IMarker; typed: boolean } | null = null;
  let asking = false;
  /** When the host was asked last. */
  let askedAt = 0;
  /** So many answers in a row were too late. */
  let busy = 0;
  let again = 0;
  let againIn = AGAIN_MS;
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  let lookNotBefore = 0;
  /** For this command the host was asked so many times which screen it has. */
  let looks: { by: TakenScreen["by"]; times: number } | null = null;
  let lastOutput = 0;
  /** Output since it was calm. tmux throws some away where much of it waits
   * for its client, and draws the whole screen after that. */
  let flood = 0;
  let mayRedraw = false;
  let thrownAway = false;
  /** A program that the app does not know has the screen. It says nothing when
   * it gives it back, but tmux draws then. */
  let covered = false;
  let cleared: Cleared[] = [];
  let width = terminal.cols;
  /** So many times it is being cleared by the user. */
  let emptying = 0;
  /** The first row since then, where a program went on printing. */
  let wiped: IMarker | null = null;
  let order = 0;
  /** The row above the screen when tmux last told its rows, how many were above
   * the screen there, and the last of them. */
  let known: { row: IMarker; history: number; above: string[] } | null = null;
  /** tmux clears the first row last, where a program clears from the first
   * place on. */
  let clearing: string[] | null = null;
  let widthHeld = -WIDTH_PAUSE_MS;
  let disposed = false;
  let waiting: (() => void)[] = [];

  /** Another object after a reset. */
  const normalNow = (): IBuffer => terminal.buffer.normal;
  const isOpen = (place: Place): boolean => place.state === "open";
  const hasOpen = (): boolean => places.some(isOpen);
  /** A program has given the screen back, and what it has drawn is there. */
  const leftBehind = (): TakenScreen | null => {
    const screen = screenTaken(sessionId);
    return screen && (screen.has || screen.named) && isGivenBack(screen) ? screen : null;
  };
  const hasWork = (): boolean => hasOpen() || leftBehind() !== null;
  /** Nobody has to wait any longer. */
  const release = (): void => {
    const due = waiting;
    waiting = [];
    for (const then of due) then();
  };
  /** A marker on a row of the normal screen, which is shown. */
  const markRow = (row: number): IMarker => {
    const { baseY, cursorY } = normalNow();
    return terminal.registerMarker(row - baseY - cursorY);
  };
  const drop = (some: ReadonlySet<Place>): void => {
    if (some.size === 0) return;
    for (const { from, to, above } of some) for (const marker of [from, to, above]) marker?.dispose();
    places = places.filter((place) => !some.has(place));
  };
  /** The first row of the place, if the terminal still has it. */
  const firstOf = ({ from, to }: Place): number => {
    const marker = from ?? to;
    return marker.isDisposed ? 0 : marker.line;
  };
  const tidy = (): void => {
    if (terminal.buffer.active.type === "normal") {
      // A terminal that was reset has other rows, and the markers on the old
      // ones are not told.
      const isThere = (marker: IMarker): boolean => !marker.isDisposed && terminal.markers.includes(marker);
      for (const place of places) {
        const { to, above } = place;
        if (to.isDisposed) {
          if (isThere(above)) place.to = markRow(above.line + 1);
        } else if (to.line > 0 && above.line !== to.line - 1) {
          // Rows went in between the two.
          above.dispose();
          place.above = markRow(to.line - 1);
        }
      }
      const last = places.at(-1)?.to;
      if (last && !last.isDisposed && !isThere(last)) drop(new Set(places));
    }
    drop(new Set(places.filter(({ to }) => to.isDisposed)));
  };
  /** There is nothing more to learn from tmux about those that are left. */
  const giveUp = (): void => {
    for (const place of places.filter(isOpen)) {
      place.tries = TRIES;
      place.settled = true;
    }
  };
  /** The answer, or that there is none, was of no use. */
  const inVain = (): false => {
    if (lastOutput >= askedAt) busy += 1;
    else {
      for (const place of places.filter(isOpen)) place.tries += 1;
      const screen = leftBehind();
      if (screen && ++screen.tries >= TRIES) forgetScreen(sessionId);
    }
    return false;
  };
  /** Those that were given up although the host has never told: it did not
   * answer, for instance, while the vault was locked. */
  const takeUpAgain = (): void => {
    if (again === 0 || Date.now() < again) return;
    again = 0;
    for (const place of places) {
      if (place.state !== "missing" || place.settled) continue;
      place.state = "open";
      place.tries = TRIES - 1;
    }
  };

  const note = (rows: number, cut = false): void => {
    if (terminal.buffer.active.type !== "normal" || (!cut && host.hasScreen())) return;
    const { baseY } = normalNow();
    if (baseY === 0) return;
    // Where the window got smaller before tmux had drawn anything, blank rows
    // went up, and tmux knows of none. No output is above them.
    if (baseY <= terminal.rows && textOf(0, baseY).every((text) => text.trim() === "")) return;
    tidy();
    const from = Math.max(0, baseY - rows);
    const last = places.at(-1);
    const between = (cleared.at(-1)?.order ?? 0) > (last?.order ?? 0);
    // Nothing was drawn between the two.
    if (last && !between && last.to.line >= from) {
      last.cut ||= cut;
      if (!cut) {
        last.state = "open";
        last.tries = 0;
        last.settled = false;
      }
      if (last.to.line === baseY) return;
      last.to.dispose();
      last.to = markRow(baseY);
      tidy();
      return;
    }
    places.push({
      from: from < baseY ? markRow(from) : null,
      to: markRow(baseY),
      above: markRow(baseY - 1),
      order: ++order,
      tries: 0,
      state: cut ? "seen" : "open",
      covered: false,
      cut,
      settled: false,
      told: false,
    });
  };

  const reached = (stop: Stop): void => {
    if (disposed || terminal.buffer.active.type !== "normal") return;
    if (stop.kind === "rest") {
      rest = normalNow().cursorY;
      return;
    }
    if (stop.kind === "redraw") {
      mayRedraw = false;
      thrownAway = true;
      note(0);
      return;
    }
    const { top, bottom } = marginsOf(terminal);
    const from = stop.from ?? rest;
    const rows = rowsPassedOver({ rest, from, lines: stop.lines, top, bottom });
    if (rows > 0) note(rows);
  };

  /** The rows of the screen, without those below the last one with text. */
  const onScreen = (): string[] => {
    const { baseY } = normalNow();
    const rows = textOf(baseY, baseY + terminal.rows);
    while (rows.at(-1) === "") rows.pop();
    return rows;
  };
  const forget = (): void => {
    known?.row.dispose();
    known = null;
  };
  const clear = (rows: string[]): void => {
    // Nothing on it has been drawn.
    rest = 0;
    cleared = cleared.filter(({ above }) => !above.isDisposed).slice(1 - CLEARED_MAX);
    if (rows.length > 0) cleared.push({ above: terminal.registerMarker(-normalNow().cursorY), rows, order: ++order });
  };
  const watched = (): boolean =>
    mux !== null && terminal.buffer.active.type === "normal" && normalNow().cursorX === 0 && !host.hasScreen();
  const hooks = [
    terminal.parser.registerCsiHandler({ final: "J" }, ([what]) => {
      clearing = null;
      if ((what === 0 || what === 2) && watched()) {
        // Only a new client does the latter, and it draws the same rows again.
        if (normalNow().cursorY === 0) clear(what === 0 ? onScreen() : []);
        else if (normalNow().cursorY === 1 && what === 0) clearing = onScreen();
      }
      return false;
    }),
    terminal.parser.registerCsiHandler({ final: "K" }, () => {
      if (clearing && watched() && normalNow().cursorY === 0) clear(clearing);
      clearing = null;
      return false;
    }),
    terminal.onResize(({ cols }) => {
      tidy();
      forget();
      // A program that gets the whole window makes it higher, and no more.
      if (cols === width) return;
      width = cols;
      // They would be broken at other places now.
      for (const { above } of cleared) above.dispose();
      cleared = [];
    }),
  ];

  const schedule = (wait = CALM_MS): void => {
    clearTimeout(timer);
    timer = undefined;
    if (disposed || mux === null || !hasWork()) return;
    timer = setTimeout(() => void question(), Math.max(wait, notBefore - Date.now()));
  };
  /** tmux has drawn the screen while a command runs, and it is not known yet
   * whether for a program that has taken it. */
  const isUnsure = (): boolean => {
    const screen = screenTaken(sessionId);
    return screen !== null && screen.unsure && !isGivenBack(screen);
  };
  const look = (): void => {
    if (lookTimer !== undefined || disposed || mux === null || !isUnsure()) return;
    lookTimer = setTimeout(
      () => {
        lookTimer = undefined;
        void whoseScreen();
      },
      Math.max(LOOK_MS, lookNotBefore - Date.now()),
    );
  };

  /** So many rows are asked for at the most. */
  const limitNow = (): number => Math.min(terminal.options.scrollback ?? 0, ROWS_MAX);

  const textOf = (first: number, end: number): string[] => {
    const rows: string[] = [];
    const normal = normalNow();
    for (let row = first; row < end; row++) {
      rows.push(normal.getLine(row)?.translateToString(true) ?? "");
    }
    return rows;
  };
  /** What belongs where, with the rows put in front that were cleared from the
   * screen. */
  const planOver = (
    gaps: readonly Gap[],
    tied: readonly number[],
    since: { row: number; place: number } | null,
    kept: Kept,
    gone: readonly Cleared[],
  ): Plan => {
    const first = Math.max(0, gaps[0].from - kept.rows.length);
    const parts = gone.filter(({ above }) => !above.isDisposed && above.line >= first);
    const rows: string[] = [];
    let next = first;
    for (const { above, rows: more } of parts) {
      rows.push(...textOf(next, above.line), ...more);
      next = above.line;
    }
    rows.push(...textOf(next, normalNow().length));
    const there = (row: number, after = Infinity): number =>
      parts.reduce((sum, { above, rows: more, order }) => {
        const isAbove = above.line < row || (above.line === row && order < after);
        return isAbove ? sum + more.length : sum;
      }, row - first);
    const most = (terminal.options.scrollback ?? 0) + terminal.rows;
    return planFill(
      {
        rows,
        gaps: gaps.map(({ from, to, cut }, i) => {
          const end = there(to, places[i].order);
          return { from: end - (to - from), to: end, cut };
        }),
        screen: terminal.rows,
        most: most + rows.length - normalNow().length,
        tied: new Set(tied.map((row) => there(row))),
        since: since ? { row: there(since.row), place: since.place } : undefined,
        before:
          begun && !begun.row.isDisposed
            ? { row: there(begun.row.line) + (begun.typed ? 1 : 0), gap: places.findIndex(isOpen) }
            : undefined,
        begins: new Set(rowsOfCommands(sessionId).map((row) => there(row))),
        wiped: wiped !== null && terminal.markers.includes(wiped),
      },
      kept,
    );
  };

  /**
   * The row that was the first one of the screen when tmux last told its rows,
   * and where it is now in what tmux has kept. A history that was cleared or
   * has lost its oldest rows counts anew, and nothing says so: the place holds
   * only where the rows above it are still those that were there.
   */
  const sinceKnown = (answer: KeptRowsDto, kept: readonly string[]): { row: number; place: number } | null => {
    if (!known) return null;
    const place = known.history - (answer.history - answer.above);
    const above = known.above.slice(-Math.max(1, place));
    if (place < above.length || place > answer.above) return null;
    if (new Set(above).size < ABOVE_TEXTS) return null;
    if (above.some((text, index) => kept[place - above.length + index] !== text)) return null;
    return { row: known.row.isDisposed ? 0 : known.row.line + 1, place };
  };

  const remember = (answer: KeptRowsDto, keptRows: readonly string[]): void => {
    forget();
    const { baseY } = normalNow();
    if (baseY === 0) return;
    const above = keptRows.slice(Math.max(0, answer.above - ABOVE), answer.above);
    known = { row: markRow(baseY - 1), history: answer.history, above };
  };

  /** What a program has drawn goes, and what tmux has in that place comes
   * there. "done": so it is now. */
  const putBack = (
    screen: TakenScreen,
    answer: KeptRowsDto,
    kept: Terminal,
    keptRows: readonly string[],
  ): "done" | "moved" | "more" | "unsure" => {
    const normal = normalNow();
    const lost = screen.above?.isDisposed ?? false;
    const first = screen.above && !lost ? screen.above.line + 1 : 0;
    const counted = screen.history !== null && screen.cols === terminal.cols;
    // With a line of the app's own among them they are not all from tmux.
    const cuts = places.filter((place) => place.cut).map((place) => place.to.line);
    const isCut = cuts.some((row) => row > first);
    cleared = cleared.filter(({ above }) => !above.isDisposed);
    const plan = isCut
      ? "unsure"
      : planGivenBack(
          {
            rows: { length: normal.length, at: (row) => normal.getLine(row)?.translateToString(true) },
            first,
            since: Math.max(0, ...cuts),
            lost,
            screen: terminal.rows,
            place: counted ? screen.history! - screen.moved : null,
            exact: screen.exact,
            cleared: cleared.map(({ above, rows }) => ({ above: above.line, rows })),
          },
          { rows: keptRows, more: answer.history - answer.above, whole: answer.whole },
        );
    if (typeof plan === "string") return plan;
    const { from, to, put, above, away } = plan;
    // Below the first row all is as tmux has it.
    const right = Math.min(first, from);
    drop(new Set(places.filter((place) => place.to.line >= right)));
    for (const { above } of cleared.slice(away)) above.dispose();
    cleared = cleared.slice(0, away);
    if (from < to || put.from < put.to) {
      const start = above === null || screen.cols !== terminal.cols ? null : above - screen.moved;
      // What is away stays in front of the rows that come.
      const next = cleared.filter(({ above }) => above.line >= from);
      const before = next.length > 0 && from > 0 ? markRow(from - 1) : null;
      putBlocksBack(sessionId, from, start, () => {
        takeRowsOut(terminal, from, to);
        putRows(terminal, kept, [{ gap: { from, to: from }, from: put.from, to: put.to }]);
      });
      for (const piece of next) {
        piece.above.dispose();
        if (!before?.isDisposed) piece.above = markRow(before ? before.line + 1 : 0);
      }
      before?.dispose();
      host.onFilled();
    }
    return "done";
  };

  /** Puts in what is certain. Returns whether more rows could tell more. */
  const settle = (answer: KeptRowsDto, kept: Terminal, rows: number): boolean => {
    tidy();
    if (terminal.buffer.active.type !== "normal" || host.hasScreen()) return false;
    if (answer.cols !== terminal.cols || answer.rows !== terminal.rows) return inVain();
    const all = kept.buffer.normal;
    // A line too many or too few, and no row is where it seems to be.
    const count = all.baseY + all.cursorY + 1;
    if (count !== answer.above + answer.rows) return inVain();
    const keptRows: string[] = [];
    for (let row = 0; row < count; row++) keptRows.push(all.getLine(row)?.translateToString(true) ?? "");

    const screen = leftBehind();
    if (screen) {
      const told = putBack(screen, answer, kept, keptRows);
      if (told === "moved") return inVain();
      if (told === "more" && rows < limitNow()) return true;
      forgetScreen(sessionId);
      tidy();
    }
    if (!hasOpen()) {
      if (screen) remember(answer, keptRows);
      return false;
    }

    // tmux has told its rows before, and those are further up than it did now.
    // With them the place of every later row is known.
    const isAbove =
      known !== null &&
      known.history <= answer.history &&
      known.history - known.above.length < answer.history - answer.above;
    if (isAbove && rows < limitNow()) return true;

    const before = places;
    const gaps: Gap[] = before.map((place) => ({ from: firstOf(place), to: place.to.line, cut: place.cut }));
    const tied = rowsOfBlocks(sessionId);
    const since = sinceKnown(answer, keptRows);
    const told: Kept = {
      rows: keptRows,
      whole: answer.whole,
      enough: answer.above >= (terminal.options.scrollback ?? 0),
      dropped: answer.above === answer.history,
    };
    let plan = planOver(gaps, tied, since, told, cleared);
    if (plan.moved) return inVain();
    if (cleared.length > 0 && gaps.some(({ cut }, gap) => !cut && !plan.closed.includes(gap))) {
      // What was cleared from the screen can be gone from tmux as well: it is as
      // closes the most places. One where a connection was lost never closes.
      const without = planOver(gaps, tied, since, told, []);
      if (without.closed.length >= plan.closed.length) plan = without;
    }
    if (plan.fills.length > 0) {
      const puts = plan.fills.map(({ gap, from, to, over }) => ({
        gap: gaps[gap],
        from,
        to,
        over,
      }));
      keepBlocksOver(sessionId, () => putRows(terminal, kept, puts));
    }
    drop(new Set(plan.closed.map((gap) => before[gap])));
    remember(answer, keptRows);
    tidy();
    busy = 0;
    againIn = AGAIN_MS;
    if (plan.fills.length > 0) host.onFilled();
    if (plan.more && answer.above === rows && hasOpen()) return true;
    giveUp();
    return false;
  };

  /** Resolves once `then` has run behind all that was written so far. */
  const behind = <T>(then: () => T): Promise<T | undefined> =>
    new Promise((resolve) => flow.after(() => resolve(disposed ? undefined : then())));

  /** Asks for so many rows above the screen, and whether a program has the
   * other one. null: there is no answer. */
  const askHost = async (name: string, rows: number): Promise<KeptRowsDto | null> => {
    const screen = screenTaken(sessionId);
    if (screen) screen.unsure = false;
    const answer = await ask(sessionId, name, rows).catch(() => null);
    if (disposed || !answer || !screen || screen !== screenTaken(sessionId)) return answer;
    if (answer.fullScreen) {
      screen.has = true;
      screen.back = false;
      if (answer.cols === screen.cols) screen.history ??= answer.history;
    } else if (screen.has) screen.back = true;
    // Nothing is known of what tmux has drawn since.
    else if (!screen.unsure && !isGivenBack(screen)) forgetScreen(sessionId);
    host.onScreenTold?.();
    return answer;
  };

  const whoseScreen = async (): Promise<void> => {
    const screen = screenTaken(sessionId);
    if (disposed || asking || mux === null || !screen || !isUnsure()) return;
    if (looks?.by !== screen.by) looks = { by: screen.by, times: 0 };
    asking = true;
    const begun = Date.now();
    await askHost(mux, 1);
    asking = false;
    const pause = Math.max(PAUSE_MS, 10 * (Date.now() - begun));
    lookNotBefore = Date.now() + pause * 2 ** Math.min(looks.times, LOOKS_MAX);
    looks.times += 1;
    schedule(Math.max(0, CALM_MS - (Date.now() - lastOutput)));
    look();
  };

  /** Asks for so many rows above the screen. Returns whether more could help. */
  const fetch = async (name: string, rows: number): Promise<boolean> => {
    const answer = await askHost(name, rows);
    if (disposed) return false;
    covered = answer?.fullScreen ?? false;
    if (covered) for (const place of places) place.covered = true;
    if (!answer) return inVain();
    if (covered) return false;
    host.onNoOtherScreen?.(askedAt);
    // Before there is a terminal of that size: the host can say any.
    if (answer.cols !== terminal.cols || answer.rows !== terminal.rows) return inVain();
    // It is never on the page and nobody listens to it: whatever the text is,
    // nothing is answered, opened or copied.
    const kept = new Terminal({
      cols: answer.cols,
      rows: 1,
      scrollback: answer.above + answer.rows,
      allowProposedApi: true,
      logLevel: "off",
    });
    try {
      lendWidths(sessionId, kept);
      await new Promise<void>((done) => kept.write(answer.text, done));
      return (await behind(() => settle(answer, kept, rows))) ?? false;
    } finally {
      kept.dispose();
    }
  };

  const question = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    tidy();
    if (disposed || asking || emptying > 0 || mux === null || !hasWork()) return;
    if (terminal.buffer.active.type !== "normal" || host.hasScreen()) return;
    asking = true;
    const begun = (askedAt = Date.now());
    const name = mux;
    const limit = limitNow();
    const first = places.find(isOpen);
    const since = first ? normalNow().length - firstOf(first) : 0;
    // With nothing left of what was before, all that there is room for.
    const rows = leftBehind()?.above?.isDisposed ? limit : Math.min(limit, Math.max(ROWS_MIN, since * TIMES));
    try {
      let more = await fetch(name, rows);
      if (more && rows < limit) more = await fetch(name, limit);
      if (more) giveUp();
    } catch (reason) {
      console.warn("[tethra] rows that tmux kept could not be put in", reason);
      for (const place of places.filter(isOpen)) place.tries += 1;
    } finally {
      asking = false;
      const pause = Math.max(PAUSE_MS, 10 * (Date.now() - begun));
      notBefore = Date.now() + pause * 2 ** Math.min(busy, BUSY_MAX);
    }
    if (disposed) return;
    if (thrownAway && !covered && lastOutput < begun) {
      thrownAway = false;
      const since = lastOutput;
      host.onThrownAway?.(() => lastOutput === since);
    }
    const given = places.filter((place) => isOpen(place) && place.tries >= TRIES);
    for (const place of given) place.state = "missing";
    if (given.some((place) => !place.settled)) {
      again = Date.now() + againIn;
      againIn = Math.min(2 * againIn, AGAIN_MAX_MS);
    }
    // Where the connection was lost the line of the app says what is missing.
    if (given.some((place) => !place.covered && !place.cut && !place.told)) host.onMissing();
    for (const place of given) place.told = true;
    if (!hasWork()) release();
    else if (!covered) schedule(Math.max(0, CALM_MS - (Date.now() - lastOutput)));
    look();
  };

  const filler: Filler = {
    setMux(name) {
      if (mux === name) return;
      mux = takesRows(terminal) ? name : null;
      runs = createScrollRuns();
    },
    mux: () => mux,
    write(output, received, onParsed) {
      if (mux === null) {
        flow.write(output, received, onParsed);
        return;
      }
      const now = Date.now();
      if (now - lastOutput >= CALM_MS) {
        flow.after(() => {
          if (disposed || hasOpen() || terminal.buffer.active.type !== "normal") return;
          begun?.row.dispose();
          // The command is on that row, and it is older than what it prints.
          begun = { row: terminal.registerMarker(0), typed: normalNow().cursorX > 0 };
        });
      }
      flood = now - lastOutput < CALM_MS ? flood + output.length : output.length;
      lastOutput = now;
      mayRedraw ||= flood > FLOOD;
      let done = 0;
      for (const stop of runs.read(output, mayRedraw)) {
        flow.write(output.subarray(done, stop.at), 0, () => undefined);
        flow.after(() => reached(stop));
        done = stop.at;
      }
      flow.write(output.subarray(done), received, () => {
        onParsed?.();
        takeUpAgain();
        if (hasWork()) schedule();
        look();
      });
    },
    cut() {
      flow.after(() => {
        for (const place of places) place.tries = 0;
        forget();
        note(0, true);
      });
    },
    clearing() {
      emptying += 1;
      return (isCleared) => {
        emptying -= 1;
        if (disposed) return;
        if (isCleared) {
          forget();
          for (const { above } of cleared) above.dispose();
          cleared = [];
          tidy();
          for (const place of places) place.tries = 0;
          wiped?.dispose();
          wiped = isCleared === "more" && terminal.buffer.active.type === "normal" ? markRow(0) : null;
        }
        if (emptying > 0) return;
        if (hasWork()) schedule();
        else release();
      };
    },
    holdsWidth(then) {
      tidy();
      const since = Date.now() - widthHeld;
      if (since < WIDTH_MS && hasWork()) return true;
      if (mux === null || !hasWork() || since < WIDTH_PAUSE_MS) return false;
      widthHeld = Date.now();
      void filler.settled(WIDTH_MS).then(() => {
        widthHeld -= WIDTH_MS;
        if (!disposed) then();
      });
      return true;
    },
    settled(limit) {
      if (mux === null) return Promise.resolve();
      return new Promise((resolve) => {
        const late = setTimeout(resolve, limit);
        flow.after(() => {
          tidy();
          takeUpAgain();
          waiting.push(() => {
            clearTimeout(late);
            resolve();
          });
          if (!hasWork()) return release();
          notBefore = 0;
          if (!asking) void question();
        });
      });
    },
    missingIn(from, to) {
      tidy();
      return places.some((place) => place.state !== "seen" && place.to.line > from && firstOf(place) <= to);
    },
    give() {
      tidy();
      const { baseY, cursorY } = normalNow();
      const up = (row: number): number => baseY + cursorY - row;
      return places.map((place) => {
        const { to, cut, state, settled } = place;
        return { from: up(firstOf(place)), to: up(to.line), cut, seen: state === "seen", settled };
      });
    },
    take(moved) {
      if (mux === null || terminal.buffer.active.type !== "normal") return;
      const { baseY, cursorY } = normalNow();
      const cursor = baseY + cursorY;
      for (const { from, to, cut, seen, settled } of moved) {
        // Nothing is above the first row.
        if (to >= cursor) continue;
        places.push({
          from: from > to ? markRow(Math.max(0, cursor - from)) : null,
          to: markRow(cursor - to),
          above: markRow(cursor - to - 1),
          order: ++order,
          tries: 0,
          state: seen ? "seen" : settled ? "missing" : "open",
          covered: false,
          cut,
          settled,
          told: settled,
        });
      }
      tidy();
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(lookTimer);
      release();
      drop(new Set(places));
      begun?.row.dispose();
      wiped?.dispose();
      for (const hook of hooks) hook.dispose();
      if (fillers.get(sessionId) === filler) fillers.delete(sessionId);
    },
  };
  fillers.set(sessionId, filler);
  return filler;
}

/** Say in which session of tmux the app has started a terminal's shell. */
export function setSessionMux(sessionId: string, name: string | null): void {
  fillers.get(sessionId)?.setMux(name);
}

/** The rows above the screen and those on it never stood together in tmux. */
export function noteCut(sessionId: string): void {
  fillers.get(sessionId)?.cut();
}

/**
 * Resolves when every row that can be put in is there, at once where none is
 * missing, and in any case after `limit` milliseconds.
 */
export function rowsSettled(sessionId: string, limit = PATIENCE_MS): Promise<void> {
  return fillers.get(sessionId)?.settled(limit) ?? Promise.resolve();
}

/** Where rows are missing in a session, for the window it goes to. */
export function givePlaces(sessionId: string): MovedPlace[] {
  return fillers.get(sessionId)?.give() ?? [];
}

/** A session has come with its text, which is parsed, and with these places. */
export function takePlaces(sessionId: string, places: readonly MovedPlace[]): void {
  fillers.get(sessionId)?.take(places);
}

/** Whether rows can be missing between these rows of a session. */
export function rowsMissing(sessionId: string, from: number, to: number): boolean {
  return fillers.get(sessionId)?.missingIn(from, to) ?? false;
}
