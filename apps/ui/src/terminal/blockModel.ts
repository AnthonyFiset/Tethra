// Decisions of the blocks UI that need no DOM: they read terminal rows and the
// block snapshot and return plain values, so they can be checked under Node
// against a real xterm buffer. The overlay draws what these functions return.

import type { Terminal } from "@xterm/xterm";
import type { BlockChromeEntry, BlockChromeSnapshot } from "./blocks";

/**
 * The part of the terminal grid the cover rule reads. Rows are absolute buffer
 * rows (scrollback included), the numbering the block snapshot uses.
 */
export interface CoverGrid {
  /** First and last row on screen. */
  viewportStart: number;
  viewportEnd: number;
  /** Row the cursor is on. */
  cursorRow: number;
  /**
   * Text of a row up to its last written cell (a space the shell printed
   * counts, cells never written or erased do not); "" when the row does not
   * exist.
   */
  rowText(row: number): string;
}

/** One screen row the overlay hides behind an opaque element. */
export interface RowCover {
  row: number;
  /** The block whose header is drawn on the row. */
  blockId: string;
}

export function coverGridOf(terminal: Terminal): CoverGrid {
  const buf = terminal.buffer.active;
  return {
    viewportStart: buf.viewportY,
    viewportEnd: buf.viewportY + terminal.rows - 1,
    cursorRow: buf.baseY + buf.cursorY,
    rowText: (row) => buf.getLine(row)?.translateToString(true) ?? "",
  };
}

/**
 * Every row the overlay hides for this snapshot: at most one per block, under
 * that block's header. A row no block claimed is never hidden, whatever its
 * text looks like: a line shaped like a prompt can be real output (a nested
 * shell after `sudo -i`, `docker exec` or `ssh`, a pasted transcript, a bare
 * path), and hiding it hides what the user ran.
 *
 * A block still claims its row by text, though. At a prompt, a finished block
 * whose own row is not on screen takes the nearest prompt-shaped row that
 * shows its command, alone or followed by arguments. That row can be a later
 * run of the same command, or a row typed in a nested shell: the two tests
 * marked todo in __tests__/blockCovers.test.ts.
 */
export function planRowCovers(
  grid: CoverGrid,
  snapshot: BlockChromeSnapshot,
): RowCover[] {
  // Collect viewport PS1 rows once, then assign each block an exclusive cover
  // line. Only *strict* prompt rows — never "~" alone or arbitrary "#"/">" hits.
  const promptRows: { y: number; cmd: string }[] = [];
  for (let y = grid.viewportStart; y <= grid.viewportEnd; y++) {
    const raw = grid.rowText(y);
    if (!raw.trim()) continue;
    if (!lineLooksLikePrompt(raw)) continue;
    const cmd = stripPs1Local(raw).trim();
    promptRows.push({ y, cmd });
  }
  const usedRows = new Set<number>();
  const covers: RowCover[] = [];

  for (const block of snapshot.blocks) {
    // No confident cover → no chrome (never paint over output).
    const row = pickExclusiveCoverLine(
      grid,
      block,
      snapshot,
      promptRows,
      usedRows,
    );
    if (row != null) covers.push({ row, blockId: block.id });
  }

  return covers;
}

/**
 * Pick a unique viewport row for this block's opaque PS1 cover.
 */
