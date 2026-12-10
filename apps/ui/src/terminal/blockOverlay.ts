import type { Terminal } from "@xterm/xterm";
import { writeClipboardText } from "../lib/ipc";
import { getTerminalBlocksUi } from "../lib/prefs";
import { armShellInjectGate } from "./inject";
import type { BlockChromeSnapshot, BlockChromeEntry } from "./blocks";
import { getBlockChromeSnapshot, sessionScreenApp } from "./blocks";
import {
  BLOCK_COLORS,
  formatBlockTime,
  formatDuration,
  shortenPath,
} from "./blockChrome";
import { requestBlockMenu } from "./blockMenuBridge";
import { coverGridOf, planRowCovers } from "./blockModel";

interface OverlayHost {
  root: HTMLElement;
  terminal: Terminal;
  disposables: { dispose(): void }[];
}

const hosts = new Map<string, OverlayHost>();
const pendingSync = new Map<string, number>();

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
  root.replaceChildren();

  // Alt-screen / TUI (Claude Code, Codex, vim…): the app owns every cell.
  // No headers, no covers, no blanking — chrome floated into its UI.
  if (sessionScreenApp(sessionId)) return;

  // Which rows to hide is decided without the DOM (blockModel.ts); this
  // function only draws the answer.
  const covers = planRowCovers(coverGridOf(terminal), snapshot);
  const headerRow = new Map<string, number>();
  for (const cover of covers) {
    if (cover.blockId != null) headerRow.set(cover.blockId, cover.row);
  }

  for (const block of snapshot.blocks) {
    // No confident cover → no chrome (never paint over output).
    renderBlock(
      root,
      terminal,
      block,
      snapshot,
      headerRow.get(block.id) ?? null,
    );
  }

  for (const cover of covers) {
    if (cover.blockId != null) continue;
    const rect = lineRect(terminal, root, cover.row);
    if (!rect) continue;
    const blank = document.createElement("div");
    blank.className = "tethra-block-overlay-blank";
    blank.style.top = `${rect.top}px`;
    blank.style.height = `${rect.height}px`;
    applyHorizontal(blank, rect.left, rect.width);
    root.appendChild(blank);
  }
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

function renderBlock(
  root: HTMLElement,
  terminal: Terminal,
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
  coverLine: number | null,
): void {
  const isActive = block.kind === "active";
  const hasCommand = Boolean(block.commandText.trim());

  const cover =
    coverLine == null
      ? null
      : clampedFrame(terminal, root, coverLine, coverLine);

  // Composing (typing in the input box, command not running yet): the block
  // snapshot already reports an EMPTY commandText, so the styled header
  // renders as a bare prompt row — no double echo of typed text. Rendering
  // the header (instead of a pure blank cover, as before) means the live
  // prompt is always visibly styled: after `clear` the screen shows one
  // Warp-style prompt block instead of going completely black.

  // Warp: elevated tint on the cover row only — never span prompt→end
  // (that painted a veil over remote command output when markers drifted).
  if (cover && isActive) {
    const tint = document.createElement("div");
    tint.className = "tethra-block-overlay-tint";
    tint.style.top = `${cover.top}px`;
    tint.style.height = `${cover.height}px`;
    applyHorizontal(tint, cover.left, Math.max(48, cover.width - 4));
    root.appendChild(tint);
  }

  // Don't paint meta-only chrome for finished blocks (defensive).
  // Active idle prompt still gets an opaque cover so raw PS1 stays hidden.
  // Hard-cap height to ~1.5 cells so a bad layout never blankets output.
  if (cover) {
    if (!hasCommand && !isActive) {
      // skip
    } else {
      const cellCap = Math.max(cover.height, 8) * 1.5;
      const group = document.createElement("div");
      group.className = "tethra-block-chrome-group";
      group.style.top = `${cover.top}px`;
      group.style.height = `${Math.min(cover.height, cellCap)}px`;
      group.style.maxHeight = `${cellCap}px`;
      group.style.overflow = "hidden";
      applyHorizontal(group, cover.left, cover.width);

      const header = buildHeader(block, isActive);
      header.style.position = "absolute";
      header.style.inset = "0";
      group.appendChild(header);

      if (hasCommand || isActive) {
        const actions = buildActionCluster(
          block,
          snapshot,
          hasCommand,
          isActive,
        );
        actions.style.top = `${Math.max(0, (cover.height - 22) / 2)}px`;
        actions.style.right = "4px";
        actions.style.left = "auto";
        group.appendChild(actions);
      }
      root.appendChild(group);
    }
  }

  if (isActive && snapshot.context.waiting) {
    const contentLine = lastContentLine(
      terminal,
      block.promptLine,
      block.endLine,
    );
    const contentRect = lineRect(terminal, root, contentLine);
    const endRect = lineRect(terminal, root, block.endLine);
    const prompt = lineRect(terminal, root, block.promptLine);
    if (contentRect) {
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

      if (bannerTop >= 0) {
        const banner = buildWaitingBanner(snapshot);
        if (compact) banner.classList.add("tethra-block-waiting-compact");
        banner.style.top = `${bannerTop}px`;
        const left = prompt?.left ?? cover?.left ?? 0;
        const width = prompt?.width ?? cover?.width ?? root.clientWidth;
        banner.style.left = `${left}px`;
        banner.style.width = `${Math.max(120, width - ACTIONS_WIDTH - 10)}px`;
        banner.style.right = "auto";
        root.appendChild(banner);
      }
    }
  }
}

