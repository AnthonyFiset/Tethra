// The overlay of one terminal: what stands beside and over its rows.
//
// Which rows are replaced, and what is said there, is decided in blockModel.ts
// without the page; this file makes elements of it. Every block on screen has
// elements of its own for as long as it is on screen. They are moved with their
// rows and written to only where something is different from what they say, so
// output that changes nothing about a block leaves its elements alone: a button
// keeps the focus, a tooltip stays open, and nothing is laid out anew.

import type { IMarker, Terminal } from "@xterm/xterm";
import { drawBlockIcon, type BlockIconName } from "./blockIcons";
import { blockNumber } from "./blockChoice";
import { focusButton, type BlockSurface } from "./blockKeys";
import {
  actionsOnSeveral,
  requestBlockMenu,
  runBlockAction,
  type SeveralActions,
} from "./blockMenuBridge";
import {
  cachedGrid,
  chromeViewOf,
  describeBlock,
  drawingAt,
  drawingsOf,
  endedText,
  gridOf,
  headerText,
  headerWords,
  labelOf,
  metaSize,
  outputLines,
  placeBanner,
  planChrome,
  rowEnd,
  statusText,
  toolsInHeader,
  toolsPlace,
  untilNextSecond,
  waitingFrom,
  type BlockActionId,
  type BlockDrawing,
  type BlockTool,
  type ChromeView,
  type GridReader,
  type HeaderLine,
  type HeaderText,
  type ToolsPlace,
} from "./blockModel";
import {
  blockEntry,
  chooseBlock,
  chosenBlocks,
  endChoice,
  hasChoice,
  stepChoice,
  type BlockChromeEntry,
  type BlockChromeSnapshot,
} from "./blocks";
import { drawnPieces } from "./pure/characters";
import { programMessage } from "./pure/displaySafe";
import { freeRows, freeRowsThatCount, rowsDown, type FreeRows } from "./pure/rowsPlace";
import type { FindMatch } from "./find";
import { selectedColumns, selectsColumns } from "./selectedText";
import { columnOf, wordsBetween } from "./shownRows";
import { createRowsStage, rendererRowHeight, type RowsStage } from "./rowsStage";

/** Where the terminal's rows are, in CSS pixels from the overlay's top left. */
export interface RowFrame {
  /** Edge above each row on screen, and below the last one. */
  edges: number[];
  left: number;
  width: number;
  rowHeight: number;
  /** Size of the overlay itself. */
  rootWidth: number;
  rootHeight: number;
  /** Top of the overlay in the window, where pointer positions count from. */
  rootTop: number;
}

/**
 * Measures the rows once for a whole drawing. The rows the browser laid out
 * are what counts: their height is rounded, and the renderer's own number,
 * added up over a screen, ends a visible distance off. Where a renderer draws
 * without row elements, or they are not one below the other, that number is
 * what there is. Edges are put on whole device pixels, as the browser does with
 * the rows' own boxes: between two of them an edge is drawn blurred.
 */
export function measureRows(root: HTMLElement, terminal: Terminal): RowFrame | null {
  const rootRect = root.getBoundingClientRect();
  const screen = terminal.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
  const count = terminal.rows;
  if (!screen || screen.width === 0 || screen.height === 0 || count <= 0) return null;

  let { top, left, width } = screen;
  let rowHeight = rendererRowHeight(terminal) ?? screen.height / count;
  const rows = terminal.element?.querySelector(".xterm-rows");
  if (rows?.childElementCount === count) {
    const first = rows.firstElementChild?.getBoundingClientRect();
    const last = rows.lastElementChild?.getBoundingClientRect();
    const own = first && last ? (last.bottom - first.top) / count : 0;
    if (first && Math.abs(own - rowHeight) < 1 && Math.abs(first.height - own) < 1) {
      ({ top, left, width } = first);
      rowHeight = own;
    }
  }
  // The overlay's own corner is put on a device pixel before its elements are
  // moved, so they have to be moved by a whole number of them.
  const dpr = window.devicePixelRatio || 1;
  const corner = Math.round(rootRect.top * dpr);
  const edges: number[] = [];
  for (let row = 0; row <= count; row++) {
    edges.push((Math.round((top + row * rowHeight) * dpr) - corner) / dpr);
  }
  return {
    edges,
    left: left - rootRect.left,
    width,
    rowHeight,
    rootWidth: rootRect.width,
    rootHeight: rootRect.height,
    rootTop: rootRect.top,
  };
}

/** Whether a press selects text also while a program has the mouse: with Option
 * or Shift, as xterm has it on this system. */
function selectsAnyway(terminal: Terminal, event: MouseEvent): boolean {
  const own = terminal as { _core?: { _selectionService?: { shouldForceSelection?(event: MouseEvent): boolean } } };
  return own._core?._selectionService?.shouldForceSelection?.(event) ?? false;
}

/** Whether any of the element can be seen. A session behind another one keeps
 * its place and its size and is transparent. */
export function isShown(el: HTMLElement): boolean {
  if (typeof el.checkVisibility === "function") {
    return el.checkVisibility({
      checkOpacity: true,
      checkVisibilityCSS: true,
      opacityProperty: true,
      visibilityProperty: true,
    });
  }
  return el.getClientRects().length > 0 && el.closest('[aria-hidden="true"]') === null;
}

/** An element, and what was last written to it: only what is different is
 * written. Nothing else writes to it. */
class Part<E extends HTMLElement = HTMLElement> {
  private readonly written = new Map<string, string | null>();

  constructor(readonly el: E) {}

  /** Puts an icon into it, once. */
  icon(name: BlockIconName): this {
    this.el.appendChild(drawBlockIcon(name));
    return this;
  }

  set(attribute: string, value: string | null): void {
    if (!this.differs(attribute, value)) return;
    if (value === null) this.el.removeAttribute(attribute);
    else this.el.setAttribute(attribute, value);
  }

  style(property: string, value: string): void {
    if (this.differs(`style ${property}`, value)) this.el.style.setProperty(property, value);
  }

  text(value: string): void {
    if (this.differs("text", value)) this.el.textContent = value;
  }

  /** Makes these its only children, in this order. One that is there already
   * is not taken out and put back: that would take the focus from it. */
  hold(...parts: (Part | null)[]): void {
    const wanted: Element[] = [];
    for (const part of parts) if (part) wanted.push(part.el);
    for (const child of Array.from(this.el.children)) {
      if (!wanted.includes(child)) child.remove();
    }
    wanted.forEach((child, at) => {
      const there = this.el.children[at] ?? null;
      if (there !== child) this.el.insertBefore(child, there);
    });
  }

  /** Whether a value that stands for something written another way is new. */
  changes(what: string, value: string): boolean {
    return this.differs(what, value);
  }

  private differs(what: string, value: string | null): boolean {
    if ((this.written.get(what) ?? null) === value) return false;
    this.written.set(what, value);
    return true;
  }
}

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  classes: string,
): Part<HTMLElementTagNameMap[K]> {
  const part = new Part(document.createElement(tag));
  part.set("class", classes);
  return part;
}

function makeButton(classes: string, name: string): Part<HTMLButtonElement> {
  const button = make("button", classes);
  button.set("type", "button");
  button.set("data-button", name);
  // The blocks are one stop for Tab, their list, and their toolbar is the next.
  // The two do everything the buttons on the blocks do.
  button.set("tabindex", "-1");
  return button;
}

/** The height a place in rows is at (see `BlockDrawing.top`), on a whole device
 * pixel as the edges of the rows are. */
export function heightAt({ edges }: RowFrame, at: number): number {
  const row = Math.floor(at);
  if (row === at) return edges[row];
  const dpr = window.devicePixelRatio || 1;
  return Math.round((edges[row] + (edges[row + 1] - edges[row]) * (at - row)) * dpr) / dpr;
}

/** How far down a pinned header reaches, for what else stands at the top of a
 * terminal. */
const PINNED_HEIGHT = "--block-pinned-h";

