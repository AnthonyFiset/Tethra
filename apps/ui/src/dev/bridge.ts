/**
 * Dev-only automation bridge for the REAL app (Tauri / WKWebView).
 *
 * The mock harness (`dev:web`) cannot exercise tmux, PTYs, WKWebView paint
 * or native chrome — every regression that shipped through it was invisible
 * there. This bridge lets `scripts/app-drive.mjs` evaluate JS inside the
 * live window and read back terminal buffers, overlay DOM, block state.
 *
 * It works only in an app that `scripts/dev-app.mjs` has started: that one
 * runs on data of its own, and its Rust side hands the page a token. In any
 * other app, `tauri dev` included, nobody has one and the bridge stays off.
 * What passes between the page and the driver, and why each message carries a
 * proof, is at the top of scripts/lib/app-driver.mjs.
 *
 * Compiled out of production builds (`import.meta.env.DEV`).
 */
import { devInvoke, vaultLock, vaultStatus } from "../lib/ipc";
import {
  getTerminalInstance,
  listTerminalSessionIds,
} from "../terminal/registry";
import {
  debugBlockState,
  getBlockChromeSnapshot,
  getBlockText,
  sessionScreenApp,
} from "../terminal/blocks";
import { TERMINAL_CAPS } from "../terminal/capabilities";
import { getNotices } from "../terminal/notices";
import { appearanceDebugState } from "../terminal/theme";
import { installReplayHooks } from "./hooks";

type Job = { id: string; js: string; mac: string };

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(
    value,
    (_k, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (typeof v === "function") return `[fn ${v.name}]`;
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[cycle]";
        seen.add(v);
        if (v instanceof Element) {
          return { tag: v.tagName, cls: v.className, text: v.textContent };
        }
      }
      return v;
    },
    0,
  );
}

/** Snapshot of one terminal: viewport rows + geometry + block chrome. */
function termSnapshot(sessionId: string, opts?: { scrollback?: number }) {
  const t = getTerminalInstance(sessionId);
  if (!t) return null;
  const buf = t.buffer.active;
  const rows: string[] = [];
  for (let y = buf.viewportY; y < buf.viewportY + t.rows; y++) {
    rows.push(buf.getLine(y)?.translateToString(true) ?? "");
  }
  const back = Math.max(0, opts?.scrollback ?? 0);
  const scrollback: string[] = [];
  for (let y = Math.max(0, buf.viewportY - back); y < buf.viewportY; y++) {
    scrollback.push(buf.getLine(y)?.translateToString(true) ?? "");
  }
  const overlay = Array.from(
    document.querySelectorAll(".tethra-block-overlay-root > *"),
  ).map((el) => {
    // Where it is drawn, from the overlay's top: blocks are placed by a
    // transform, which no style property tells.
    const box = el.getBoundingClientRect();
    const root = (el.parentElement as HTMLElement).getBoundingClientRect();
    return {
      cls: (el as HTMLElement).className,
      top: `${Math.round(box.top - root.top)}px`,
      height: `${Math.round(box.height)}px`,
      text: (el.textContent ?? "").slice(0, 120),
    };
  });
  return {
    sessionId,
    cols: t.cols,
    rows: t.rows,
    bufferType: buf.type,
    baseY: buf.baseY,
    viewportY: buf.viewportY,
    length: buf.length,
    cursor: { x: buf.cursorX, y: buf.cursorY },
    atBottom: buf.viewportY === buf.baseY,
    viewport: rows,
    scrollback,
    overlay,
    blocks: debugBlockState(sessionId),
    snapshot: getBlockChromeSnapshot(sessionId),
  };
}

async function runJob(job: Job): Promise<{ ok: boolean; value: string }> {
  try {
    const fn = new Function(
      "dev",
      `return (async () => {\n${job.js}\n})()`,
    ) as (dev: unknown) => Promise<unknown>;
    const value = await fn(devApi);
    return { ok: true, value: safeJson(value === undefined ? null : value) };
  } catch (error) {
    return {
      ok: false,
      value:
        error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
          : String(error),
    };
  }
}

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Escape: 27,
  Backspace: 8,
  Tab: 9,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  Delete: 46,
  PageUp: 33,
  PageDown: 34,
  " ": 32,
};

/**
 * The keys of a US keyboard that give a sign: its number, what it writes, and
 * what it writes with Shift. The number is not that of the character: 33 is
 * Page Up and not "!".
 */
const SIGN_KEYS: [keyCode: number, code: string, plain: string, shifted: string][] = [
  ...[...")!@#$%^&*("].map(
    (sign, digit): [number, string, string, string] => [48 + digit, `Digit${digit}`, `${digit}`, sign],
  ),
  [186, "Semicolon", ";", ":"],
  [187, "Equal", "=", "+"],
  [188, "Comma", ",", "<"],
  [189, "Minus", "-", "_"],
  [190, "Period", ".", ">"],
  [191, "Slash", "/", "?"],
  [192, "Backquote", "`", "~"],
  [219, "BracketLeft", "[", "{"],
  [220, "Backslash", "\\", "|"],
  [221, "BracketRight", "]", "}"],
  [222, "Quote", "'", '"'],
];

