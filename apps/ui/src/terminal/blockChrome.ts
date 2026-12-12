// The overlay of one terminal: what stands beside and over its rows.
//
// Which rows are replaced, and what is said there, is decided in blockModel.ts
// without the page; this file makes elements of it. Every block on screen has
// elements of its own for as long as it is on screen. They are moved with their
// rows and written to only where something is different from what they say, so
// output that changes nothing about a block leaves its elements alone: a button
// keeps the focus, a tooltip stays open, and nothing is laid out anew.

import type { Terminal } from "@xterm/xterm";
import { BLOCK_ICON_BOX, BLOCK_ICONS, blockIconWidth, type BlockIconName } from "./blockIcons";
import { focusButton } from "./blockKeys";
import { requestBlockMenu, runBlockAction } from "./blockMenuBridge";
import {
  cachedGrid,
  chromeViewOf,
  drawingAt,
  drawingsOf,
  gridOf,
  headerText,
  labelOf,
  metaSize,
  placeBanner,
  rowEnd,
  statusText,
  toolsPlace,
  type BlockActionId,
  type BlockDrawing,
  type BlockTool,
  type HeaderText,
  type ToolsPlace,
} from "./blockModel";
import type { BlockChromeEntry, BlockChromeSnapshot } from "./blocks";
import { displaySafe } from "./pure/displaySafe";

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

function rendererRowHeight(terminal: Terminal): number | null {
  const core = (
    terminal as unknown as {
      _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } };
    }
  )._core;
  const height = core?._renderService?.dimensions?.css?.cell?.height;
  return typeof height === "number" && height > 0 ? height : null;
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

const SVG = "http://www.w3.org/2000/svg";

/** An element, and what was last written to it: only what is different is
 * written. Nothing else writes to it. */
class Part<E extends HTMLElement = HTMLElement> {
  private readonly written = new Map<string, string | null>();

  constructor(readonly el: E) {}