const px = (value: number): string => `${Math.round(value * 1000) / 1000}px`;

/** What tests and the QA harness find an element by, and the overlay the block
 * a button belongs to. */
function tag(part: Part, block: BlockChromeEntry): void {
  part.set("data-block-id", block.id);
  part.set("data-entry", block.entry);
  part.set("data-state", block.status);
  part.set("data-source", block.source);
}

/** The elements of one block. They stand on a box without height that is moved
 * to the row that says what the command is (see `BlockDrawing.row`). */
interface BlockParts {
  /** Under the text of a failed command's rows. */
  ground: Part;
  box: Part;
  option: Part;
  /** The lines of its output, counted for so many rows of that width. A command
   * that runs has no count yet. */
  counted: { rows: number; cols: number; lines: number | null } | null;
  rail: Part<HTMLButtonElement>;
  blank: Part;
  group: Part;
  header: HeaderParts;
  end: RowEndParts;
  sticky: StickyParts;
}

interface HeaderParts {
  el: Part;
  marks: Part;
  command: Part;
  mark: Part;
  text: Part;
  more: Part;
  meta: Part;
  status: Part;
  place: Part;
  cwd: Part;
  branch: Part;
  took: Part;
  at: Part;
}

/** The header of a long command while the rows it was typed on are above the
 * screen. */
interface StickyParts {
  el: Part;
  start: Part<HTMLButtonElement>;
  header: HeaderParts;
}

/** What stands at the end of a command's own row where that row stays. */
interface RowEndParts {
  el: Part;
  status: Part;
  took: Part;
  at: Part;
}

const GLYPH = { active: "❯", ok: "❯", none: "❯", failed: "✕" } as const;

function makeHeader(classes: string): HeaderParts {
  const mark = make("span", "tethra-block-header-prompt");
  mark.set("aria-hidden", "true");
  const el = make("div", classes);
  // The block's entry in the list says it, in words.
  el.set("aria-hidden", "true");
  return {
    el,
    marks: make("div", "tethra-block-marks"),
    command: make("span", "tethra-block-header-cmd"),
    mark,
    text: make("span", "tethra-block-header-cmd-text"),
    more: make("span", "tethra-block-header-more"),
    meta: make("span", "tethra-block-header-meta-line"),
    status: make("span", "tethra-block-status-tag"),
    place: make("span", "tethra-block-header-place"),
    cwd: make("span", "tethra-block-header-cwd"),
    branch: make("span", "tethra-block-header-branch"),
    took: make("span", "tethra-block-header-took"),
    at: make("span", "tethra-block-header-at"),
  };
}

function makeBlock(id: string): BlockParts {
  const rail = makeButton("tethra-block-rail", `${id} rail`);
  rail.set("aria-haspopup", "menu");
  const start = makeButton("tethra-block-sticky-start", `${id} start`).icon("toStart");
  const option = make("div", "tethra-block-option");
  option.set("role", "option");
  return {
    ground: make("div", "tethra-block-failed"),
    box: make("div", "tethra-block-item"),
    option,
    counted: null,
    rail,
    blank: make("div", "tethra-block-overlay-blank"),
    group: make("div", "tethra-block-chrome-group"),
    header: makeHeader("tethra-block-overlay-header is-region"),
    end: {
      el: make("div", "tethra-block-row-end"),
      status: make("span", "tethra-block-status-tag"),
      took: make("span", "tethra-block-row-meta"),
      at: make("span", "tethra-block-row-meta"),
    },
    sticky: {
      el: make("div", "tethra-block-sticky"),
      start,
      header: makeHeader("tethra-block-sticky-header"),
    },
  };
}

/** Where the rail sits in the terminal's left padding, and how wide the
 * strip that answers the pointer is. It never reaches the first cell. */
const RAIL_OFFSET = 12;
const RAIL_WIDTH = 10;
/** Blocks that follow each other read as separate segments. */
const RAIL_INSET = 2;

/** Where a header's row has a mark, in cells. */
interface HeaderMark {
  row: number;
  from: number;
  to: number;
  kind: "selected" | "match" | "at";
}

/** Draws the marks behind what stands on the rows of a header. */
function writeMarks(parts: Part, marks: readonly HeaderMark[]): void {
  const says = marks.map(({ row, from, to, kind }) => `${kind} ${row} ${from} ${to}`).join("\n");
  if (!parts.changes("marks", says)) return;
  parts.el.textContent = "";
  for (const { row, from, to, kind } of marks) {
    const mark = make("div", `tethra-block-mark is-${kind}`);
    mark.style("--row", String(row));
    mark.style("--from", String(from));
    mark.style("--cells", String(to - from));
    parts.el.appendChild(mark.el);
  }
}

/**
 * Writes the command. Each of its rows is an element of its own where there are
 * several: they break where the model says, and the lines and blocks of the
 * terminal's font, which reach over the edges of a row to meet those of the
 * next one, are cut at them. A character that the font has not got stands in as
 * many cells as in the terminal.
 */
function writeWords(into: Part, lines: readonly HeaderLine[]): void {
  const plain = lines.length <= 1 && drawnPieces(lines[0]?.text ?? "").every(({ cells }) => cells === null);
  const textOf = (line: HeaderLine): string => line.text + (line.cut ? "…" : "");
  if (plain) {
    into.text(lines[0] ? textOf(lines[0]) : "");
    return;
  }
  const says = lines.map((line) => `${line.from} ${textOf(line)}`).join("\n");
  if (!into.changes("text", `\n${says}`)) return;
  into.el.textContent = "";
  lines.forEach((line, at) => {
    const row = make("span", "tethra-block-header-cmd-row");
    const next = lines[at + 1];
    // The text of the whole has the breaks of the command, and no others.
    const ends = next && next.from > line.to ? "\n" : "";
    for (const { text, cells } of drawnPieces(textOf(line) + ends)) {
      const piece = make("span", cells === null ? "" : "tethra-block-header-char");
      piece.text(text);
      if (cells !== null) piece.style("--cells", String(cells));
      row.el.appendChild(piece.el);
    }
    into.el.appendChild(row.el);
  });
}

/** Writes a header's text, and says with classes how it is laid out. */
function writeHeader(
  parts: HeaderParts,
  base: string,
  block: BlockChromeEntry,
  text: HeaderText,
  marks: readonly HeaderMark[],
  tools: boolean,
): void {
  const { tone, meta, ownRow, label, more } = text;
  const classes = [base];
  if (block.entry === "promptOnly") classes.push("is-idle");
  if (ownRow) classes.push("is-own-row");
  // The buttons stand where the directory does.
  if (tools) classes.push("has-tools");
  parts.el.set("class", classes.join(" "));
  parts.mark.set("class", `tethra-block-header-prompt is-${tone}`);
  parts.mark.text(GLYPH[tone]);
  if (label) {
    writeWords(parts.text, text.lines);
    parts.more.text(more);
  }
  parts.command.hold(parts.mark, label && parts.text, more === "" ? null : parts.more);

  parts.status.text(meta.status);
  parts.cwd.text(meta.cwd);
  parts.branch.text(meta.branch);
  parts.took.text(meta.took);
  parts.at.text(meta.at);
  parts.place.hold(meta.cwd ? parts.cwd : null, meta.branch ? parts.branch : null);
  const place = meta.cwd !== "" || meta.branch !== "";
  parts.meta.hold(
    meta.status ? parts.status : null,
    place ? parts.place : null,
    // The column stays where it is empty: the times stand under each other.
    meta.at ? parts.took : null,
    meta.at ? parts.at : null,
  );
  const says = meta.status !== "" || place || meta.at !== "";
  writeMarks(parts.marks, marks);
  parts.el.hold(
    marks.length > 0 ? parts.marks : null,
    ownRow && says ? parts.meta : null,
    parts.command,
    !ownRow && says ? parts.meta : null,
  );
}

