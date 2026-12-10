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
  /** Text of a row without trailing blanks; "" when the row does not exist. */
  rowText(row: number): string;
}

/** One screen row the overlay hides behind an opaque element. */
export interface RowCover {
  row: number;
  /** The block whose header is drawn on the row; null: the row is painted blank. */
  blockId: string | null;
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
 * Every row the overlay hides for this snapshot: at most one header row per
 * block, then the rows painted blank.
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

  // Raw "root@host:~#" rows leak between styled blocks whenever their
  // covers die: bash tab-completion reprints the PS1, tmux redraws restore
  // old prompt lines, and `clear` DISPOSES block markers so finished
  // blocks' chrome vanishes mid-session (the "shows all the details"
  // glitch during apt). Blank every unused STRICT prompt row across the
  // whole viewport, composing or running — output rows are safe: only
  // user@host / ornament-~ prompt shapes qualify.
  const activeBlock = snapshot.blocks.find((b) => b.kind === "active");
  if (activeBlock && !snapshot.running && !snapshot.uncoverLivePrompt) {
    for (let y = grid.viewportStart; y <= grid.viewportEnd; y++) {
      if (usedRows.has(y)) continue;
      const raw = grid.rowText(y);
      if (!raw.trim()) continue;
      if (!strictPromptRow(raw)) continue;
      usedRows.add(y);
      covers.push({ row: y, blockId: null });
    }
  }

  return covers;
}

/**
 * Much stricter than lineLooksLikePrompt: only unmistakable PS1 shapes.
 * Used for blanking — a false positive here would hide real output, so
 * the loose "glyph somewhere in the head" branch is deliberately absent
 * (ls -l symlink arrows contain ">" and must never be blanked).
 */
function strictPromptRow(raw: string): boolean {
  const t = raw.trimEnd();
  if (!t) return false;
  if (/^[\w.-]+@[\w.-]+:[^\s]*[#\$](?:\s|$)/.test(t)) return true;
  if (/^[\w.-]+@[\w.-]+[^\n]{0,60}[$#%❯](?:\s|$)/.test(t)) return true;
  const line = t.replace(/^[·•∙▲▶►▸☛➢✩★◆◇○●]\s*/u, "").trimStart();
  if (/^~(?:\/\S*)?\s*[$#%❯>]?\s*$/.test(line)) return true;
  // "~ ❯ ls" style (path + glyph + short typed text) — the glyph is required,
  // so multi-column output rows never qualify.
  if (/^~(?:\/\S*)?\s+[$#%❯]\s+\S[^\n]{0,160}$/.test(line)) return true;
  return false;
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