  /** Puts an icon into it, once. */
  icon(name: BlockIconName): this {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${BLOCK_ICON_BOX} ${BLOCK_ICON_BOX}`);
    svg.setAttribute("class", "tethra-block-icon");
    svg.setAttribute("stroke-width", String(blockIconWidth(name)));
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", BLOCK_ICONS[name]);
    svg.appendChild(path);
    this.el.appendChild(svg);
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
  return button;
}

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
 * to the block's first row on screen. */
interface BlockParts {
  box: Part;
  rail: Part<HTMLButtonElement>;
  blank: Part;
  group: Part;
  header: HeaderParts;
  end: RowEndParts;
  sticky: StickyParts;
}

interface HeaderParts {
  el: Part;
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
  return {
    el: make("div", classes),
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
  return {
    box: make("div", "tethra-block-item"),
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

/** Writes a header's text, and says with classes how it is laid out. */
function writeHeader(
  parts: HeaderParts,
  base: string,
  block: BlockChromeEntry,
  text: HeaderText,
  rows: number,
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
    parts.text.text([label.text, ...label.rest].join("\n"));
    parts.text.style("--block-rows", String(ownRow ? rows - 1 : rows));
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
  parts.el.hold(ownRow && says ? parts.meta : null, parts.command, !ownRow && says ? parts.meta : null);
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
): void {
  const { block, firstRow, cover, rail } = drawing;
  const { box, group, blank, header, end, sticky } = parts;
  const top = frame.edges[firstRow];
  const heightTo = (row: number): number => frame.edges[row + 1] - top;
  const classes = ["tethra-block-item"];
  // A line between blocks. The first row of the screen has nothing above it.
  if (firstRow > 0 && cover?.kind !== "blank" && block.entry !== "promptOnly") classes.push("is-divided");
  if (tools) classes.push("is-at");
  box.set("class", classes.join(" "));
  box.style("left", px(frame.left));
  box.style("width", px(frame.width));
  box.style("transform", `translateY(${px(top)})`);

  if (rail) {
    parts.rail.set("class", `tethra-block-rail is-${block.status}`);
    parts.rail.style("left", px(-Math.min(RAIL_OFFSET, frame.left)));
    parts.rail.style("width", px(RAIL_WIDTH));
    parts.rail.style("top", px(RAIL_INSET));
    parts.rail.style("height", px(Math.max(2, heightTo(rail.lastRow) - RAIL_INSET * 2)));
    const words = statusText(block, now);
    parts.rail.set("title", words);
    parts.rail.set("aria-label", `${words}. Block actions`);
    tag(parts.rail, block);
  }

  if (cover?.kind === "blank") {
    // A prompt that was left empty: nothing to say, the rows just go quiet.
    blank.style("height", px(heightTo(cover.lastRow)));
    tag(blank, block);
  } else if (cover) {
    group.style("height", px(heightTo(cover.lastRow)));
    tag(group, block);
    const rows = cover.lastRow - firstRow + 1;
    const text = headerText(block, rows, cols, now);
    writeHeader(header, "tethra-block-overlay-header is-region", block, text, rows, tools !== null);
    tools?.el.style("--block-after", String(text.afterTools));
    // On the group: the header lets the pointer through to it.
    group.set("title", text.title === "" ? null : text.title);
    group.hold(header.el, tools && tools.el);
  }

  if (drawing.sticky) {
    // It reaches up over the terminal's padding, where no row is, and its text
    // stands in the middle of both.
    const above = Math.max(0, frame.edges[0]);
    sticky.el.style("top", px(-above));
    sticky.el.style("height", px(above + heightTo(firstRow)));
    sticky.el.style("--block-sticky-inset", px(above / 2));
    tag(sticky.el, block);
    const text = headerText(block, 1, cols, now);
    writeHeader(sticky.header, "tethra-block-sticky-header", block, text, 1, tools !== null);
    tools?.el.style("--block-after", String(text.afterTools));
    const words = `Back to the start of ${labelOf(block.commandText, block.incomplete).text}`;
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
    cover && (cover.kind === "blank" ? blank : group),
    drawing.sticky ? sticky.el : null,
    ends ? end.el : null,
  );
}

/** The one toolbar of a terminal. It stands on the block that the pointer or
 * the keyboard is at: in its header, or at the end of its first row. */
interface Toolbar {
  el: Part;
  buttons: Record<BlockTool["id"], Part<HTMLButtonElement>>;
}

function makeToolbar(): Toolbar {
  const el = make("div", "tethra-block-tools");
  el.set("role", "group");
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
  }
  toolbar.el.hold(...tools.map((tool) => toolbar.buttons[tool.id]));
}

/** Width at the end of a header that its actions take. */
const ACTIONS_WIDTH = 108;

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
  /** A full-screen program owns the session. */
  fullScreen(): boolean;
  /** Asks for `draw` in the next frame. */
  request(): void;
  /** Where there is no layout a test says what can be seen and where it is. */
  shown?(): boolean;
  measure?(): RowFrame | null;
  /** Whether the header of a long command stays in view. */
  sticky?(): boolean;
}

export interface BlockLayer {
  /** Shows the blocks as they are now. */
  draw(): void;
  /** The terminal's rows may read differently than they did. */
  forget(): void;
  clear(): void;
  dispose(): void;
}

export function createBlockLayer(options: LayerOptions): BlockLayer {
  const { terminal } = options;
  const root = new Part(options.root);
  const surface = options.root.parentElement;
  const shown = options.shown ?? (() => isShown(options.root));
  const measure = options.measure ?? (() => measureRows(options.root, terminal));
  const grid = cachedGrid(gridOf(terminal));
  /** What tells whether rows moved or went where no write was reported:
   * `terminal.clear()` is followed by no byte. */
  let rowsWere = "";
  const pool = new Map<string, BlockParts>();
  const toolbar = makeToolbar();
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
  /** The menu that was opened from here, until it is closed. */
  let menu: { blockId: string } | null = null;
  /** Draws again when the time in the header of a running command is another. */
  let clock: ReturnType<typeof setTimeout> | null = null;

  function stopClock(): void {
    if (clock !== null) clearTimeout(clock);
    clock = null;
  }

  function draw(): void {
    stopClock();
    // Nobody sees a session behind another one. It is drawn when it is shown.
    if (!shown()) return;
    const first = terminal.buffer.active.viewportY;
    const snapshot = options.snapshot(first, first + terminal.rows - 1);
    if (!snapshot || options.fullScreen()) {
      clear();
      return;
    }
    const { length, baseY, cursorY } = terminal.buffer.normal;
    const rowsAre = `${terminal.cols} ${length} ${baseY} ${cursorY}`;
    if (rowsAre !== rowsWere) grid.forget();
    rowsWere = rowsAre;
    const view = chromeViewOf(terminal, false, grid);
    const frame = view.screenApp ? null : measure();
    if (!frame) {
      clear();
      return;
    }

    const drawings = drawingsOf(
      view,
      snapshot,
      frame.width / terminal.cols,
      options.sticky?.() ?? false,
    );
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
    if (place) writeToolbar(toolbar, place);

    const cell = frame.width / terminal.cols;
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
    const now = Date.now();
    const boxes = drawings.map((drawing) => {
      const { id } = drawing.block;
      let parts = pool.get(id);
      if (!parts) {
        parts = makeBlock(id);
        pool.set(id, parts);
      }
      const tools =
        place?.drawing === drawing ? { el: toolbar.el, count: place.tools.length } : null;
      writeBlock(parts, drawing, frame, terminal.cols, size, now, tools);
      return parts.box;
    });
    const drawn = new Set(drawings.map((drawing) => drawing.block.id));
    for (const id of pool.keys()) if (!drawn.has(id)) pool.delete(id);
    root.hold(...boxes, writeBanner(snapshot, frame, view.viewportStart));
    const timed = drawings.find(({ block, cover, sticky }) => block.running && (cover || sticky));
    const startedAt = timed?.block.meta.startedAt;
    if (startedAt != null) {
      clock = setTimeout(options.request, 1005 - (Math.max(0, now - startedAt) % 1000));
    }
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
    if (!waiting || !block) return null;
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
      waitingMessage ? displaySafe(waitingMessage) : "Waiting for you — the agent needs your input",
    );
    banner.el.hold(banner.dot, banner.message, banner.spacer, onReview ? banner.review : null);
    return banner.el;
  }

  function clear(): void {
    stopClock();
    root.hold();
    pool.clear();
    last = null;
    toolsOn = null;
    hovered = null;
  }

  function blockAtPointer(): string | null {
    if (!last || pointerY === null) return null;
    const { edges, rootTop } = last.frame;
    const y = pointerY - rootTop;
    const row = edges.findIndex((edge, at) => edge <= y && y < (edges[at + 1] ?? edge));
    return row < 0 ? null : (drawingAt(last.drawings, row)?.block.id ?? null);
  }

  /** The block whose rail or toolbar has the keyboard's focus. Focus that a
   * press of the pointer left there asks for nothing. */
  function focusedBlock(): string | null {
    const active = document.activeElement;
    if (!active || !options.root.contains(active) || !active.matches(":focus-visible")) return null;
    return blockOf(active);
  }

  function openMenu(
    block: BlockChromeEntry,
    button: HTMLElement,
    at: { x: number; y: number; align: "start" | "end" },
  ): void {
    if (!last) return;
    const opened = { blockId: block.id };
    const name = button.dataset.button ?? "";
    const there = requestBlockMenu({
      anchorX: at.x,
      anchorY: at.y,
      align: at.align,
      block,
      snapshot: last.snapshot,
      // By its name: the button may have been made anew while the menu was open.
      // A menu the pointer opened gives nothing back.
      returnFocus:
        document.activeElement === button ? () => focusButton(options.root, name) : undefined,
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
      openMenu(block, button, { x: rect.right, y: rect.bottom, align: "end" });
    } else {
      // The rail is at the terminal's left edge: the menu opens to its right.
      const at = pointer ? { x: pointer.clientX + 6, y: pointer.clientY } : { x: rect.right, y: rect.top };
      openMenu(block, button, { ...at, align: "start" });
    }
  }

  /** Shows the first row of the block whose header stands at the top. */
  function goToStart(button: HTMLElement): void {
    const block = entryOf(button);
    if (!block || block.promptLine < 0) return;
    const focused = document.activeElement === button && button.matches(":focus-visible");
    terminal.scrollToLine(block.promptLine);
    draw();
    // The button is gone with the header it stood on.
    if (focused) focusButton(options.root, `${block.id} rail`);
  }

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
  listen(options.root, "click", (event) => {
    const button = buttonOf(event.target);
    if (!button) return;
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
  // The toolbar comes to a block before the next Tab looks for a button.
  listen(options.root, "focusin", () => {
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
    draw,
    forget: () => grid.forget(),
    clear,
    dispose() {
      for (const stop of stopListening) stop();
      clear();
    },
  };
}

const buttonOf = (target: EventTarget | null): HTMLElement | null =>
  (target as Element | null)?.closest<HTMLElement>("button[data-button]") ?? null;

const blockOf = (el: Element): string | null =>
  el.closest("[data-block-id]")?.getAttribute("data-block-id") ?? null;

/** The rail and the last button of the toolbar do. */
const opensMenu = (button: HTMLElement): boolean => button.getAttribute("aria-haspopup") === "menu";