/** The key that writes or is `key`, as a browser describes it. */
function keyOf(key: string): { keyCode: number; code: string; shiftKey: boolean } {
  const named = KEY_CODES[key];
  if (named !== undefined) return { keyCode: named, code: key === " " ? "Space" : key, shiftKey: false };
  if (/^[a-z]$/i.test(key)) {
    const capital = key.toUpperCase();
    return { keyCode: capital.charCodeAt(0), code: `Key${capital}`, shiftKey: key === capital };
  }
  const sign = SIGN_KEYS.find(([, , plain, shifted]) => key === plain || key === shifted);
  // Other characters come from an input method, which names no key.
  if (!sign) return { keyCode: 0, code: "", shiftKey: false };
  return { keyCode: sign[0], code: sign[1], shiftKey: key === sign[3] };
}

const consoleLog: { level: string; text: string; at: number }[] = [];

const devApi = {
  sessions: () => listTerminalSessionIds(),
  term: getTerminalInstance,
  snapshot: termSnapshot,
  blocks: debugBlockState,
  chrome: getBlockChromeSnapshot,
  /** The notices on show in a session's corner, oldest first. */
  notices: getNotices,
  /** The theme in use, whether the document has it, and how many terminals follow it. */
  appearance: appearanceDebugState,
  /**
   * Dispatch a keyboard event the way a user keypress reaches the app —
   * to the focused element, with keyCode set (xterm keys off keyCode for
   * Enter/arrows; the prompt panel keys off `key`).
   */
  key: (key: string, init: KeyboardEventInit = {}) => {
    const target = (document.activeElement as HTMLElement | null) ?? window;
    const { keyCode, code, shiftKey } = keyOf(key);
    const ev = new KeyboardEvent("keydown", {
      key,
      code,
      shiftKey,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      ...init,
    } as KeyboardEventInit);
    return target.dispatchEvent(ev);
  },
  /** Console errors/warnings since the bridge started (newest last). */
  console: () => consoleLog.slice(-200),
  clearConsole: () => {
    consoleLog.length = 0;
  },
  screenApp: (sessionId: string) => sessionScreenApp(sessionId),
  /** What the app says it can do: see terminal/capabilities.ts. */
  caps: () => TERMINAL_CAPS,
  /** The text of a block as Copy gives it, or null when there is none. */
  blockText: getBlockText,
  /** Pastes into the focused element, as Cmd+V does with text. */
  paste: (text: string) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  },
  /**
   * Clicks on a cell of the screen, counted from 0, as a mouse does: it comes
   * there first, and rests long enough for what is under it to be found.
   */
  clickCell: async (sessionId: string, col: number, row: number, init: MouseEventInit = {}) => {
    const t = getTerminalInstance(sessionId);
    const screen = t?.element?.querySelector(".xterm-screen");
    if (!t || !screen) throw new Error(`no terminal on the screen for ${sessionId}`);
    const box = screen.getBoundingClientRect();
    const at = {
      clientX: box.x + ((col + 0.5) * box.width) / t.cols,
      clientY: box.y + ((row + 0.5) * box.height) / t.rows,
    };
    const mouse = (type: string, buttons: number): void => {
      const target = document.elementFromPoint(at.clientX, at.clientY) ?? screen;
      target.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, view: window, detail: 1, buttons, ...at, ...init }),
      );
    };
    for (const type of ["mouseover", "mousemove", "mousemove"]) {
      mouse(type, 0);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    mouse("mousedown", 1);
    mouse("mouseup", 0);
    mouse("click", 0);
  },
  lock: () => vaultLock(),
  vault: () => vaultStatus(),
  /** Unlocks the app's own vault. The page does not see the password. */
  unlock: () => devInvoke("dev_unlock"),
  /** The page as WebKit draws it: a PNG in base64. */
  picture: () => devInvoke<string>("dev_picture"),
  /** What could be seen of the app on the screen, as macOS has it. */
  presence: () => devInvoke("dev_presence"),
  /** Whether WebKit draws the page. One that stands still shows old frames. */
  frames: async (ms = 500) => {
    let count = 0;
    const step = (): void => {
      count += 1;
      handle = requestAnimationFrame(step);
    };
    let handle = requestAnimationFrame(step);
    await new Promise((resolve) => setTimeout(resolve, ms));
    cancelAnimationFrame(handle);
    return { visibility: document.visibilityState, perSecond: Math.round((count * 1000) / ms) };
  },
  type: (text: string) => {
    for (const ch of text) {
      devApi.key(ch);
      // xterm takes printable keys from keydown except space (keyCode 32
      // is not in its keydown table) — it reads that from keypress. Real
      // typing always produces the keypress; synthesize it.
      if (ch === " ") {
        const target = document.activeElement;
        if (target?.classList.contains("xterm-helper-textarea")) {
          target.dispatchEvent(
            new KeyboardEvent("keypress", {
              key: " ",
              code: "Space",
              keyCode: 32,
              which: 32,
              charCode: 32,
              bubbles: true,
              cancelable: true,
            } as KeyboardEventInit),
          );
        }
      }
    }
  },
  click: (selector: string) => {
    const el = document.querySelector(selector) as HTMLElement | null;
    if (!el) throw new Error(`no element for ${selector}`);
    el.click();
    return true;
  },
  /** Find a clickable element by its visible text. */
  clickText: (text: string, root: ParentNode = document) => {
    const candidates = Array.from(
      root.querySelectorAll("button, a, [role='button'], [role='menuitem']"),
    ) as HTMLElement[];
    // Exact text first: "VPS NLD" must not resolve to "Test · VPS NLD".
    const hit =
      candidates.find((el) => (el.textContent ?? "").trim() === text) ??
      candidates.find((el) => (el.textContent ?? "").trim().includes(text));
    if (!hit) throw new Error(`no clickable element containing "${text}"`);
    hit.click();
    return true;
  },
  layout: () => {
    // The tabs that are not in front stay in the document.
    const pick = (sel: string) => {
      const el = Array.from(document.querySelectorAll(sel)).find((found) =>
        found.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { sel, x: r.x, y: r.y, w: r.width, h: r.height };
    };
    return {
      window: { w: window.innerWidth, h: window.innerHeight },
      terminal: pick("[data-terminal-surface]"),
      xtermScreen: pick(".xterm-screen"),
      promptPanel: pick("textarea[placeholder]"),
      activeElement: (document.activeElement as HTMLElement | null)?.tagName,
    };
  },
};

