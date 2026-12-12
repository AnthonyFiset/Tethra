import type { Terminal } from "@xterm/xterm";
import { getTerminalBlocksUi } from "../lib/prefs";
import type { BlockChromeSnapshot, BlockChromeEntry } from "./blocks";
import { getBlockChromeSnapshot, sessionScreenApp } from "./blocks";
import { formatBlockTime, formatDuration, headerPath } from "./blockChrome";
import { focusButton, focusedButton, keepButtonKeys } from "./blockKeys";
import { requestBlockMenu, runBlockAction } from "./blockMenuBridge";
import {
  blockActions,
  chromeViewOf,
  exitTag,
  labelOf,
  planChrome,
  statusText,
  tailBlank,
  type BlockAction,
  type BlockChrome,
  type ChromeView,
} from "./blockModel";
import { displaySafe } from "./pure/displaySafe";
import "./blocks.css";

interface OverlayHost {
  root: HTMLElement;
  terminal: Terminal;
  disposables: { dispose(): void }[];
}

const hosts = new Map<string, OverlayHost>();
const pendingSync = new Map<string, number>();

// When this module loads, so that it comes before the prompt box's listener.
window.addEventListener("keydown", keepButtonKeys, true);

/** Right pad for hover action cluster. */
const ACTIONS_WIDTH = 108;
/** Gap between last block text row and the waiting banner. */
const BANNER_GAP = 4;

export function setBlockOverlayHost(
  sessionId: string,
  root: HTMLElement | null,
  terminal: Terminal | null,
): void {
  disposeBlockOverlay(sessionId);
  if (!root || !terminal) return;

  const disposables: { dispose(): void }[] = [];
  disposables.push(
    terminal.onScroll(() => scheduleBlockOverlaySync(sessionId)),
  );
  disposables.push(
    terminal.onResize(() => scheduleBlockOverlaySync(sessionId)),
  );
  disposables.push(
    terminal.onRender(() => scheduleBlockOverlaySync(sessionId)),
  );
  disposables.push(
    terminal.buffer.onBufferChange(() => scheduleBlockOverlaySync(sessionId)),
  );

  hosts.set(sessionId, { root, terminal, disposables });
  scheduleBlockOverlaySync(sessionId);
}

export function scheduleBlockOverlaySync(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  if (!getTerminalBlocksUi()) {
    if (host.root.childElementCount > 0) {
      host.root.replaceChildren();
    }
    return;
  }
  if (pendingSync.has(sessionId)) return;
  const rafId = window.requestAnimationFrame(() => {
    pendingSync.delete(sessionId);
    syncBlockOverlay(sessionId);
  });
  pendingSync.set(sessionId, rafId);
}

export function disposeBlockOverlay(sessionId: string): void {
  const pending = pendingSync.get(sessionId);
  if (pending != null) window.cancelAnimationFrame(pending);
  pendingSync.delete(sessionId);
  const host = hosts.get(sessionId);
  if (host) {
    for (const d of host.disposables) d.dispose();
    host.root.replaceChildren();
  }
  hosts.delete(sessionId);
}

/** Actual rendered cell height from xterm (never a CSS constant). */
function measureCellHeight(terminal: Terminal): number {
  const helper = terminal.element?.querySelector(
    ".xterm-helper-textarea",
  ) as HTMLElement | null;
  if (helper) {
    const h = helper.getBoundingClientRect().height;
    if (h > 0) return h;
  }

  const core = (
    terminal as unknown as {
      _core?: {
        _renderService?: {
          dimensions?: { css?: { cell?: { height?: number } } };
        };
      };
    }
  )._core;
  const fromCore = core?._renderService?.dimensions?.css?.cell?.height;
  if (typeof fromCore === "number" && fromCore > 0) return fromCore;

  if (terminal.rows > 0) {
    const screen = terminal.element?.querySelector(
      ".xterm-screen",
    ) as HTMLElement | null;
    const screenH = screen?.getBoundingClientRect().height ?? 0;
    if (screenH > 0) return screenH / terminal.rows;
  }

  return terminal.options.fontSize! * (terminal.options.lineHeight ?? 1);
}