function pickExclusiveCoverLine(
  grid: CoverGrid,
  block: BlockChromeEntry,
  snapshot: BlockChromeSnapshot,
  promptRows: { y: number; cmd: string }[],
  usedRows: Set<number>,
): number | null {
  const isActive = block.kind === "active";
  if (isActive && snapshot.uncoverLivePrompt) return null;

  const cmd = block.commandText.trim();
  const { viewportStart, viewportEnd } = grid;

  const tryTake = (y: number | null | undefined): number | null => {
    if (y == null || y < viewportStart || y > viewportEnd) return null;
    if (usedRows.has(y)) return null;
    usedRows.add(y);
    return y;
  };

  // 1) Exact command match on an unused prompt row nearest the marker.
  // The CURSOR row always belongs to the live prompt: a finished block
  // matching it (user retyping a previous command) painted its header over
  // the text being typed — the box appeared to "type into the terminal".
  const cursorAbs = grid.cursorRow;
  if (cmd && (isActive || !snapshot.running)) {
    const prefer = block.promptLine;
    const matches = promptRows.filter(
      (r) =>
        !usedRows.has(r.y) &&
        (isActive || r.y !== cursorAbs) &&
        (r.cmd === cmd || r.cmd.startsWith(`${cmd} `)),
    );
    matches.sort((a, b) => Math.abs(a.y - prefer) - Math.abs(b.y - prefer));
    if (matches[0]) return tryTake(matches[0].y);
  }

  // 2) Active idle: cover the cursor/marker row.
  if (isActive && !cmd) {
    return tryTake(block.commandLine) ?? tryTake(block.promptLine) ?? null;
  }

  // 3) Active with command but theme strip failed — cover marker if unused
  // and the row is still prompt-shaped.
  if (isActive && cmd) {
    for (const y of [block.commandLine, block.promptLine]) {
      const raw = grid.rowText(y);
      if (!lineLooksLikePrompt(raw)) continue;
      if (raw.includes(cmd)) {
        const taken = tryTake(y);
        if (taken != null) return taken;
      }
    }
  }

  // 4) Finished: marker row only if it still shows this command *and*
  // looks like a PS1 (never cover an output row that equals the command text,
  // e.g. ls of a single dir named "test").
  if (cmd) {
    for (const y of [block.commandLine, block.promptLine]) {
      if (y < viewportStart || y > viewportEnd || usedRows.has(y)) continue;
      if (!isActive && y === cursorAbs) continue;
      const raw = grid.rowText(y);
      if (!lineLooksLikePrompt(raw)) continue;
      const stripped = stripPs1Local(raw).trim();
      if (stripped === cmd || stripped.startsWith(`${cmd} `)) {
        return tryTake(y);
      }
    }
  }

  return null;
}

function stripPs1Local(raw: string): string {
  let line = raw.replace(/^[·•∙▲▶►▸☛➢✩★◆◇○●]\s*/u, "").trimStart();
  line = line.replace(/^[·•∙▲▶►▸☛➢✩★◆◇○●]\s*/u, "").trimStart();

  const classic = line.match(/^[\w.-]+@[\w.-]+:[^\s]*[#\$]\s*(.*)$/);
  if (classic) return (classic[1] ?? "").trim();

  const userHost = line.match(
    /^[\w.-]+@[\w.-]+\s+[^\n]*?[$#%>❯➢➤›»⟩〉➜⇒→▶]\s*(.*)$/,
  );
  if (userHost) return (userHost[1] ?? "").trim();

  if (/[$#%>❯➢➤›»⟩〉➜⇒→▶]/.test(line.slice(0, 80))) {
    const head = line.slice(0, 80);
    const tail = line.slice(80);
    line = head.replace(/^.*?[$#%>❯➢➤›»⟩〉➜⇒→▶] ?/, "") + tail;
    const pathPref = line.match(/^~(?:\/\S*)? (.*)$/);
    if (pathPref) return (pathPref[1] ?? "").trim();
    return line.trim();
  }
  const pathPref = line.match(/^~(?:\/\S*)? (.*)$/);
  if (pathPref) return (pathPref[1] ?? "").trim();
  const homeCmd = raw.match(/~(?:\/\S*)?\s+(\S.*)$/);
  if (homeCmd) return (homeCmd[1] ?? "").trim();
  return line.trim();
}

function lineLooksLikePrompt(raw: string): boolean {
  const t = raw.trimEnd();
  if (!t) return false;
  if (/^[\w.-]+@[\w.-]+:[^\s]*[#\$](?:\s|$)/.test(t)) return true;
  if (/^[\w.-]+@[\w.-]+.*[$#%>❯➢➤›»⟩〉➜⇒→▶](?:\s|$)/.test(t)) return true;
  const line = t.replace(/^[·•∙▲▶►▸☛➢✩★◆◇○●]\s*/u, "").trimStart();
  if (/^~(?:\/\S*)?$/.test(line.trim())) return true;
  if (
    /^~(?:\/\S*)?\s+/.test(line) &&
    /[$#%>❯➢➤›»⟩〉➜⇒→▶]/.test(t.slice(0, 80))
  ) {
    return true;
  }
  if (/^~(?:\/\S*)?\s+\S/.test(line) && line.split(/\s+/).length <= 6) {
    return true;
  }
  const head = t.slice(0, 80);
  if (/[$#%>❯➢➤›»⟩〉➜⇒→▶]/.test(head) && t.length < 200) return true;
  return false;
}