let started = false;

export function startDevBridge(): void {
  if (started) return;
  started = true;
  // The replay hooks decide for themselves where they exist (dev servers and
  // the mock bundle); everything below is for dev servers only.
  installReplayHooks();
  if (!import.meta.env.DEV) return;
  (window as unknown as { __tethraDev?: unknown }).__tethraDev = devApi;
  // Only the REAL app polls the driver. dev:web pages get `__tethraDev`
  // for console/Playwright use but must not steal jobs meant for Tauri —
  // both polling the same port made a mock tab answer real-app commands.
  if (!("__TAURI_INTERNALS__" in window)) return;
  for (const level of ["error", "warn"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      consoleLog.push({
        level,
        text: args
          .map((a) => (a instanceof Error ? (a.stack ?? a.message) : String(a)))
          .join(" ")
          .slice(0, 500),
        at: Date.now(),
      });
      orig(...args);
    };
  }
  window.addEventListener("error", (e) => {
    consoleLog.push({
      level: "uncaught",
      text: String(e.message),
      at: Date.now(),
    });
  });

  void devInvoke<{ port: number; token: string }>("dev_bridge").then(
    ({ port, token }) => work(`http://127.0.0.1:${port}`, token),
    () => undefined,
  );
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Makes proofs with the token: the `proof` of scripts/lib/app-driver.mjs. */
export async function prover(token: string): Promise<(...parts: unknown[]) => Promise<string>> {
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    bytes.encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return async (...parts) =>
    toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(JSON.stringify(parts)))));
}

/**
 * Asks the driver for one job, runs it with `run` and answers. Resolves to
 * whether the driver proved itself; nothing else ever reaches `run`.
 */
export async function workOnce(
  driver: string,
  proof: Awaited<ReturnType<typeof prover>>,
  run: (job: Job) => Promise<{ ok: boolean; value: string }>,
): Promise<boolean> {
  const post = (route: string, body: unknown) =>
    fetch(`${driver}${route}`, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const { nonce } = (await (await post("/hello", {})).json()) as { nonce: string };
  const challenge = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const response = await post("/poll", {
    nonce,
    challenge,
    mac: await proof("poll", nonce, challenge),
  });
  if (response.status === 204) return true;
  if (response.status !== 200) return false;
  const job = (await response.json()) as Job;
  if (job.mac !== (await proof("job", job.id, challenge, job.js))) return false;
  const { ok, value } = await run(job);
  await post("/result", { id: job.id, ok, value, mac: await proof("result", job.id, ok, value) });
  return true;
}

async function work(driver: string, token: string): Promise<void> {
  const proof = await prover(token);
  for (;;) {
    // The launcher ends the app when the driver is gone, so this is rare.
    const trusted = await workOnce(driver, proof, runJob).catch(() => false);
    if (!trusted) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