/**
 * Writes what a block shows now.
 *
 * The rail is a line in the left padding along a command's rows: thin and grey
 * where all is well, thick and red where the command failed, dotted where the
 * shell did not say. It covers no cell. It is a button: it names the status in
 * words and opens the block's menu, with the pointer or the keyboard.
 *
 * The header is the one element that replaces the rows of a prompt and what was
 * typed at it: the command, where the terminal's own text starts, and at the
 * end how it ended, where it ran, how long it took and when. Everything in it
 * that a program chose passes the display filter first. The lines of a command
 * have a row each as far as the region goes; the header says how many it may
 * not show, and the tooltip lists them all.
 *
 * Where the rows stay, because nothing proves what is on them, what the header
 * would say about how the command ended stands at the end of its first row,
 * over nothing.
 *
 * While the rows of a long command's header are above the screen the same
 * stands on the first row of it, and is the button that goes back there.
 */
function writeBlock(
  parts: BlockParts,
  drawing: BlockDrawing,
  frame: RowFrame,
  cols: number,
  size: number,
  now: number,
  tools: { el: Part; count: number } | null,
  tinted: boolean,
  marks: readonly HeaderMark[],
): void {
  const { block, row: firstRow, cover, rail } = drawing;
  const { box, group, blank, header, end, sticky } = parts;
  const top = frame.edges[firstRow];
  const heightTo = (row: number): number => frame.edges[row + 1] - top;
  const classes = ["tethra-block-item"];
  if (drawing.divided) classes.push("is-divided");
  if (tools) classes.push("is-at");
  if (tinted) classes.push("is-tinted");
  box.set("class", classes.join(" "));
  box.style("left", px(frame.left));
  box.style("width", px(frame.width));
  box.style("transform", `translateY(${px(top)})`);
  box.style("--block-line-top", px(heightAt(frame, drawing.top) - top));

  if (rail) {
    parts.rail.set("class", `tethra-block-rail is-${block.status}`);
    parts.rail.style("left", px(-Math.min(RAIL_OFFSET, frame.left)));
    parts.rail.style("width", px(RAIL_WIDTH));
    const from = Math.max(frame.edges[rail.firstRow], heightAt(frame, drawing.top)) + RAIL_INSET;
    // An empty last row of the output is cut in two by the next block's line.
    const to = Math.min(frame.edges[rail.lastRow + 1], heightAt(frame, drawing.bottom)) - RAIL_INSET;
    parts.rail.style("top", px(from - top));
    parts.rail.style("height", px(Math.max(2, to - from)));
    const words = statusText(block, now);
    parts.rail.set("title", words);
    parts.rail.set("aria-label", `${words}. Block actions`);
    tag(parts.rail, block);
  }

  const quiet = cover?.kind === "blank" || cover?.kind === "live";
  if (cover && quiet) {
    // A prompt that was left empty, or the one that waits while the prompt box
    // has its line: nothing to say, the rows just go quiet.
    blank.style("height", px(heightTo(cover.lastRow)));
    writeMarks(blank, marks);
    tag(blank, block);
  } else if (cover) {
    group.style("height", px(heightTo(cover.lastRow)));
    tag(group, block);
    const text = headerText(block, cover.rows, cols, now, drawing.ownPlace);
    // It goes up with its rows, as everything on the terminal's rows does.
    header.el.style("top", px(-cover.above * frame.rowHeight));
    writeHeader(header, "tethra-block-overlay-header is-region", block, text, marks, tools !== null);
    tools?.el.style("--block-after", String(text.afterTools));
    // On the group: the header lets the pointer through to it.
    group.set("title", text.title === "" ? null : text.title);
    group.hold(header.el, tools && tools.el);
  }

  if (drawing.sticky) {
    // It reaches up over the terminal's padding, where no row is, and its text
    // stands in the middle of both. Where the rows begin at the top of the
    // window it covers the first of them, and further down it stands on it.
    const above = Math.max(0, frame.edges[0]);
    sticky.el.style("top", `calc(${px(-above)} - min(var(--block-down, 0px), ${px(frame.rowHeight)}))`);
    sticky.el.style("height", px(above + heightTo(firstRow)));
    sticky.el.style("--block-sticky-inset", px(above / 2));
    tag(sticky.el, block);
    const text = headerText(block, 1, cols, now);
    writeHeader(sticky.header, "tethra-block-sticky-header", block, text, [], tools !== null);
    tools?.el.style("--block-after", String(text.afterTools));
    const { text: command } = labelOf(block.commandText, block.incomplete);
    const words = block.startGone
      ? `To the first line that is left of ${command}`
      : `Back to the start of ${command}`;
    sticky.start.set("title", [words, text.title].filter((line) => line !== "").join("\n"));
    sticky.start.set("aria-label", `${words}. ${statusText(block, now)}`);
    sticky.el.hold(sticky.header.el, sticky.start, tools && tools.el);
  }

  const says = cover || drawing.sticky ? null : rowEnd(drawing, tools?.count ?? 0, cols, size);
  const ends = !cover && !drawing.sticky && (says !== null || tools !== null);
  if (ends) {
    end.el.style("height", px(heightTo(firstRow)));
    end.el.style("max-width", px(drawing.room));
    tag(end.el, block);
    end.status.text(says?.status ?? "");
    end.took.text(says?.took ?? "");
    end.at.text(says?.at ?? "");
    end.el.hold(
      tools && tools.el,
      says?.status ? end.status : null,
      says?.took ? end.took : null,
      says?.at ? end.at : null,
    );
  }

  // The rail comes first: from it, Tab goes on to the toolbar.
  box.hold(
    rail && parts.rail,
    cover && (quiet ? blank : group),
    drawing.sticky ? sticky.el : null,
    ends ? end.el : null,
  );
}

/** The ground under the rows of a failed command, as far as they reach. */
function writeGround({ ground }: BlockParts, drawing: BlockDrawing, frame: RowFrame): Part {
  const top = heightAt(frame, drawing.top);
  ground.style("top", px(top));
  ground.style("height", px(heightAt(frame, drawing.bottom) - top));
  return ground;
}

/** The one toolbar of a terminal. It stands on the block that the pointer or
 * the keyboard is at: in its header, or at the end of its first row. */
interface Toolbar {
  el: Part;
  buttons: Record<BlockTool["id"], Part<HTMLButtonElement>>;
}

function makeToolbar(): Toolbar {
  const el = make("div", "tethra-block-tools");
  el.set("role", "toolbar");
  const button = (id: BlockTool["id"]): Part<HTMLButtonElement> => {
    const part = makeButton("tethra-block-action-btn", `tool ${id}`);
    part.set("data-tool", id);
    return part.icon(id);
  };
  const buttons = {
    copyCommand: button("copyCommand"),
    copyOutput: button("copyOutput"),
    rerun: button("rerun"),
    more: button("more"),
  };
  buttons.more.set("aria-haspopup", "menu");
  return { el, buttons };
}

function writeToolbar(toolbar: Toolbar, { drawing, tools, resting }: ToolsPlace): void {
  toolbar.el.set("class", resting ? "tethra-block-tools is-resting" : "tethra-block-tools");
  const { commandText } = drawing.block;
  toolbar.el.set(
    "aria-label",
    commandText.trim() === "" ? "Block actions" : `Actions for ${labelOf(commandText).text}`,
  );
  for (const tool of tools) {
    const part = toolbar.buttons[tool.id];
    const name = tool.blocked ? `${tool.label}. ${tool.blocked}` : tool.label;
    part.set("title", name);
    part.set("aria-label", name);
    // Not `disabled`: the button stays in reach so that the reason can be read.
    part.set("aria-disabled", tool.blocked ? "true" : null);
    part.set("class", tool.blocked ? "tethra-block-action-btn is-blocked" : "tethra-block-action-btn");
    // One stop for Tab; the arrows go from button to button.
    part.set("tabindex", tool === tools[0] ? "0" : "-1");
  }
  toolbar.el.hold(...tools.map((tool) => toolbar.buttons[tool.id]));
}

