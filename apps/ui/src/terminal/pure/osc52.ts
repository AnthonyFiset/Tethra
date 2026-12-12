/**
 * What to do with an OSC 52 clipboard request, as a pure function: the OSC
 * payload and the user's setting in, a decision out. No clipboard, no
 * terminal.
 */

export type Osc52Pref = "off" | "write" | "readWrite";

/** Largest text a program may place on the clipboard in one request (decoded UTF-8 bytes). */
export const OSC52_MAX_WRITE_BYTES = 1024 * 1024;
/** Largest clipboard text sent back for a permitted read. */
export const OSC52_MAX_READ_BYTES = 1024 * 1024;

export type Osc52Decision =
  | { op: "ignore"; why: "malformed" | "empty" }
  | { op: "write"; selection: string; text: string; bytes: number }
  | { op: "writeBlocked"; why: "pref" | "tooLarge" | "notBase64"; bytes: number }
  | { op: "read"; selection: string }
  | { op: "readBlocked"; selection: string };

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * `data` is the OSC payload after "52;", which is what an xterm.js OSC
 * handler for 52 receives. The selection may be empty: that is the form tmux
 * sends.
 */
export function decideOsc52(data: string, pref: Osc52Pref): Osc52Decision {
  const sep = data.indexOf(";");
  if (sep === -1) return { op: "ignore", why: "malformed" };
  const selection = data.slice(0, sep);
  const payload = data.slice(sep + 1);
  if (!/^[cpqs0-7]*$/.test(selection)) return { op: "ignore", why: "malformed" };
  if (payload === "?") {
    return pref === "readWrite"
      ? { op: "read", selection }
      : { op: "readBlocked", selection };
  }
  // xterm's rule is "anything that is not base64 clears the selection". A
  // program must not be able to wipe the clipboard, so an empty payload is
  // ignored and garbage is refused below.
  if (payload === "") return { op: "ignore", why: "empty" };
  const approx = Math.floor((payload.length * 3) / 4);
  if (pref === "off") return { op: "writeBlocked", why: "pref", bytes: approx };
  // The size is checked on the encoded form first, so an oversized payload is
  // never decoded.
  if (approx > OSC52_MAX_WRITE_BYTES + 2) {
    return { op: "writeBlocked", why: "tooLarge", bytes: approx };
  }
  if (payload.length % 4 === 1 || !B64.test(payload)) {
    return { op: "writeBlocked", why: "notBase64", bytes: approx };
  }
  try {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length > OSC52_MAX_WRITE_BYTES) {
      return { op: "writeBlocked", why: "tooLarge", bytes: bytes.length };
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return { op: "write", selection, text, bytes: bytes.length };
  } catch {
    return { op: "writeBlocked", why: "notBase64", bytes: approx };
  }
}

/**
 * The reply to a read. With `text` null the answer is empty: it carries no
 * clipboard data.
 */
export function encodeOsc52Reply(selection: string, text: string | null): string {
  let b64 = "";
  if (text !== null) {
    const bytes = new TextEncoder().encode(text);
    // Over the cap the answer is empty, never a truncated clipboard: a cut
    // could land inside a UTF-8 sequence, and the program could not tell that
    // the text was partial.
    if (bytes.length <= OSC52_MAX_READ_BYTES) {
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      b64 = btoa(bin);
    }
  }
  return `\u001b]52;${selection || "c"};${b64}\u001b\\`;
}