function lineRect(
  terminal: Terminal,
  root: HTMLElement,
  bufferLine: number,
): { top: number; height: number; left: number; width: number } | null {
  const buffer = terminal.buffer.active;
  const rel = bufferLine - buffer.viewportY;
  if (rel < 0 || rel >= terminal.rows) return null;

  const rootRect = root.getBoundingClientRect();
  const cellH = measureCellHeight(terminal);
  // Always derive height from the measured cell — never trust a DOM row's
  // getBoundingClientRect().height alone (WebGL/odd layouts returned the
  // full screen height, so opaque PS1 covers blanked all remote output).
  const height = cellH > 0 ? cellH : 16;

  const rows = terminal.element?.querySelector(".xterm-rows");
  const row = rows?.children.item(rel) as HTMLElement | null;
  if (row) {
    const rowRect = row.getBoundingClientRect();
    if (rowRect.height > 0) {
      // Use the row's top for alignment, but never its height if it's > 2 cells.
      const safeH = rowRect.height <= height * 2 ? rowRect.height : height;
      return {
        top: rowRect.top - rootRect.top,
        height: safeH,
        left: rowRect.left - rootRect.left,
        width: rowRect.width,
      };
    }
  }

  const screen = terminal.element?.querySelector(
    ".xterm-screen",
  ) as HTMLElement | null;
  if (!screen) return null;
  const screenRect = screen.getBoundingClientRect();
  return {
    top: screenRect.top - rootRect.top + rel * height,
    height,
    left: screenRect.left - rootRect.left,
    width: screenRect.width,
  };
}

function clampedFrame(
  terminal: Terminal,
  root: HTMLElement,
  promptLine: number,
  endLine: number,
): { top: number; height: number; left: number; width: number } | null {
  const buffer = terminal.buffer.active;
  const viewportStart = buffer.viewportY;
  const viewportEnd = buffer.viewportY + terminal.rows - 1;
  if (endLine < viewportStart || promptLine > viewportEnd) return null;

  const startLine = Math.max(promptLine, viewportStart);
  const endClamped = Math.min(endLine, viewportEnd);
  const start = lineRect(terminal, root, startLine);
  const end = lineRect(terminal, root, endClamped);
  if (!start || !end) return null;
  return {
    top: start.top,
    height: end.top + end.height - start.top,
    left: start.left,
    width: start.width,
  };
}

function syncBlockOverlay(sessionId: string): void {
  const host = hosts.get(sessionId);
  if (!host) return;
  if (!getTerminalBlocksUi()) {
    if (host.root.childElementCount > 0) host.root.replaceChildren();
    return;
  }
  const snapshot = getBlockChromeSnapshot(sessionId);
  if (!snapshot) {
    host.root.replaceChildren();
    return;
  }

  const { root, terminal } = host;
  const focused = focusedButton(root);
  root.replaceChildren();

  // Which rows are replaced and where a rail runs is decided without the DOM
  // (blockModel.ts); this file only draws the answer. The plan is empty while
  // a full-screen program owns the session: the app owns every cell then.
  const view = chromeViewOf(terminal, sessionScreenApp(sessionId));
  if (view.screenApp) return;
  root.style.setProperty("--block-row-h", `${measureCellHeight(terminal)}px`);

  const byId = new Map(snapshot.blocks.map((block) => [block.id, block]));
  for (const item of planChrome(view, snapshot)) {
    const block = byId.get(item.blockId);
    if (block) renderBlock(root, terminal, view, snapshot, block, item);
  }

  const active = snapshot.blocks.find((block) => block.kind === "active");
  if (active && snapshot.context.waiting) {
    renderWaitingBanner(root, terminal, snapshot, active);
  }
  if (focused) focusButton(root, focused);
}

/** What gives the focus back to the button that opened a menu, when the
 * menu closes. Nothing for a menu the pointer opened. */
function returnFocus(sessionId: string, button: HTMLButtonElement): (() => void) | undefined {
  const name = button.dataset.button;
  if (name === undefined || document.activeElement !== button) return undefined;
  return () => {
    const host = hosts.get(sessionId);
    if (host) focusButton(host.root, name);
  };
}

function applyHorizontal(el: HTMLElement, left: number, width: number): void {
  el.style.left = `${left}px`;
  el.style.width = `${width}px`;
  el.style.right = "auto";
}

function lastContentLine(
  terminal: Terminal,
  promptLine: number,
  endLine: number,
): number {
  const buf = terminal.buffer.active;
  for (let y = endLine; y >= promptLine; y--) {
    const text = buf.getLine(y)?.translateToString(true).trim() ?? "";
    if (text) return y;
  }
  return endLine;
}

/** What tests and the QA harness find an element by. */
function tag(el: HTMLElement, block: BlockChromeEntry): void {
  el.dataset.blockId = block.id;
  el.dataset.entry = block.entry;
  el.dataset.state = block.status;
  el.dataset.source = block.source;
}