/** The list of the blocks, for the keyboard and for who hears the page instead
 * of seeing it. Its options stand over the rows of their blocks, and the chosen
 * ones are what shows a choice. The focus stays on the list itself, so it is not
 * lost when a block scrolls away. */
function makeList(): Part {
  const list = make("div", "tethra-block-list");
  list.set("role", "listbox");
  list.set("aria-label", "Commands in this terminal");
  list.set("aria-multiselectable", "true");
  list.set("tabindex", "0");
  return list;
}

/** Whether the block can be chosen: a command, or a line that was typed and
 * left. */
const isListed = (block: BlockChromeEntry): boolean =>
  block.entry === "command" || (block.entry === "promptOnly" && block.commandText.trim() !== "");

function writeOption(
  parts: BlockParts,
  drawing: BlockDrawing,
  snapshot: BlockChromeSnapshot,
  frame: RowFrame,
  grid: GridReader,
): void {
  const { option } = parts;
  const { block, cut } = drawing;
  const { choice } = snapshot;
  const number = blockNumber(block.id);
  const chosen = choice != null && choice.first <= number && number <= choice.last;
  const classes = ["tethra-block-option"];
  if (chosen) classes.push("is-chosen");
  if (choice?.focus === block.id) classes.push("is-current");
  if (cut.above) classes.push("is-cut-above");
  if (cut.below) classes.push("is-cut-below");
  option.set("class", classes.join(" "));
  option.set("id", optionId(snapshot.sessionId, block.id));
  option.set("aria-selected", String(chosen));
  option.set("aria-posinset", block.place ? String(block.place.at) : null);
  option.set("aria-setsize", block.place ? String(block.place.of) : null);
  const rows = block.endLine - block.commandLine;
  if (block.running) parts.counted = null;
  else if (parts.counted?.rows !== rows || parts.counted.cols !== grid.cols) {
    parts.counted = { rows, cols: grid.cols, lines: outputLines(grid, block) };
  }
  option.set("aria-label", describeBlock(block, parts.counted?.lines ?? null));
  const top = heightAt(frame, drawing.top);
  option.style("top", px(top));
  option.style("height", px(heightAt(frame, drawing.bottom) - top));
}

const optionId = (sessionId: string, blockId: string): string => `${sessionId}-${blockId}`;

/** Width at the end of a header that its actions take. */
const ACTIONS_WIDTH = 108;

/** Pixels that a hand moves the pointer by while it clicks. */
const CLICK_SLACK = 4;

/** The word of `text` at a string index: up to the characters that the terminal
 * takes for the end of one. On one of those it is that alone. */
export function wordAt(text: string, at: number, separators: string): { from: number; to: number } {
  const ends = (index: number): boolean => {
    const one = text[index];
    return one === undefined || one === "\n" || separators.includes(one);
  };
  let from = at;
  let to = at + 1;
  if (ends(at)) return { from, to };
  while (from > 0 && !ends(from - 1)) from -= 1;
  while (!ends(to)) to += 1;
  return { from, to };
}

/** Says that an agent waits for an answer. */
interface Banner {
  el: Part;
  dot: Part;
  message: Part;
  spacer: Part;
  review: Part<HTMLButtonElement>;
}

function makeBanner(): Banner {
  const review = makeButton("tethra-block-review-btn", "review");
  review.text("Review");
  review.set("tabindex", "0");
  return {
    el: make("div", "tethra-block-waiting tethra-block-overlay-waiting"),
    dot: make("span", "tethra-block-waiting-dot"),
    message: make("span", ""),
    spacer: make("span", "tethra-block-overlay-spacer"),
    review,
  };
}

export interface LayerOptions {
  root: HTMLElement;
  terminal: Terminal;
  /** The blocks with a row from `first` to `last`, and what is being typed at
   * or runs. */
  snapshot(first: number, last: number): BlockChromeSnapshot | undefined;
  /** A program has every row: nothing is drawn. */
  fullScreen(): boolean;
  /** A program draws in the rows below its own command. */
  programDraws?(): boolean;
  /** The matches of Find that stand in a header on those rows. */
  marks?(first: number, last: number): { match: FindMatch; at: boolean }[];
  /** Whether there is a link under the pointer. */
  linkAtPointer?(): boolean;
  /** Asks for `draw` in the next frame. */
  request(): void;
  /** Where there is no layout a test says what can be seen and where it is. */
  shown?(): boolean;
  measure?(): RowFrame | null;
  /** Whether the header of a long command stays in view. */
  sticky?(): boolean;
  /** Gives the keyboard to the session: the list that had it has nothing more
   * to choose from. */
  leave?(): void;
  /** Whether short output stands next to the prompt box. */
  atBox?(): boolean;
  /** A test says what moves, and by how much it was moved. */
  stage?: RowsStage;
}

export interface BlockLayer extends BlockSurface {
  /** Shows the blocks as they are now. */
  draw(): void;
  /** The room for the rows may be another: puts the picture where it belongs,
   * at once and with nothing drawn anew. `covered`: pixels of the terminal that
   * the prompt box stands over. */
  place(covered?: number): void;
  /** Whether the terminal can be seen. */
  seen(): boolean;
  /** The command, or the line that was left, at a height of the window. */
  blockAt(y: number): BlockChromeEntry | null;
  /** Takes the keyboard away from blocks that nobody sees any more: their pane
   * went behind the home view or another tab. Returns whether it did. */
  letGoUnseen(): boolean;
  /** The terminal's rows may read differently than they did. */
  forget(): void;
  clear(): void;
  dispose(): void;
}

/** So many empty rows at the top are left as they are: a prompt takes some, and
 * so does a command of a few lines. */
const FILLED_FROM = 4;

/** Kept by terminal: a pane that changes its place is drawn by a new layer. */
interface Fill {
  /** The first row of the prompt at which the shell waits, and the last row
   * that was above the screen when it came. */
  cameAt: { prompt: IMarker; above: IMarker | null } | null;
  /** So many rows the view was moved back to fill the window, the one at its
   * top, and the size it had; null: it stands at the end, or where the user has
   * scrolled to. */
  moved: { rows: number; top: IMarker; cols: number; height: number } | null;
}
const fills = new WeakMap<Terminal, Fill>();