/**
 * Warp anatomy: one row — dim meta · bold command.
 * Must fit a single cell height so the opaque cover fully hides PS1.
 */
function buildHeader(block: BlockChromeEntry, isActive: boolean): HTMLElement {
  const header = document.createElement("div");
  header.className = "tethra-block-overlay-header";

  const metaBits: string[] = [];
  const path = shortenPath(block.meta.cwd);
  if (path) metaBits.push(path);
  if (block.meta.gitBranch) metaBits.push(block.meta.gitBranch);
  if (isActive) {
    const elapsed = block.meta.startedAt
      ? formatDuration(Date.now() - block.meta.startedAt)
      : null;
    if (elapsed) metaBits.push(elapsed);
  } else if (block.exitCode != null && block.exitCode !== 0) {
    metaBits.push(`exit ${block.exitCode}`);
    if (block.meta.endedAt && block.meta.startedAt) {
      metaBits.push(formatDuration(block.meta.endedAt - block.meta.startedAt));
    }
    if (block.meta.endedAt) metaBits.push(formatBlockTime(block.meta.endedAt));
  } else if (block.meta.endedAt && block.meta.startedAt) {
    metaBits.push(formatDuration(block.meta.endedAt - block.meta.startedAt));
    metaBits.push(formatBlockTime(block.meta.endedAt));
  }

  if (metaBits.length > 0) {
    const meta = document.createElement("span");
    meta.className = "tethra-block-header-meta-line";
    meta.textContent = metaBits.join(" · ");
    header.appendChild(meta);
  }

  const command = (block.commandText || "").trim();
  if (command) {
    const cmdWrap = document.createElement("span");
    cmdWrap.className = "tethra-block-header-cmd";
    const mark = document.createElement("span");
    mark.className = isActive
      ? "tethra-block-header-prompt is-active"
      : block.exitCode != null && block.exitCode !== 0
        ? "tethra-block-header-prompt is-failed"
        : "tethra-block-header-prompt is-ok";
    mark.textContent = "❯";
    const cmd = document.createElement("span");
    cmd.className = "tethra-block-header-cmd-text";
    cmd.textContent = command;
    cmd.title = command;
    cmdWrap.appendChild(mark);
    cmdWrap.appendChild(cmd);
    header.appendChild(cmdWrap);
  } else if (isActive) {
    // Bare live prompt (idle or composing in the input box): show the prompt
    // glyph so the row reads as "ready" — never an empty black row.
    const cmdWrap = document.createElement("span");
    cmdWrap.className = "tethra-block-header-cmd";
    const mark = document.createElement("span");
    mark.className = "tethra-block-header-prompt is-active";
    mark.textContent = "❯";
    cmdWrap.appendChild(mark);
    header.appendChild(cmdWrap);
  }

  return header;
}

function buildWaitingBanner(snapshot: BlockChromeSnapshot): HTMLElement {
  const banner = document.createElement("div");
  banner.className = "tethra-block-waiting tethra-block-overlay-waiting";

  const dot = document.createElement("span");
  dot.className = "tethra-block-waiting-dot";
  banner.appendChild(dot);

  const msg = document.createElement("span");
  msg.textContent =
    snapshot.context.waitingMessage ??
    "Waiting for you — the agent needs your input";
  banner.appendChild(msg);

  const spacer = document.createElement("span");
  spacer.className = "tethra-block-overlay-spacer";
  banner.appendChild(spacer);

  if (snapshot.context.onReview) {
    const review = document.createElement("button");
    review.type = "button";
    review.className = "tethra-block-review-btn";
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

/** Inline hover actions: copy · share · re-run · ⋮ (Radix menu for the rest). */
function buildActionCluster(
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
  hasCommand: boolean,
  isActive: boolean,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = isActive
    ? "tethra-block-actions-cluster is-active"
    : "tethra-block-actions-cluster";

  function iconBtn(
    label: string,
    glyph: string,
    run: () => void,
  ): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tethra-block-action-btn";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.textContent = glyph;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    });
    return btn;
  }

  if (hasCommand) {
    wrap.appendChild(
      iconBtn("Copy command", "⧉", () => {
        void writeClipboardText(block.commandText || "");
      }),
    );
    wrap.appendChild(
      iconBtn("Share block", "↗", () => {
        void writeClipboardText(
          [block.commandText, block.outputText].filter(Boolean).join("\n\n"),
        );
      }),
    );
    wrap.appendChild(
      iconBtn("Re-run", "↻", () => {
        if (!block.commandText) return;
        armShellInjectGate();
        snapshot.onRerun?.(block.commandText);
      }),
    );
  }

  const more = iconBtn("More", "⋯", () => {
    const rect = more.getBoundingClientRect();
    requestBlockMenu({
      anchorX: rect.right,
      anchorY: rect.bottom,
      block,
      snapshot,
    });
  });
  // pointerdown: fires before outside-dismiss / xterm capture races.
  more.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const rect = more.getBoundingClientRect();
    requestBlockMenu({
      anchorX: rect.right,
      anchorY: rect.bottom,
      block,
      snapshot,
    });
  });
  wrap.appendChild(more);

  return wrap;
}

// Keep color constants referenced so tree-shaking doesn't drop the module export use.
void BLOCK_COLORS;
