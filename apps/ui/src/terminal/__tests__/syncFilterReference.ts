// The output filter as it was first written: one byte at a time, so that every
// step can be read off. syncFilter.ts copies whole runs instead and has to give
// the same bytes; its test holds the two against each other.

type State = "ground" | "esc" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

export class ReferenceFilter {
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
    if (!this.inSync && this.state === "ground" && !containsEsc(input)) {
      return input;
    }

    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      const byte = input[i]!;
      switch (this.state) {
        case "ground":
          if (byte === 0x1b) {
            this.state = "esc";
          } else {
            out.push(byte);
          }
          break;
        case "esc":
          if (byte === 0x5b) {
            // CSI
            this.state = "csi";
            this.csi = "";
          } else if (byte === 0x5d) {
            // OSC — pass through verbatim until BEL or ST
            out.push(0x1b, byte);
            this.state = "osc";
          } else if (byte === 0x50) {
            // DCS (e.g. tmux passthrough) — pass through verbatim until ST
            out.push(0x1b, byte);
            this.state = "dcs";
          } else {
            out.push(0x1b, byte);
            this.state = "ground";
          }
          break;
        case "osc":
          out.push(byte);
          if (byte === 0x07) {
            this.state = "ground";
          } else if (byte === 0x1b) {
            this.state = "osc_esc";
          }
          break;
        case "osc_esc":
          out.push(byte);
          this.state = byte === 0x5c ? "ground" : "osc";
          break;
        case "dcs":
          out.push(byte);
          if (byte === 0x1b) {
            this.state = "dcs_esc";
          }
          break;
        case "dcs_esc":
          out.push(byte);
          this.state = byte === 0x5c ? "ground" : "dcs";
          break;
        case "csi": {
          // Collect until a final byte (0x40–0x7E).
          if (byte >= 0x40 && byte <= 0x7e) {
            const params = this.csi;
            const final = String.fromCharCode(byte);
            this.state = "ground";
            this.csi = "";
            this.handleCsi(params, final, out);
          } else if (byte >= 0x20 && byte <= 0x3f) {
            if (this.csi.length < 64) {
              this.csi += String.fromCharCode(byte);
            } else {
              emitRawCsi(this.csi, byte, out);
              this.state = "ground";
              this.csi = "";
            }
          } else {
            emitRawCsi(this.csi, byte, out);
            this.state = "ground";
            this.csi = "";
          }
          break;
        }
      }
    }
    return Uint8Array.from(out);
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

  /** Drop partial CSI / stuck sync state (reconnect, dispose). */
  reset(): void {
    this.state = "ground";
    this.csi = "";
    this.inSync = false;
    this.inAlt = false;
  }

  private handleCsi(params: string, final: string, out: number[]): void {
    // DEC private mode set/reset: track DEC 2026 sync and alt-screen state.
    if (params.startsWith("?") && (final === "h" || final === "l")) {
      const modes = params
        .slice(1)
        .split(";")
        .map((p) => p.trim());
      if (modes.includes("2026")) {
        this.inSync = final === "h";
      }
      if (
        modes.includes("1049") ||
        modes.includes("1047") ||
        modes.includes("47")
      ) {
        this.inAlt = final === "h";
      }
      emitCsi(params, final, out);
      return;
    }

    // ED3 inside a synchronized frame: drop scrollback wipe mid-redraw.
    if (final === "J" && !params.includes("?")) {
      const ps = params === "" ? "0" : (params.split(";")[0] ?? "0");
      if (this.inSync && ps === "3") {
        return;
      }
    }

    emitCsi(params, final, out);
  }
}

function emitRawCsi(params: string, lastByte: number, out: number[]): void {
  out.push(0x1b, 0x5b);
  for (let c = 0; c < params.length; c++) {
    out.push(params.charCodeAt(c));
  }
  out.push(lastByte);
}

function emitCsi(params: string, final: string, out: number[]): void {
  out.push(0x1b, 0x5b);
  for (let i = 0; i < params.length; i++) {
    out.push(params.charCodeAt(i));
  }
  out.push(final.charCodeAt(0));
}

function containsEsc(data: Uint8Array): boolean {
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x1b) return true;
  }
  return false;
}