export function createBlockLayer(options: LayerOptions): BlockLayer {
  const { terminal } = options;
  const root = new Part(options.root);
  const surface = options.root.parentElement;
  /** Where the notices stand too. They begin below a pinned header: its right
   * end has the time and the way back to the start. */
  const around = surface && new Part(surface);
  const pinnedTo = (bottom: number): void => around?.style(PINNED_HEIGHT, px(bottom));
  const shown = options.shown ?? (() => isShown(options.root));
  const measure = options.measure ?? (() => measureRows(options.root, terminal));
  const grid = cachedGrid(gridOf(terminal));
  /** What tells whether rows moved or went where no write was reported:
   * `terminal.clear()` is followed by no byte. */
  let rowsWere = "";
  const stage = options.stage ?? createRowsStage(terminal);
  const ground = stage.ground && new Part(stage.ground);
  /** The free rows below the last one that says something. */
  let free: FreeRows | null = null;
  /** The session has a shell whose line the prompt box shows. */
  let boxed = false;
  /** Pixels of the terminal under a prompt box that has grown over it. */
  let covered = 0;
  /** From the top of the window down to the first row, in pixels. */
  let down = 0;
  /** The shell's prompt ends on the last row of its screen, and is hidden. */
  let full = false;
  /** The screen is full of one command's output, and its header stays at the top. */
  let pinned = false;
  /** The last row that says something is in view. */
  let endInView = true;
  /** Over the part of the window where no row stands. */
  const empty = make("div", "tethra-rows-empty");
  const pool = new Map<string, BlockParts>();
  const toolbar = makeToolbar();
  const list = makeList();
  /** Says what is not to be seen at the list's current entry. */
  const spoken = make("div", "tethra-block-spoken");
  spoken.set("role", "status");
  /** The command that ran when the overlay was last drawn. */
  let ran: string | null = null;
  /** The last one that had ended then; undefined: it was not drawn yet. */
  let over: string | null | undefined;
  /** How many blocks were chosen when that was last said. */
  let saidChosen = 1;
  let banner: Banner | null = null;
  /** What is on screen now. */
  let last: { snapshot: BlockChromeSnapshot; drawings: BlockDrawing[]; frame: RowFrame } | null = null;
  /** The block the toolbar stands on. */
  let toolsOn: BlockChromeEntry | null = null;
  /** Height of the pointer in the window while it is over the terminal. */
  let pointerY: number | null = null;
  let hovered: string | null = null;
  /** Whether the keyboard, and not the pointer, went to a block last. */
  let byKeyboard = false;
  /** The block a button of the toolbar is pressed for, until it is let go. */
  let pressed: string | null = null;
  /** A press on a header went to the terminal, and the button is still down. */
  let dragged = false;
  /** Where the pointer was pressed last, and whether the one block that was
   * chosen then is the one there. */
  let pressedAt: { x: number; y: number; chosen: boolean } | null = null;
  /** The menu that was opened from here, until it is closed. */
  let menu: { blockId: string } | null = null;
  /** Draws again when the time in the header of a running command is another. */
  let clock: ReturnType<typeof setTimeout> | null = null;

  function stopClock(): void {
    if (clock !== null) clearTimeout(clock);
    clock = null;
  }

  /** Reads the rows anew if they are others than they were. */
  function forgetMoved(): void {
    const { length, baseY, cursorY } = terminal.buffer.normal;
    const rowsAre = `${terminal.cols} ${length} ${baseY} ${cursorY}`;
    if (rowsAre !== rowsWere) grid.forget();
    rowsWere = rowsAre;
  }

  /** Counts the free rows as the blocks are now. */
  function measureFree(view: ChromeView, snapshot: BlockChromeSnapshot): void {
    const newest = snapshot.blocks[snapshot.blocks.length - 1];
    const now = newest?.entry === "live" || newest?.running ? newest : null;
    if (now) boxed = now.verified;
    const { rows, cols } = terminal;
    const hidden = waitingFrom(view, snapshot);
    const screen = { top: view.screenStart, rows, cols, cursorRow: view.cursorRow };
    const foot = screen.top + rows - 1;
    full = hidden !== null && (view.cursorRow >= foot || !grid.isEmpty(foot));
    free = freeRowsThatCount(
      free,
      { free: freeRows(grid, screen, hidden), rows, cols },
      now?.entry === "live",
    );
  }

  /**
   * The shell draws a command of many lines on its own screen while it is in
   * the box, and that copy is hidden. What it has pushed out of the screen
   * comes back into view, or the window would be all but empty above the box.
   * Returns whether the view has moved.
   */
  function fillWindow(snapshot: BlockChromeSnapshot): boolean {
    const { type, baseY, viewportY, cursorY } = terminal.buffer.active;
    if (type !== "normal") return false;
    const { cols, rows } = terminal;
    const mark = (row: number): IMarker => terminal.registerMarker(row - baseY - cursorY);
    const fill = fills.get(terminal) ?? { cameAt: null, moved: null };
    fills.set(terminal, fill);
    const newest = snapshot.blocks[snapshot.blocks.length - 1];
    const prompt = newest?.entry === "live" && newest.verified ? newest.promptLine : null;
    if (prompt === null || fill.cameAt?.prompt.line !== prompt) {
      fill.cameAt?.prompt.dispose();
      fill.cameAt?.above?.dispose();
      // Above the screen nothing is drawn again, and the marker stays.
      fill.cameAt = prompt === null ? null : { prompt: mark(prompt), above: baseY > 0 ? mark(baseY - 1) : null };
    }
    const { cameAt, moved } = fill;
    if (cameAt && prompt === baseY && baseY > 0 && cursorY < rows - 1 && cameAt.above?.line !== baseY - 1) {
      // With the prompt at its top the screen was cleared, and is to be empty.
      cameAt.above?.dispose();
      cameAt.above = mark(baseY - 1);
    } else if (cameAt?.above?.isDisposed && baseY > 0 && baseY < (terminal.options.scrollback ?? 0)) {
      // It has not left at the top: the rows of a pager were taken away.
      cameAt.above = mark(baseY - 1);
    }
    const scrolled = baseY - viewportY;
    const ours =
      moved !== null &&
      (scrolled === moved.rows || viewportY === moved.top.line || cols !== moved.cols || rows !== moved.height);
    moved?.top.dispose();
    fill.moved = null;
    if (scrolled > 0 && !ours) return false;
    const top = cameAt?.above && !cameAt.above.isDisposed ? cameAt.above.line + 1 : 0;
    const out = cameAt && free && boxed && options.atBox?.() ? Math.min(free.free, baseY - top) : 0;
    const pushed = out < FILLED_FROM ? 0 : out;
    if (pushed > 0) fill.moved = { rows: pushed, top: mark(baseY - pushed), cols, height: rows };
    if (scrolled === pushed) return false;
    terminal.scrollToLine(baseY - pushed);
    return true;
  }

  /** Moves the rows, and all that stands on them, to where they belong. */
  function placeRows(): void {
    const height = stage.rowHeight();
    const { type, baseY, viewportY } = terminal.buffer.active;
    down = 0;
    // The other screen, of vim and its like, has no rows to go back to.
    endInView = type !== "normal" || viewportY >= baseY;
    if (free && boxed && height && type === "normal" && options.atBox?.()) {
      const { rows } = terminal;
      const view = { scrolledBack: baseY - viewportY, rows, room: stage.room() ?? rows };
      // On whole device pixels, where the browser puts the rows themselves. One
      // pixel of them stays in view: xterm draws nothing while none does.
      const dpr = window.devicePixelRatio || 1;
      // Such a header is as tall as one row. The rows go on right below it, and
      // stay where they are when the command ends. With it they wait at the box
      // where the window has grown and the terminal has yet to get its rows.
      const toCome = view.room - rows >= 1 ? view.room - rows : 0;
      const wanted = Math.min(
        rowsDown(free, view) * height - covered,
        pinned ? (1 + toCome) * height : view.room * height - 1,
      );
      down = Math.round(wanted * dpr) / dpr;
      endInView ||= baseY - viewportY <= free.free;
    }
    stage.put(down);
    root.style("--block-down", px(down));
    empty.style("height", px(Math.max(0, down)));
  }

  function draw(): void {
    stopClock();
    // Nobody sees a session behind another one. It is drawn when it is shown.
    if (!shown()) return;
    const first = terminal.buffer.active.viewportY;
    const snapshot = options.snapshot(first, first + terminal.rows - 1);
    // Also while a program has the keyboard: an agent draws under the rows that
    // are there, and vim's command stays in its place until vim has its screen.
    const view = chromeViewOf(terminal, false, grid);
    if (snapshot && terminal.buffer.active.type === "normal") {
      forgetMoved();
      measureFree(view, snapshot);
      if (fillWindow(snapshot)) {
        draw();
        return;
      }
    }
    if (!snapshot || options.fullScreen()) {
      clear();
      return;
    }
    // The choice ended: a command started, or its blocks are gone.
    if (document.activeElement === list.el && !snapshot.choice) options.leave?.();
    // Before anything is measured: the overlay moves with the rows.
    placeRows();
    let frame = view.screenApp ? null : measure();
    if (!frame) {
      clear();
      return;
    }

    const drawings = drawingsOf(
      view,
      snapshot,
      frame.width / terminal.cols,
      options.sticky?.() ?? false,
      planChrome(view, snapshot),
    );
    const [highest] = drawings;
    const pins = full && highest?.sticky === true && highest.block.endLine >= view.screenStart;
    if (pins !== pinned) {
      pinned = pins;
      placeRows();
      frame = measure() ?? frame;
    }
    last = { snapshot, drawings, frame };
    hovered = blockAtPointer();
    const focused = focusedBlock();
    const fontSize = terminal.options.fontSize ?? 12.5;
    const size = metaSize(fontSize);
    const inToolbar = toolbar.el.el.contains(document.activeElement);
    const place = toolsPlace(
      drawings,
      snapshot.context,
      menu?.blockId ?? pressed ?? (inToolbar ? focused : null),
      byKeyboard ? [focused, hovered] : [hovered, focused],
      size,
    );
    toolsOn = place?.drawing.block ?? null;
    const cell = frame.width / terminal.cols;
    const now = Date.now();
    if (place) {
      place.tools = toolsInHeader(place, terminal.cols, cell, (cell * size) / fontSize, now);
      writeToolbar(toolbar, place);
    }

    root.style("--block-row-h", px(frame.rowHeight));
    root.style("--block-cell-w", px(cell));
    root.style("--block-font", terminal.options.fontFamily ?? "var(--font-mono)");
    root.style("--block-font-size", px(fontSize));
    root.style("--block-meta-size", px(size));
    // A character of the smaller text: the font's are all as wide as each other.
    root.style("--block-meta-ch", px((cell * size) / fontSize));
    // The line between blocks goes from edge to edge.
    root.style("--block-inset", px(frame.left));
    root.style("--block-cells-w", px(frame.width));
    root.style("--block-root-w", px(frame.rootWidth));
    const selected = terminal.getSelectionPosition();
    const grounds: Part[] = [];
    const boxes = drawings.map((drawing) => {
      const { id } = drawing.block;
      let parts = pool.get(id);
      if (!parts) {
        parts = makeBlock(id);
        pool.set(id, parts);
      }
      const tools =
        place?.drawing === drawing ? { el: toolbar.el, count: place.tools.length } : null;
      // The colour of selected text is made for the terminal's own ground.
      const tinted =
        ground !== null &&
        drawing.block.status === "failed" &&
        !(
          selected &&
          selected.start.y <= first + drawing.lastRow &&
          selected.end.y >= first + drawing.firstRow
        );
      if (tinted) grounds.push(writeGround(parts, drawing, frame));
      writeBlock(parts, drawing, frame, terminal.cols, size, now, tools, tinted, marksOn(drawing, first));
      if (isListed(drawing.block)) writeOption(parts, drawing, snapshot, frame, grid);
      return parts.box;
    });
    const listed = drawings.filter((drawing) => isListed(drawing.block));
    list.hold(...listed.map((drawing) => pool.get(drawing.block.id)?.option ?? null));
    const current = listed.find((drawing) => drawing.block.id === snapshot.choice?.focus);
    list.set(
      "aria-activedescendant",
      current ? optionId(snapshot.sessionId, current.block.id) : null,
    );
    announce(snapshot);
    const drawn = new Set(drawings.map((drawing) => drawing.block.id));
    for (const id of pool.keys()) if (!drawn.has(id)) pool.delete(id);
    // The list comes first: from it, Tab goes on to the toolbar.
    const some = listed.length > 0 || snapshot.choice != null;
    ground?.hold(...grounds);
    const says = writeBanner(snapshot, frame, view.viewportStart);
    root.set("data-banner", says ? "" : null);
    root.hold(empty, some ? list : null, ...boxes, says, spoken);
    pinnedTo(highest?.sticky && down <= frame.rowHeight ? frame.edges[1] : 0);
    const timed = drawings.find(({ block, cover, sticky }) => block.running && (cover || sticky));
    const startedAt = timed?.block.meta.startedAt;
    if (startedAt != null) {
      clock = setTimeout(options.request, untilNextSecond(startedAt, now));
    }
  }

  /** What is selected on the rows of a header, and what Find has found there. */
  function marksOn({ row, cover }: BlockDrawing, top: number): HeaderMark[] {
    if (!cover || cover.kind === "live") return [];
    const { cols } = terminal;
    const first = top + row - cover.above;
    const marks: HeaderMark[] = [];
    const selected = terminal.getSelectionPosition();
    if (selected) {
      const columns = selectsColumns(terminal);
      for (let at = 0; at < cover.rows; at++) {
        const part = selectedColumns(selected, first + at, cols, columns);
        if (part) marks.push({ row: at, ...part, kind: "selected" });
      }
    }
    for (const { match, at } of options.marks?.(first, first + cover.rows - 1) ?? []) {
      let { row: on, col, cells } = match;
      for (; cells > 0; on += 1, col = 0) {
        const wide = Math.min(cols - col, cells);
        marks.push({ row: on - first, from: col, to: col + wide, kind: at ? "at" : "match" });
        cells -= wide;
      }
    }
    return marks;
  }

  /** Says that a command failed or that a long one ended, and how many blocks
   * are chosen once it is more than one. */
  function announce(snapshot: BlockChromeSnapshot): void {
    const { blocks } = snapshot;
    const running = blocks.find((block) => block.running)?.id ?? null;
    const ended = blocks.filter((block) => block.entry === "command" && !block.running).at(-1);
    // Most commands are over before they were ever drawn while they ran. With
    // the one before gone as well, the last one that is left is an old one.
    const isNews = over !== undefined && (over === null || blocks.some((block) => block.id === over));
    const words = ended && ended.id !== over && isNews ? endedText(ended) : null;
    over = ended?.id ?? null;
    // The same words again are news only where the text is not the same.
    if (words) spoken.text(words === spoken.el.textContent ? `${words}\u00a0` : words);
    else if (running !== null && running !== ran) spoken.text("");
    ran = running;
    const { choice } = snapshot;
    if (!choice || choice.first === choice.last) {
      saidChosen = 1;
      return;
    }
    if (document.activeElement !== list.el) return;
    const chosen = choice.last - choice.first + 1;
    if (chosen === saidChosen) return;
    saidChosen = chosen;
    const count = chosenBlocks(snapshot.sessionId)?.ids.length ?? 0;
    spoken.text(count === 1 ? "1 block chosen" : `${count} blocks chosen`);
  }

  /** The banner, where the snapshot asks for one and the row it goes under is
   * on screen. */
  function writeBanner(
    snapshot: BlockChromeSnapshot,
    frame: RowFrame,
    viewportStart: number,
  ): Part | null {
    const { waiting, waitingMessage, onReview } = snapshot.context;
    const block = snapshot.blocks.find((entry) => entry.kind === "active");
    // Under its command are the rows of the program that asks.
    if (!waiting || !block || options.programDraws?.()) return null;
    const row = block.endLine - viewportStart;
    if (row < 0 || row >= terminal.rows) return null;
    banner ??= makeBanner();
    const { top, compact } = placeBanner(
      Math.max(0, block.promptLine - viewportStart),
      row,
      (at) => frame.edges[at + 1],
      (at) => grid.rowText(at + viewportStart) === "",
      frame.rootHeight,
    );
    const classes = "tethra-block-waiting tethra-block-overlay-waiting";
    banner.el.set("class", compact ? `${classes} tethra-block-waiting-compact` : classes);
    banner.el.style("top", px(top));
    banner.el.style("left", px(frame.left));
    banner.el.style("width", px(Math.max(120, frame.width - ACTIONS_WIDTH - 10)));
    // The message can be an agent's own words.
    banner.message.text(
      programMessage(waitingMessage ?? "") || "Waiting for you — the agent needs your input",
    );
    banner.el.hold(banner.dot, banner.message, banner.spacer, onReview ? banner.review : null);
    return banner.el;
  }

  function clear(): void {
    stopClock();
    const had = root.el.contains(document.activeElement);
    root.hold();
    ground?.hold();
    pinned = false;
    placeRows();
    pinnedTo(0);
    if (had) options.leave?.();
    ran = null;
    pool.clear();
    last = null;
    toolsOn = null;
    hovered = null;
  }

  const blockAtPointer = (): string | null => (pointerY === null ? null : blockAtHeight(pointerY));

  /** A height in the window as a place in the rows (see `BlockDrawing.top`). */
  function rowAtHeight(height: number): number | null {
    if (!last) return null;
    const { edges, rootTop, rowHeight } = last.frame;
    const y = height - rootTop;
    // A header that stays can stand above the rows.
    if (y < edges[0]) return last.drawings[0]?.sticky && y >= -Math.min(down, rowHeight) ? 0 : null;
    const row = edges.findIndex((edge, at) => edge <= y && y < (edges[at + 1] ?? edge));
    return row < 0 ? null : row + (y - edges[row]) / (edges[row + 1] - edges[row]);
  }

  function blockAtHeight(height: number): string | null {
    const at = rowAtHeight(height);
    return last && at !== null ? (drawingAt(last.drawings, at)?.block.id ?? null) : null;
  }

  /** The block whose rail or toolbar has the keyboard's focus, or the one the
   * list is at. Focus that a press of the pointer left on a button asks for
   * nothing. */
  function focusedBlock(): string | null {
    const active = document.activeElement;
    if (active === list.el) return last?.snapshot.choice?.focus ?? null;
    if (!active || !options.root.contains(active) || !active.matches(":focus-visible")) return null;
    return blockOf(active);
  }

  interface MenuPlace {
    x: number;
    y: number;
    align: "start" | "end";
  }

  function openMenuFrom(block: BlockChromeEntry, button: HTMLElement, at: MenuPlace): void {
    const name = button.dataset.button ?? "";
    // By its name: the button may have been made anew while the menu was open.
    // A menu the pointer opened gives nothing back.
    const focused = document.activeElement === button;
    openMenuOf(block, at, focused ? () => focusButton(options.root, name) : undefined);
  }

  /** `several`: what can be done with all of the chosen blocks. */
  function openMenuOf(
    block: BlockChromeEntry,
    at: MenuPlace,
    returnFocus: (() => void) | undefined,
    several?: SeveralActions,
  ): void {
    if (!last) return;
    const opened = { blockId: block.id };
    const there = requestBlockMenu({
      anchorX: at.x,
      anchorY: at.y,
      align: at.align,
      block,
      snapshot: last.snapshot,
      several,
      returnFocus,
      onClosed: () => {
        if (menu !== opened) return;
        menu = null;
        options.request();
      },
    });
    if (there) menu = opened;
    options.request();
  }

  const entryOf = (button: Element): BlockChromeEntry | null => {
    const id = blockOf(button);
    return last?.drawings.find((drawing) => drawing.block.id === id)?.block ?? null;
  };

  function openFrom(button: HTMLElement, pointer: PointerEvent | null): void {
    const block = entryOf(button);
    if (!block) return;
    const rect = button.getBoundingClientRect();
    if (button.dataset.tool === "more") {
      openMenuFrom(block, button, { x: rect.right, y: rect.bottom, align: "end" });
    } else {
      // The rail is at the terminal's left edge: the menu opens to its right.
      const at = pointer ? { x: pointer.clientX + 6, y: pointer.clientY } : { x: rect.right, y: rect.top };
      openMenuFrom(block, button, { ...at, align: "start" });
    }
  }

  /** Shows the first row of the block whose header stands at the top. */
  function goToStart(button: HTMLElement): void {
    const block = entryOf(button);
    if (!block || !last || block.promptLine < 0) return;
    const focused = document.activeElement === button && button.matches(":focus-visible");
    terminal.scrollToLine(block.promptLine);
    draw();
    // The button is gone with the header it stood on.
    if (focused && chooseBlock(last.snapshot.sessionId, block.id)) surfaceOfKeys.focusList();
  }

  /** The chosen blocks, the list and its menu. */
  const surfaceOfKeys: BlockSurface = {
    focusList() {
      // The list is there once there is something in it.
      draw();
      byKeyboard = true;
      list.el.focus({ preventScroll: true });
      draw();
    },
    focusTool(by) {
      // The toolbar may stand where the pointer is.
      byKeyboard = true;
      draw();
      const tools = Array.from(toolbar.el.el.children) as HTMLElement[];
      if (!toolsOn || tools.length === 0 || !options.root.contains(toolbar.el.el)) return false;
      const at = tools.indexOf(document.activeElement as HTMLElement);
      const next = by === undefined ? 0 : (at + by + tools.length) % tools.length;
      tools[next].focus({ preventScroll: true });
      return true;
    },
    reveal(block) {
      const top = terminal.buffer.active.viewportY;
      const first = block.promptLine;
      const beyond = block.endLine - (top + terminal.rows - 1);
      if (first < top) terminal.scrollToLine(Math.max(0, first));
      else if (beyond > 0) terminal.scrollToLine(Math.min(first, top + beyond));
    },
    openMenu() {
      const focus = last?.snapshot.choice?.focus;
      const block = focus && blockEntry(last!.snapshot.sessionId, focus);
      if (!last || !block) return;
      // It may have been scrolled away, and the menu opens at its first row.
      surfaceOfKeys.reveal(block);
      draw();
      const row = last.drawings.find((drawing) => drawing.block.id === focus)?.row ?? 0;
      const { left } = options.root.getBoundingClientRect();
      const { frame, snapshot } = last;
      const at = { x: left + frame.left, y: frame.rootTop + frame.edges[row + 1], align: "start" as const };
      const back = (): void => surfaceOfKeys.focusList();
      openMenuOf(block, at, back, actionsOnSeveral(snapshot.sessionId, block.id));
    },
    scrollPages: (pages) => terminal.scrollPages(pages),
    scrollToPrompt: () => terminal.scrollToBottom(),
    endInView: () => endInView,
  };

  /** The block at a height of the window; null: none, or one that has nothing to
   * do with a choice. */
  function blockAt(y: number): BlockChromeEntry | null {
    if (!last) return null;
    const id = blockAtHeight(y);
    const block = last.drawings.find((drawing) => drawing.block.id === id)?.block;
    return block && isListed(block) ? block : null;
  }

  /**
   * Selects what is double-clicked in a header: the word there, and with one
   * more click all of the command. The terminal would look for a word in the row
   * that the header stands on.
   */
  function selectInHeader(event: MouseEvent): void {
    const group = (event.target as Element).closest(".tethra-block-chrome-group");
    const drawing = last?.drawings.find(({ block }) => block.id === (group && blockOf(group)));
    if (!last || !drawing?.cover) return;
    const { frame } = last;
    const text = headerText(drawing.block, drawing.cover.rows, terminal.cols, Date.now(), drawing.ownPlace);
    const words = headerWords(text);
    const x = event.clientX - options.root.getBoundingClientRect().left - frame.left;
    const col = Math.floor((x * terminal.cols) / frame.width);
    const on = rowAtHeight(event.clientY);
    if (on === null) return;
    const line = text.lines.find(({ row }) => row === Math.floor(on) - drawing.row + drawing.cover!.above);
    const at = line && wordsBetween(line, 0, col + 1);
    // Beside the command, on a time for instance, there is no word of it.
    if (!line || !at || col >= columnOf(line, line.to)) return;
    const ends = event.detail > 2 ? { from: 0, to: words.length } : wordAt(words, at.to - 1, separators());
    const begins = text.lines.find(({ from, to }) => from <= ends.from && ends.from < to);
    const stops = text.lines.find(({ from, to }) => from < ends.to && ends.to <= to) ?? text.lines.at(-1);
    if (!begins || !stops) return;
    const first = terminal.buffer.active.viewportY + drawing.row - drawing.cover.above;
    const from = columnOf(begins, ends.from);
    const cells = (stops.row - begins.row) * terminal.cols + columnOf(stops, ends.to) - from;
    endChoice(last.snapshot.sessionId);
    terminal.select(from, first + begins.row, cells);
  }
  const separators = (): string => terminal.options.wordSeparator ?? " ()[]{}',\"`";

  /** The block whose header is at that place, when it can be chosen. */
  const headerAt = (target: EventTarget | null): BlockChromeEntry | null => {
    const group = (target as Element | null)?.closest?.(".tethra-block-chrome-group");
    const block = group && entryOf(group);
    return block && isListed(block) ? block : null;
  };

  function letGo(): void {
    if (pressed === null) return;
    pressed = null;
    options.request();
  }

  const stopListening: (() => void)[] = [];
  function listen<K extends keyof HTMLElementEventMap>(
    target: EventTarget | null,
    type: K,
    handler: (event: HTMLElementEventMap[K]) => void,
    how?: AddEventListenerOptions,
  ): void {
    const listener = handler as (event: Event) => void;
    target?.addEventListener(type, listener, how);
    stopListening.push(() => target?.removeEventListener(type, listener, how));
  }

  // pointerdown: fires before outside-dismiss / xterm capture races.
  listen(options.root, "pointerdown", (event) => {
    const button = buttonOf(event.target);
    if (!button) return;
    if (opensMenu(button)) {
      event.preventDefault();
      event.stopPropagation();
      openFrom(button, event);
    } else if (button.dataset.tool) {
      pressed = blockOf(button);
    }
  });
  // A selection that begins on a header begins on the row that the header
  // stands on. The terminal follows the pointer from there on by itself, and
  // takes the keyboard as after any press in its text.
  listen(options.root, "mousedown", (event) => {
    if (event.button !== 0 || buttonOf(event.target) || !headerAt(event.target)) return;
    event.preventDefault();
    if (event.detail > 1) {
      selectInHeader(event);
      return;
    }
    // With Shift it is the choice that goes on to here, unless text is selected.
    if (event.shiftKey && !terminal.hasSelection()) return;
    // A press on a header is not one for the program that listens to the mouse.
    if (terminal.modes.mouseTrackingMode !== "none" && !selectsAnyway(terminal, event)) return;
    dragged = true;
    const screen = terminal.element?.querySelector(".xterm-screen");
    screen?.dispatchEvent(new MouseEvent("mousedown", event));
  });
  listen(options.root, "click", (event) => {
    const button = buttonOf(event.target);
    if (!button) {
      const block = headerAt(event.target);
      // The pointer selected text on its way, or a word with its second press.
      if (terminal.hasSelection() || event.detail > 1) return;
      if (!block || !last || !chooseBlock(last.snapshot.sessionId, block.id, event.shiftKey)) return;
      surfaceOfKeys.focusList();
      // The pointer is at the block, and stays the one that says where the
      // buttons stand.
      byKeyboard = false;
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (button === banner?.review.el) {
      last?.snapshot.context.onReview?.();
    } else if (opensMenu(button)) {
      // A click with no pointer position is the keyboard. For the pointer the
      // menu opened when it went down.
      if (event.detail === 0) openFrom(button, null);
    } else if (button.matches(".tethra-block-sticky-start")) {
      goToStart(button);
    } else if (last && toolsOn && button.getAttribute("aria-disabled") !== "true") {
      const action = button.dataset.tool as BlockActionId;
      void runBlockAction(last.snapshot.sessionId, toolsOn.id, action);
    }
  });
  listen(options.root, "contextmenu", (event) => {
    const block = headerAt(event.target);
    if (!block || !last) return;
    // Not the terminal's menu: nothing of its text is under the pointer.
    event.preventDefault();
    event.stopPropagation();
    const { sessionId } = last.snapshot;
    if (!actionsOnSeveral(sessionId, block.id)) chooseBlock(sessionId, block.id);
    surfaceOfKeys.focusList();
    const at = { x: event.clientX, y: event.clientY, align: "start" as const };
    const back = (): void => surfaceOfKeys.focusList();
    openMenuOf(block, at, back, actionsOnSeveral(sessionId, block.id));
  });
  // A click on the output of a command chooses it. The keyboard stays where it
  // is: at the prompt the arrows go on to mean the history, and what is typed
  // ends the choice.
  listen(
    surface,
    "pointerdown",
    (event) => {
      const { ids } = (last && chosenBlocks(last.snapshot.sessionId)) ?? { ids: [] };
      const on = blockAt(event.clientY)?.id ?? null;
      pressedAt = { x: event.clientX, y: event.clientY, chosen: ids.length === 1 && ids[0] === on };
    },
    { capture: true },
  );
  listen(surface, "click", (event) => {
    const from = pressedAt;
    pressedAt = null;
    const inText = (event.target as Element | null)?.closest?.(".xterm-screen");
    if (!from || !last || !inText || event.button !== 0 || event.detail > 1) return;
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    // A second click on the same one lets it go, which the press has done.
    if (from.chosen || Math.hypot(event.clientX - from.x, event.clientY - from.y) > CLICK_SLACK) return;
    if (terminal.hasSelection() || terminal.modes.mouseTrackingMode !== "none") return;
    if (options.linkAtPointer?.() || options.programDraws?.()) return;
    const block = blockAt(event.clientY);
    // What a command that runs shows may be a program that waits for a key.
    if (block && !block.running) chooseBlock(last.snapshot.sessionId, block.id);
  });
  // A press in the terminal's text leaves the blocks, as a press beside the
  // entries of any list does.
  listen(
    surface,
    "pointerdown",
    (event) => {
      if (event.button !== 0 || !last) return;
      const target = event.target as Element | null;
      const beside = target === empty.el;
      if (beside || target?.closest(".xterm-screen")) endChoice(last.snapshot.sessionId);
      // Where no row is a press does what it does in the text: the selection
      // goes, and the session has the keyboard.
      if (!beside) return;
      event.preventDefault();
      terminal.clearSelection();
      options.leave?.();
    },
    { capture: true },
  );
  // The toolbar comes to a block before the next Tab looks for a button.
  listen(options.root, "focusin", (event) => {
    // Tab went to the list from somewhere else on the page.
    if (event.target === list.el && last && !hasChoice(last.snapshot.sessionId)) {
      const newest = stepChoice(last.snapshot.sessionId, "newest");
      if (newest && newest !== "end") surfaceOfKeys.reveal(newest);
    }
    byKeyboard = focusedBlock() !== null;
    draw();
  });
  listen(options.root, "focusout", () => options.request());
  listen(
    surface,
    "pointermove",
    (event) => {
      // A press or a selection is under way.
      if (event.buttons !== 0) return;
      pressed = null;
      pointerY = event.clientY;
      if (blockAtPointer() === hovered) return;
      byKeyboard = false;
      options.request();
    },
    { capture: true, passive: true },
  );
  listen(surface, "pointerleave", () => {
    pointerY = null;
    if (hovered !== null) options.request();
  });
  listen(window, "pointerup", letGo, { capture: true });
  listen(window, "pointercancel", letGo, { capture: true });
  listen(window, "mouseup", () => {
    const was = dragged;
    dragged = false;
    if (was && last && terminal.hasSelection()) endChoice(last.snapshot.sessionId);
  });
  // The overlay stands beside the terminal in the page, not in it: the wheel
  // over a header would end there, and scrolling would stall whenever one
  // comes under the pointer.
  listen(
    options.root,
    "wheel",
    (event) => {
      const screen = terminal.element?.querySelector(".xterm-screen");
      if (screen && !screen.dispatchEvent(new WheelEvent(event.type, event))) event.preventDefault();
    },
    { passive: false },
  );

  return {
    ...surfaceOfKeys,
    draw,
    seen: shown,
    endInView: surfaceOfKeys.endInView,
    blockAt,
    letGoUnseen() {
      const active = document.activeElement as HTMLElement | null;
      if (!root.el.contains(active) || shown()) return false;
      active?.blur();
      return true;
    },
    forget: () => grid.forget(),
    place(over = covered) {
      covered = over;
      if (shown()) placeRows();
    },
    clear,
    dispose() {
      for (const stop of stopListening) stop();
      stopClock();
      clear();
      stage.dispose();
    },
  };
}

const buttonOf = (target: EventTarget | null): HTMLElement | null =>
  (target as Element | null)?.closest<HTMLElement>("button[data-button]") ?? null;

const blockOf = (el: Element): string | null =>
  el.closest("[data-block-id]")?.getAttribute("data-block-id") ?? null;

/** The rail and the last button of the toolbar do. */
const opensMenu = (button: HTMLElement): boolean => button.getAttribute("aria-haspopup") === "menu";