function renderBlock(
  root: HTMLElement,
  terminal: Terminal,
  view: ChromeView,
  snapshot: BlockChromeSnapshot,
  block: BlockChromeEntry,
  item: BlockChrome,
): void {
  const cover = item.cover
    ? clampedFrame(terminal, root, item.cover.firstRow, item.cover.lastRow)
    : null;

  if (item.cover && cover) {
    const firstShown = Math.max(item.cover.firstRow, view.viewportStart);
    const rows = Math.min(item.cover.lastRow, view.viewportEnd) - firstShown + 1;
    // Never taller than the rows it replaces, whatever the layout reports:
    // an element that grew would blanket output.
    const height = Math.min(cover.height, rows * measureCellHeight(terminal) * 1.5);

    if (item.cover.kind === "blank") {
      // A prompt that was left empty: nothing to say, the rows just go quiet.
      const blank = document.createElement("div");
      blank.className = "tethra-block-overlay-blank";
      blank.style.top = `${cover.top}px`;
      blank.style.height = `${height}px`;
      applyHorizontal(blank, cover.left, cover.width);
      tag(blank, block);
      root.appendChild(blank);
    } else {
      const isLive = item.cover.kind === "live";
      if (isLive) {
        const tint = document.createElement("div");
        tint.className = "tethra-block-overlay-tint";
        tint.style.top = `${cover.top}px`;
        tint.style.height = `${height}px`;
        applyHorizontal(tint, cover.left, Math.max(48, cover.width - 4));
        root.appendChild(tint);
      }

      const group = document.createElement("div");
      group.className = "tethra-block-chrome-group";
      group.style.top = `${cover.top}px`;
      group.style.height = `${height}px`;
      group.style.overflow = "hidden";
      applyHorizontal(group, cover.left, cover.width);
      tag(group, block);

      const header = buildHeader(block, isLive, rows);
      header.style.position = "absolute";
      header.style.inset = "0";
      group.appendChild(header);

      const actions = buildActionCluster(block, snapshot, isLive);
      if (actions) {
        actions.style.top = "0";
        actions.style.right = "4px";
        actions.style.left = "auto";
        group.appendChild(actions);
      }
      root.appendChild(group);
    }
  }

  if (!item.rail) return;
  const railFrame = clampedFrame(terminal, root, item.rail.firstRow, item.rail.lastRow);
  if (!railFrame) return;
  root.appendChild(buildRail(block, snapshot, railFrame));

  // A failed command whose rows are not replaced has no header to say its
  // exit status in. It is written at the end of the command's first row, when
  // that row is on screen and blank there.
  const text = exitTag(block);
  if (item.cover || text === "" || item.rail.firstRow < view.viewportStart) return;
  if (!tailBlank(view.grid, item.rail.firstRow, STATUS_TAG_CELLS)) return;
  const row = lineRect(terminal, root, item.rail.firstRow);
  if (!row) return;
  const status = document.createElement("span");
  status.className = "tethra-block-status-tag";
  status.textContent = text;
  status.style.top = `${row.top}px`;
  status.style.height = `${row.height}px`;
  status.style.left = "auto";
  status.style.right = `${Math.max(0, root.clientWidth - (row.left + row.width))}px`;
  tag(status, block);
  root.appendChild(status);
}

/** Cells at the end of a row that must be blank for the exit status to be
 * written there ("exit 255" and the dot before it). */
const STATUS_TAG_CELLS = 12;
/** Where the rail sits in the terminal's left padding, and how wide the
 * strip that answers the pointer is. It never reaches the first cell. */
const RAIL_OFFSET = 12;
const RAIL_WIDTH = 10;
/** Blocks that follow each other read as separate segments. */
const RAIL_INSET = 2;

/**
 * The status rail: a line in the left padding along a command's rows, in the
 * colour of how it ended. It covers no cell. It is a button: it names the
 * status in words and opens the block's menu, with the pointer or the keyboard.
 */
