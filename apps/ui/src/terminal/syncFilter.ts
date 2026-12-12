/**
 * Filter PTY bytes for DEC 2026 synchronized output edge cases.
 *
 * With `scrollOnEraseInDisplay: false` (xterm 6's standard default) and xterm
 * 6's built-in DEC 2026 (`synchronizedOutput`) support, `ED2` (`CSI 2 J`)
 * clears the viewport in place without pushing frames into scrollback and
 * without needing cursor-clobbering `ESC 7`/`ESC 8` rewrites.
 *
 * This filter only drops `ED3` (`CSI 3 J`, wipe scrollback) emitted *inside*
 * a `CSI ? 2026 h … l` synchronized frame, while properly passing through
 * OSC and DCS (including tmux passthrough `ESC P tmux; … ESC \`) without
 * losing parser state.
 *
 * Stateful across chunks (escape sequences may split on flush boundaries).
 */

// Runs of ordinary bytes are copied whole: a flood goes through here too.

type State = "ground" | "esc" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

export class SyncClearFilter {
  private state: State = "ground";
  private csi = "";
  /** Inside CSI ? 2026 h … l */
  private inSync = false;
  /** Inside alternate screen buffer (CSI ? 1049/1047/47 h … l). */
  private inAlt = false;

  /**
   * Transform a chunk. Returns bytes safe to feed xterm (may be shorter).
   */
  push(input: Uint8Array): Uint8Array {
    if (this.state === "ground" && !input.includes(0x1b)) return input;
    // Output is never longer than the input plus what earlier chunks left pending:
    // a held ESC (1 byte) or a held CSI ("ESC [" + up to 64 collected bytes).
    const out = new Uint8Array(input.length + this.csi.length + 3);
    let o = 0;
    const n = input.length;
    let i = 0;
    while (i < n) {
      switch (this.state) {
        case "ground": {
          let j = input.indexOf(0x1b, i);
          if (j === -1) j = n;
          if (j > i) {
            out.set(input.subarray(i, j), o);
            o += j - i;
          }
          if (j < n) {
            this.state = "esc";
            i = j + 1;
          } else {
            i = n;
          }
          break;
        }
        case "esc": {
          const byte = input[i++];
          if (byte === 0x5b) {
            this.state = "csi";
            this.csi = "";
          } else if (byte === 0x5d) {
            out[o++] = 0x1b;
            out[o++] = byte;
            this.state = "osc";
          } else if (byte === 0x50) {
            out[o++] = 0x1b;
            out[o++] = byte;
            this.state = "dcs";
          } else {
            out[o++] = 0x1b;
            out[o++] = byte;
            this.state = "ground";
          }
          break;
        }
        case "osc": {
          // Copy up to and including BEL or ESC.
          let j = i;
          while (j < n && input[j] !== 0x07 && input[j] !== 0x1b) j += 1;
          const end = j < n ? j + 1 : n;
          out.set(input.subarray(i, end), o);
          o += end - i;
          if (j < n) this.state = input[j] === 0x07 ? "ground" : "osc_esc";
          i = end;
          break;
        }
        case "osc_esc": {
          const byte = input[i++];
          out[o++] = byte;
          this.state = byte === 0x5c ? "ground" : "osc";
          break;
        }
        case "dcs": {
          let j = input.indexOf(0x1b, i);
          const end = j === -1 ? n : j + 1;
          out.set(input.subarray(i, end), o);
          o += end - i;
          if (j !== -1) this.state = "dcs_esc";
          i = end;
          break;
        }
        case "dcs_esc": {
          const byte = input[i++];
          out[o++] = byte;
          this.state = byte === 0x5c ? "ground" : "dcs";
          break;
        }
        case "csi": {
          const byte = input[i++];
          if (byte >= 0x40 && byte <= 0x7e) {
            const params = this.csi;
            this.state = "ground";
            this.csi = "";
            o = this.handleCsi(params, byte, out, o);
          } else if (byte >= 0x20 && byte <= 0x3f) {
            if (this.csi.length < 64) {
              this.csi += String.fromCharCode(byte);
            } else {
              // Nothing the filter looks for is this long: the rest goes by as text.
              o = emit(this.csi, byte, out, o);
              this.state = "ground";
              this.csi = "";
            }
          } else {
            o = emit(this.csi, byte, out, o);
            this.state = "ground";
            this.csi = "";
          }
          break;
        }
      }
    }
    return out.subarray(0, o);
  }

  /**
   * Called at a shell prompt boundary (OSC 133 D/A). Reports whether the
   * preceding command left DEC 2026 sync or an alternate screen buffer open
   * (e.g. a coding agent crashed / got killed before restoring modes), and
   * clears both flags so subsequent output streams cleanly.
   */
  consumeStuckModes(): { wasInSync: boolean; wasInAlt: boolean } {
    const res = { wasInSync: this.inSync, wasInAlt: this.inAlt };
    this.inSync = false;
    this.inAlt = false;
    return res;
  }

  /** The same two modes as the output so far has left them, without clearing them. */
  openModes(): { inSync: boolean; inAlt: boolean } {
    return { inSync: this.inSync, inAlt: this.inAlt };
  }

  /** Drop partial CSI / stuck sync state (reconnect, dispose). */
  reset(): void {
    this.state = "ground";
    this.csi = "";
    this.inSync = false;
    this.inAlt = false;
  }

  /** Writes the sequence to `out` at `o`, or drops it. Returns where `out` goes on. */
  private handleCsi(params: string, finalByte: number, out: Uint8Array, o: number): number {
    // DEC private mode set/reset: track DEC 2026 sync and alt-screen state.
    if (params.charCodeAt(0) === 0x3f && (finalByte === 0x68 || finalByte === 0x6c)) {
      const modes = params.slice(1).split(";").map((p) => p.trim());
      if (modes.includes("2026")) this.inSync = finalByte === 0x68;
      if (modes.includes("1049") || modes.includes("1047") || modes.includes("47")) this.inAlt = finalByte === 0x68;
      return emit(params, finalByte, out, o);
    }
    // ED3 inside a synchronized frame: drop scrollback wipe mid-redraw.
    if (finalByte === 0x4a && !params.includes("?")) {
      const ps = params === "" ? "0" : (params.split(";")[0] ?? "0");
      if (this.inSync && ps === "3") return o;
    }
    return emit(params, finalByte, out, o);
  }
}

function emit(params: string, lastByte: number, out: Uint8Array, o: number): number {
  out[o++] = 0x1b;
  out[o++] = 0x5b;
  for (let c = 0; c < params.length; c++) out[o++] = params.charCodeAt(c);
  out[o++] = lastByte;
  return o;
}
