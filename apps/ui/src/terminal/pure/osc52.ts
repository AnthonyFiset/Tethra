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
  | { op: "ignore"; why: "malformed" | "empty" | "otherSelection" }
  | { op: "write"; selection: string; text: string; bytes: number }
  | { op: "writeBlocked"; why: "pref" | "tooLarge" | "notBase64"; bytes: number }
  | { op: "read"; selection: string }
  /** A read the setting does not allow. It gets no answer of any kind. */
  | { op: "readBlocked" };

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * `data` is the OSC payload after "52;", which is what an xterm.js OSC
 * handler for 52 receives. The selection may be empty: that is the form tmux
 * sends, and it means the clipboard.
 */
export function decideOsc52(data: string, pref: Osc52Pref): Osc52Decision {
  const sep = data.indexOf(";");
  if (sep === -1) return { op: "ignore", why: "malformed" };
  const selection = data.slice(0, sep);
  const payload = data.slice(sep + 1);
  if (!/^[cpqs0-7]*$/.test(selection)) return { op: "ignore", why: "malformed" };
  if (payload === "?") {
    return pref === "readWrite" ? { op: "read", selection } : { op: "readBlocked" };
  }
  // xterm's rule is "anything that is not base64 clears the selection". A
  // program must not be able to wipe the clipboard, so an empty payload is
  // ignored and garbage is refused below.
  if (payload === "") return { op: "ignore", why: "empty" };
  // The primary and secondary selections and the cut buffers (p, q, s, 0-7)
  // do not exist here. A write that names only those goes nowhere; it is not
  // put on the clipboard in their place.
  if (selection !== "" && !selection.includes("c")) {
    return { op: "ignore", why: "otherSelection" };
  }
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
    // Decoding drops a byte order mark, which can be all there was.
    if (text === "") return { op: "ignore", why: "empty" };
    return { op: "write", selection, text, bytes: bytes.length };
  } catch {
    return { op: "writeBlocked", why: "notBase64", bytes: approx };
  }
}

export interface Osc52Reply {
  /** The sequence to send to the program. */
  reply: string;
  /** True when the clipboard was over the limit and the answer is empty. */
  withheld: boolean;
}

/**
 * The answer to a permitted read of the clipboard. There is no answer to a
 * read that is not permitted: nothing at all is sent for one.
 *
 * Over the limit the answer is empty, never a truncated clipboard: a cut
 * could land inside a UTF-8 sequence, and the program could not tell that the
 * text was partial.
 *
 * The answer names one selection: the one asked for when the request named
 * exactly one, the clipboard otherwise. A request can name several
 * ("52;ps;?"), and an answer that repeated those letters would put a word of
 * the program's choosing on the command line of a shell that reads the answer
 * as typed text.
 */
export function encodeOsc52Reply(selection: string, text: string): Osc52Reply {
  const bytes = new TextEncoder().encode(text);
  const withheld = bytes.length > OSC52_MAX_READ_BYTES;
  let b64 = "";
  if (!withheld) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    b64 = btoa(bin);
  }
  const named = selection.length === 1 ? selection : "c";
  return { reply: `\u001b]52;${named};${b64}\u001b\\`, withheld };
}