function buildRail(
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
  frame: { top: number; height: number; left: number; width: number },
): HTMLElement {
  const rail = document.createElement("button");
  rail.type = "button";
  rail.className = `tethra-block-rail is-${block.status}`;
  rail.style.top = `${frame.top + RAIL_INSET}px`;
  rail.style.height = `${Math.max(2, frame.height - RAIL_INSET * 2)}px`;
  rail.style.left = `${Math.max(0, frame.left - RAIL_OFFSET)}px`;
  rail.style.width = `${RAIL_WIDTH}px`;
  const status = statusText(block, Date.now());
  rail.title = status;
  rail.setAttribute("aria-label", `${status}. Block actions`);
  rail.setAttribute("aria-haspopup", "menu");
  tag(rail, block);
  rail.dataset.button = `${block.id} rail`;
  const open = (x: number, y: number): void => {
    // The rail is at the terminal's left edge: the menu opens to its right.
    requestBlockMenu({
      anchorX: x,
      anchorY: y,
      align: "start",
      block,
      snapshot,
      returnFocus: returnFocus(snapshot.sessionId, rail),
    });
  };
  // pointerdown: fires before outside-dismiss / xterm capture races.
  rail.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    open(event.clientX + 6, event.clientY);
  });
  rail.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    // A click with no pointer position is the keyboard.
    if (event.detail !== 0) return;
    const rect = rail.getBoundingClientRect();
    open(rect.right, rect.top);
  });
  return rail;
}

function renderWaitingBanner(
  root: HTMLElement,
  terminal: Terminal,
  snapshot: BlockChromeSnapshot,
  block: BlockChromeEntry,
): void {
  const contentLine = lastContentLine(terminal, block.promptLine, block.endLine);
  const contentRect = lineRect(terminal, root, contentLine);
  const endRect = lineRect(terminal, root, block.endLine);
  const prompt = lineRect(terminal, root, block.promptLine);
  if (!contentRect) return;
  const minTop = contentRect.top + contentRect.height + BANNER_GAP;
  let bannerTop =
    endRect && endRect.top >= contentRect.top
      ? endRect.top + endRect.height + BANNER_GAP
      : minTop;
  bannerTop = Math.max(bannerTop, minTop);

  const room = root.clientHeight - bannerTop;
  const compact = room < 44;
  const bannerH = compact ? 28 : 40;
  const maxTop = root.clientHeight - bannerH - 2;
  if (bannerTop > maxTop && maxTop >= minTop) {
    bannerTop = maxTop;
  }
  if (bannerTop < 0) return;

  const banner = buildWaitingBanner(snapshot);
  if (compact) banner.classList.add("tethra-block-waiting-compact");
  banner.style.top = `${bannerTop}px`;
  const left = prompt?.left ?? contentRect.left;
  const width = prompt?.width ?? contentRect.width;
  banner.style.left = `${left}px`;
  banner.style.width = `${Math.max(120, width - ACTIONS_WIDTH - 10)}px`;
  banner.style.right = "auto";
  root.appendChild(banner);
}

/**
 * The element that replaces a prompt region: dim meta, then the command.
 *
 * Everything in it that a program chose (the directory, the branch, the
 * command line) passes the display filter first. A command of several lines
 * shows its first line and says how many more there are; the later lines
 * take the rows below when the region has them, and the tooltip lists them.
 */
function buildHeader(block: BlockChromeEntry, isLive: boolean, rows: number): HTMLElement {
  const header = document.createElement("div");
  header.className = "tethra-block-overlay-header is-region";
  if (block.entry === "promptOnly") header.classList.add("is-idle");

  const metaBits: string[] = [];
  const path = displaySafe(headerPath(block.meta.cwd), 80);
  if (path) metaBits.push(path);
  const branch = displaySafe(block.meta.gitBranch ?? "", 60);
  if (branch) metaBits.push(branch);
  const { startedAt, endedAt } = block.meta;
  if (block.running) {
    if (startedAt != null) metaBits.push(formatDuration(Date.now() - startedAt));
  } else if (block.entry === "command") {
    if (block.status === "failed") metaBits.push(`exit ${block.exitCode}`);
    if (endedAt != null && startedAt != null) metaBits.push(formatDuration(endedAt - startedAt));
    if (endedAt != null) metaBits.push(formatBlockTime(endedAt));
  }

  if (metaBits.length > 0) {
    const meta = document.createElement("span");
    meta.className = "tethra-block-header-meta-line";
    meta.textContent = metaBits.join(" · ");
    header.appendChild(meta);
  }

  const cmdWrap = document.createElement("span");
  cmdWrap.className = "tethra-block-header-cmd";
  const mark = document.createElement("span");
  const tone = isLive || block.running
    ? "is-active"
    : block.status === "failed"
      ? "is-failed"
      : block.status === "ok"
        ? "is-ok"
        : "is-none";
  mark.className = `tethra-block-header-prompt ${tone}`;
  mark.textContent = "❯";
  mark.setAttribute("aria-hidden", "true");
  cmdWrap.appendChild(mark);

  // The live prompt shows the glyph alone: what is typed at it is in the
  // prompt box, and showing it twice would read as an echo.
  if (!isLive && block.commandText.trim() !== "") {
    const label = labelOf(block.commandText, block.incomplete);
    const cmd = document.createElement("span");
    cmd.className = "tethra-block-header-cmd-text";
    cmd.textContent = [label.text, ...label.rest.slice(0, Math.max(0, rows - 1))].join("\n");
    cmd.title = label.title;
    cmd.style.setProperty("--block-rows", String(Math.max(1, rows)));
    cmdWrap.appendChild(cmd);
    if (label.moreLines > 0) {
      const more = document.createElement("span");
      more.className = "tethra-block-header-more";
      more.textContent = label.moreLines === 1 ? "+1 line" : `+${label.moreLines} lines`;
      more.title = label.title;
      cmdWrap.appendChild(more);
    }
  }
  header.appendChild(cmdWrap);
  return header;
}

function buildWaitingBanner(snapshot: BlockChromeSnapshot): HTMLElement {
  const banner = document.createElement("div");
  banner.className = "tethra-block-waiting tethra-block-overlay-waiting";

  const dot = document.createElement("span");
  dot.className = "tethra-block-waiting-dot";
  banner.appendChild(dot);

  const msg = document.createElement("span");
  // The message can be an agent's own words.
  msg.textContent = snapshot.context.waitingMessage
    ? displaySafe(snapshot.context.waitingMessage)
    : "Waiting for you — the agent needs your input";
  banner.appendChild(msg);

  const spacer = document.createElement("span");
  spacer.className = "tethra-block-overlay-spacer";
  banner.appendChild(spacer);

  if (snapshot.context.onReview) {
    const review = document.createElement("button");
    review.type = "button";
    review.className = "tethra-block-review-btn";
    review.dataset.button = "review";
    review.textContent = "Review";
    review.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      snapshot.context.onReview?.();
    });
    banner.appendChild(review);
  }
  return banner;
}

const ACTION_GLYPH: Record<BlockAction["id"], string> = {
  copyCommand: "⧉",
  copyOutput: "≡",
  shareBlock: "↗",
  rerun: "↻",
};

/** The buttons at the end of a header: the block's actions, then the menu
 * (which also holds what belongs to the session). null: nothing to offer. */
function buildActionCluster(
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
  isLive: boolean,
): HTMLElement | null {
  const { items } = blockActions(block);
  const sessionItems = Boolean(
    snapshot.context.isAgentSession && snapshot.context.onJumpToAgent,
  );
  if (items.length === 0 && !sessionItems) return null;

  const wrap = document.createElement("div");
  wrap.className = isLive
    ? "tethra-block-actions-cluster is-active"
    : "tethra-block-actions-cluster";

  function iconBtn(
    what: string,
    label: string,
    glyph: string,
    blocked: string | null,
    run: () => void,
  ): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tethra-block-action-btn";
    btn.dataset.button = `${block.id} ${what}`;
    const name = blocked ? `${label}. ${blocked}` : label;
    btn.title = name;
    btn.setAttribute("aria-label", name);
    // Not `disabled`: the button stays reachable so that the reason can be read.
    if (blocked) {
      btn.setAttribute("aria-disabled", "true");
      btn.classList.add("is-blocked");
    }
    btn.textContent = glyph;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!blocked) run();
    });
    return btn;
  }

  for (const action of items) {
    // Copy output lives in the menu; the row keeps to three buttons.
    if (action.id === "copyOutput") continue;
    wrap.appendChild(
      iconBtn(action.id, action.label, ACTION_GLYPH[action.id], action.blocked, () => {
        runBlockAction(action.id, block, snapshot);
      }),
    );
  }

  const openMenu = (): void => {
    const rect = more.getBoundingClientRect();
    requestBlockMenu({
      anchorX: rect.right,
      anchorY: rect.bottom,
      block,
      snapshot,
      returnFocus: returnFocus(snapshot.sessionId, more),
    });
  };
  const more = iconBtn("more", "More", "⋯", null, openMenu);
  more.setAttribute("aria-haspopup", "menu");
  // pointerdown: fires before outside-dismiss / xterm capture races.
  more.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openMenu();
  });
  wrap.appendChild(more);

  return wrap;
}
