// Who has the keyboard in a session.
//
// A session has two places to type: the editor line of its prompt panel and
// the terminal itself. Which one is right depends on what the session is
// doing, and this module is the one place that decides it:
//
// - `focusSessionInput` gives the keyboard to the right one, now. The app
//   calls it when it closes something that had the keyboard.
// - `settleSessionFocus` does the same when the session changes phase or its
//   pane becomes the active one, within the limits of `settleDecision`.
// - `releaseSessionFocus` takes the keyboard away from a session whose pane
//   the user no longer types in.
// - The focus net notices that nobody has the keyboard and gives it back.
// - `isUnclaimedKey` tells the panel which keys to type although its editor
//   does not have the keyboard.
//
// One rule holds for every key press: it belongs to a session only when focus
// is on the session's editor or terminal, or on the page itself with no dialog
// or menu open. While anything else has focus the key is meant for that, for a
// button as much as for a field. A key that is held stays with whatever it was
// meant for when it went down.
//
// The net exists because of one browser behaviour: when the focused element
// is removed from the page, WebKit fires neither `blur` nor `focusout`. Focus
// is then on <body>, and every key goes nowhere until the user clicks. A bar
// that closes on Escape removes its own field in exactly this way.

import { isNativeMetalSession } from "../nativeMetal";
import { focusTerminal, getTerminalInstance } from "../registry";

export type InputFocusTarget = "editor" | "terminal" | "none";

/** What this module needs from the terminal registry. Unit tests put a stand-in here. */
export interface TerminalAccess {
  /** Gives the session's terminal the keyboard. False when the session has no terminal. */
  focus(sessionId: string): boolean;
  /** The textarea an xterm terminal reads keys from, once the terminal is on the page. */
  textarea(sessionId: string): HTMLTextAreaElement | undefined;
}

const registryAccess: TerminalAccess = {
  focus(sessionId) {
    if (!isNativeMetalSession(sessionId) && !getTerminalInstance(sessionId)) {
      return false;
    }
    focusTerminal(sessionId);
    return true;
  },
  textarea: (sessionId) => getTerminalInstance(sessionId)?.textarea,
};

let terminals: TerminalAccess = registryAccess;

/** Replaces the terminal registry; returns the function that puts it back. */
export function setTerminalAccess(access: TerminalAccess): () => void {
  const previous = terminals;
  terminals = access;
  return () => {
    terminals = previous;
  };
}

/**
 * Surfaces that own the keyboard while they are on the page: a dialog (the
 * lock screen is the browser's own `<dialog>`), a menu, the command palette.
 */
const OVERLAY =
  "dialog[open], [role='dialog'], [role='alertdialog'], [role='menu'], [data-radix-menu-content], [cmdk-root], [data-command-palette]";

/**
 * A field that takes a secret: the lock screen, a credentials form. While one
 * is on the page, focus is never moved to a terminal on its own. A password
 * typed a moment too late must not land in a shell.
 */
const SECRET_FIELD = "input[type='password']";

/**
 * What the user cannot see. The app keeps the panes of other tabs, and the
 * workspace behind the home view, mounted and marked like this; a menu
 * returns focus to an anchor marked like this when it closes. An open dialog
 * marks everything behind it in the same way.
 */
const HIDDEN_PANE = "[aria-hidden='true']";

/** What a session has on the page: its terminal's area and its panel's editor. */
const SESSION_PART = "[data-terminal-surface], [data-tethra-prompt-input]";

/**
 * True for a field the user types text into and for anything inside an
 * overlay. A key aimed at one of these belongs to it, never to the session.
 */
export function isTextEntryTarget(node: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(node instanceof HTMLElement)) {
    return false;
  }
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  return node.closest(OVERLAY) !== null;
}

/** On the page, laid out, and not in a pane the app has hidden. */
function canTakeFocus(el: HTMLElement): boolean {
  return el.isConnected && el.offsetParent !== null && el.closest(HIDDEN_PANE) === null;
}

/** Focuses the element and says whether it has the keyboard now. */
function focusElement(el: HTMLElement): boolean {
  el.focus({ preventScroll: true });
  return el.ownerDocument.activeElement === el;
}

// ---------------------------------------------------------------- editors

interface EditorEntry {
  el: HTMLTextAreaElement;
  wantsKeys: () => boolean;
  isActive: () => boolean;
}

/** The mounted prompt panels, by session. */
const editors = new Map<string, EditorEntry>();

/**
 * A prompt panel announces its editor while it is mounted.
 *
 * `wantsKeys` says whether the editor is the place to type right now: the
 * panel is the active pane's and the session is at a prompt. `isActive` says
 * whether the panel is the active pane's, whatever the session is doing.
 *
 * Returns the function that takes the registration back.
 */
export function registerEditor(
  sessionId: string,
  el: HTMLTextAreaElement,
  wantsKeys: () => boolean,
  isActive: () => boolean = wantsKeys,
): () => void {
  const entry: EditorEntry = { el, wantsKeys, isActive };
  editors.set(sessionId, entry);
  installFocusNet();
  return () => {
    // A panel that mounts twice removes its first registration last.
    if (editors.get(sessionId) === entry) editors.delete(sessionId);
  };
}

/**
 * Gives the keyboard to the session's input target: the editor when the
 * session's panel is mounted and at a prompt, the terminal in every other
 * case (a program is running, a full-screen program has the screen, the
 * panel is turned off, the session is drawn by the native engine).
 */
export function focusSessionInput(sessionId: string): InputFocusTarget {
  const entry = editors.get(sessionId);
  if (entry && entry.wantsKeys() && canTakeFocus(entry.el) && focusElement(entry.el)) {
    return "editor";
  }
  return terminals.focus(sessionId) ? "terminal" : "none";
}

/**
 * `focusSessionInput`, once the key or click being handled is over.
 *
 * For a handler that closes the field holding the keyboard. WebKit sends the
 * rest of a key press, its `keypress`, to whatever has focus by then. A
 * handler that moves focus to a terminal while it handles the key-down
 * therefore types that key into the session: the Escape that closes a bar
 * would reach the running program. A handler that has already called
 * `preventDefault()` on the key may call `focusSessionInput` directly.
 */
export function focusSessionInputAfterEvent(sessionId: string): void {
  setTimeout(() => focusSessionInput(sessionId), 0);
}

/**
 * Takes the keyboard away from the session when its editor or its terminal
 * has it. For a pane the user no longer types in: it went behind the home
 * view or another tab, another pane was chosen, or the session went offline.
 * Focus left there is invisible, and what the user types next would reach a
 * program in a session they are not looking at.
 *
 * Says whether the session had the keyboard.
 */
export function releaseSessionFocus(sessionId: string): boolean {
  for (const el of [editors.get(sessionId)?.el, terminals.textarea(sessionId)]) {
    if (el && el.ownerDocument.activeElement === el) {
      el.blur();
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------- phase changes

export interface SettleState {
  /** The session's panel is the active pane's. */
  active: boolean;
  /** Focus is on this session's editor or on this session's terminal. */
  focusIsOwn: boolean;
  /** Nothing the user can see has focus. */
  focusIsNowhere: boolean;
  overlayOpen: boolean;
  /** Text is selected in the page. */
  pageSelection: boolean;
  /** The pane has just become the active one: its session opened, or its tab or pane was chosen. */
  activated?: boolean;
  /** Focus is in a field the user types into that is no terminal's: Find, Assist, a form. */
  focusInOtherField?: boolean;
}

/**
 * Whether a session may move the keyboard to its input target.
 *
 * A session that changed phase may move it between its own editor and
 * terminal, and may pick it up when nobody has it. It takes it from nothing
 * else: a command that ends while the user types in Find leaves the keyboard
 * in Find.
 *
 * A session whose pane has just become the active one also takes it from
 * another session's terminal and from a button or a tab: choosing a pane is
 * choosing where to type. A field the user types into keeps it even then.
 */
export function settleDecision(s: SettleState): "take" | "leave" {
  if (!s.active) return "leave";
  if (s.focusIsOwn) return "take";
  if (s.overlayOpen) return "leave";
  if (s.focusIsNowhere) return s.pageSelection ? "leave" : "take";
  return s.activated === true && s.focusInOtherField !== true ? "take" : "leave";
}

/**
 * The session's phase changed, or, with `activated`, its pane became the
 * active one: the keyboard follows to the session's input target when
 * `settleDecision` allows it.
 *
 * Nothing here knows whether a session without a panel is the active pane's
 * (a full-screen program has the screen, the panel is turned off). The caller
 * does, and calls only when it is. When something else has the keyboard then,
 * the net gives it to that session's terminal once the other thing is gone; a
 * session that has a panel the net finds by itself.
 */
export function settleSessionFocus(sessionId: string, activated = false): InputFocusTarget {
  if (typeof document === "undefined") return "none";
  const entry = editors.get(sessionId);
  const active = document.activeElement;
  const bar = openBarField();
  const decision = settleDecision({
    active: entry ? entry.isActive() : true,
    focusIsOwn:
      active !== null && (active === entry?.el || active === terminals.textarea(sessionId)),
    focusIsNowhere: bar === null && nobodyHasFocus(),
    overlayOpen: overlayOpen(),
    pageSelection: pageSelection(),
    activated,
    focusInOtherField: bar !== null || (isTextEntryTarget(active) && !isTerminalTarget(active)),
  });
  if (decision === "take") return focusSessionInput(sessionId);
  if (!entry) remembered = terminals.textarea(sessionId) ?? remembered;
  return "none";
}

// ---------------------------------------------------- whose key press it is

/**
 * Where a key press lands: on a session's editor or terminal, on the page
 * itself because nothing the user can see has focus, or on something else
 * that has it.
 */
export type KeyAim = "session" | "page" | "elsewhere";

export interface KeyState {
  aim: KeyAim;
  /** An overlay or a field that takes a secret is on the page. */
  overlayOpen: boolean;
  /** Find or Assist is open and the keyboard is still its own: see `barField`. */
  barOpen: boolean;
}

/**
 * Whether a key press belongs to a session. One that lands on nothing is
 * typing for the session that is on screen, unless a dialog, a menu or an
 * open bar has the better claim to it. One that lands on a button never is:
 * Enter presses the button and Tab leaves it, and neither may reach a shell.
 */
export function isSessionKey(s: KeyState): boolean {
  if (s.aim !== "page") return s.aim === "session";
  return !s.overlayOpen && !s.barOpen;
}

function keyAim(target: EventTarget | null): KeyAim {
  if (!(target instanceof Element)) return "page";
  if (target === document.body || target === document.documentElement) return "page";
  if (target.closest(HIDDEN_PANE) !== null) return "page";
  return isTerminalTarget(target) ? "session" : "elsewhere";
}

/** The state `isSessionKey` decides on. The page is searched for overlays only when that matters. */
function keyState(event: KeyboardEvent): KeyState {
  const aim = keyAim(event.target);
  if (aim !== "page") return { aim, overlayOpen: false, barOpen: false };
  return { aim, overlayOpen: overlayOpen(), barOpen: openBarField() !== null };
}

/** The key-downs that landed on nothing and belong to the session on screen. */
const unclaimed = new WeakSet<Event>();

/**
 * For a listener that types keys into the session on behalf of the whole
 * window: whether this key-down landed on nothing and belongs to the session.
 * A repeat of a held key never does. The press began in something that has
 * closed since, like the Escape that closed a bar; a key held from the start
 * repeats in the editor, which its first key-down focused.
 *
 * The answer is settled before any other handler runs. A menu that closes on
 * Escape is gone by the time the next listener looks, and the Escape would
 * pass for one that nothing had a claim to.
 */
export function isUnclaimedKey(event: KeyboardEvent): boolean {
  return unclaimed.has(event);
}

export interface HeldKeyState {
  /** The key-down is a repeat of a key that is being held. */
  repeat: boolean;
  /** The key belonged to a session when it went down: see `isSessionKey`. */
  beganInSession: boolean;
  /** The key-down is aimed at a session's editor or terminal. */
  aimedAtSession: boolean;
}

/**
 * Whether a key-down is typed where it is aimed. A repeat is dropped when the
 * key went down elsewhere and the keyboard has moved to a session since. The
 * first key-down did its work: it closed the bar, pressed the button, chose
 * the menu item. The repeats are the same press, and in the session a held
 * Escape would reach the running program and a held Enter would run the line
 * at the prompt.
 */
export function heldKeyDecision(s: HeldKeyState): "type" | "drop" {
  return s.repeat && !s.beganInSession && s.aimedAtSession ? "drop" : "type";
}

/** Keys that are held for the sake of another one. They go down during a hold without ending it. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Fn",
]);

/** The key that went down last, and whether it belonged to a session then. */
let down: { code: string; inSession: boolean } | null = null;

// ------------------------------------------------------------ the focus net

export interface NetState {
  /** Nobody has focus: the document's active element is <body>, nothing, or something the user cannot see. */
  activeIsBody: boolean;
  /** An overlay or a field that takes a secret is on the page. */
  overlayOpen: boolean;
  /** The event carries the Command key. */
  metaKey: boolean;
  /** Text is selected in the page. */
  pageSelection: boolean;
  /** The terminal that last had focus is still on screen and can take it again. */
  rememberedUsable: boolean;
  /** The active pane has a prompt panel, which names the session to give focus to. */
  activePanel?: boolean;
  /** The event is a key-down repeated by a key that is being held. */
  heldKey?: boolean;
}

/**
 * Whether the net gives the keyboard back. It does when nobody has it and
 * there is a place to put it, unless an overlay is open, the key is part of a
 * Command chord, or text is selected in the page: Cmd+C must still copy that
 * selection, and focusing a textarea would drop it.
 *
 * A repeat of a held key never does it either. That press began in whatever
 * had the keyboard before, usually the bar its first key-down closed, and
 * with focus on a terminal the rest of the press would be typed into the
 * session. Releasing the key gives the keyboard back.
 */
export function netDecision(s: NetState): "restore" | "skip" {
  if (!s.activeIsBody || s.overlayOpen || s.metaKey || s.pageSelection) return "skip";
  if (s.heldKey === true) return "skip";
  return s.rememberedUsable || s.activePanel === true ? "restore" : "skip";
}

/** The terminal target that had focus last: an editor or an xterm textarea. */
let remembered: HTMLElement | null = null;

/** Focus is in an overlay, or was until the overlay closed. */
let overlayHadFocus = false;
/** What had focus last outside every overlay. */
let focusedOutside: EventTarget | null = null;
/** The pointer went down and its click is not over: the button, if any, that took focus from that. */
let press: { button: EventTarget | null } | null = null;

/**
 * The field of a bar above the session, Find or Assist, that the user was
 * typing in last. While the bar is open the keyboard stays with it, also when
 * nothing has focus: WebKit takes focus from a field when a button of its bar
 * is clicked, and a field that is switched off while the bar waits for an
 * answer loses it too. Giving it to the session then would type the answer to
 * the bar, or the Escape meant to close it, into the running program. A click
 * outside the bar and focus on anything else end that.
 */
let barField: HTMLElement | null = null;

/** The bar's field, while the user can see it. */
function openBarField(): HTMLElement | null {
  if (barField !== null && !canTakeFocus(barField)) barField = null;
  return barField;
}

/** Whether a node is in the field's bar, which ends below the first ancestor that has part of a session in it. */
function inBarOf(field: HTMLElement, node: Node): boolean {
  let bar = field;
  for (let up = bar.parentElement; up !== null; up = up.parentElement) {
    if (up.matches(SESSION_PART) || up.querySelector(SESSION_PART) !== null) break;
    bar = up;
  }
  return bar.contains(node);
}

function isTerminalTarget(node: EventTarget | null): node is HTMLElement {
  return (
    node instanceof HTMLElement &&
    (node.hasAttribute("data-tethra-prompt-input") ||
      node.classList.contains("xterm-helper-textarea"))
  );
}

/** A session's editor or terminal in a pane that the app has hidden. */
function isHiddenTerminal(node: EventTarget | null): node is HTMLElement {
  return isTerminalTarget(node) && node.closest(HIDDEN_PANE) !== null && !overlayOpen();
}

/**
 * Nothing the user can see has the keyboard. Focus is on <body>, or it was
 * left on something hidden: a field in the pane of another tab, the anchor a
 * closed menu handed it back to.
 */
function nobodyHasFocus(): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body || active === document.documentElement) {
    return true;
  }
  return active.closest(HIDDEN_PANE) !== null;
}

/** A dialog, a menu or a field for a secret is on the page: the keyboard is theirs. */
export function overlayOpen(): boolean {
  return document.querySelector(OVERLAY) !== null || document.querySelector(SECRET_FIELD) !== null;
}

function pageSelection(): boolean {
  const selection = window.getSelection();
  return selection !== null && selection.rangeCount > 0 && !selection.isCollapsed;
}

/** The session whose panel is the active pane's. */
function activePanelSession(): string | null {
  for (const [sessionId, entry] of editors) {
    if (entry.isActive()) return sessionId;
  }
  return null;
}

/** True when the element is the editor or the terminal of a session that has a panel. */
function belongsToPanel(el: HTMLElement): boolean {
  for (const [sessionId, entry] of editors) {
    if (entry.el === el || terminals.textarea(sessionId) === el) return true;
  }
  return false;
}

function onFocusIn(event: FocusEvent): void {
  const target = event.target;
  if (target instanceof Element && target.closest(OVERLAY) !== null) {
    overlayHadFocus = true;
    return;
  }
  // A menu that closes passes focus to the button that opened it, also when
  // the button was clicked and the keyboard was on a session until then. The
  // user did not choose to type on that button, so the session gets the
  // keyboard back. A button that had focus before its menu opened keeps it.
  const opener =
    overlayHadFocus && target !== focusedOutside && !isTextEntryTarget(target) ? target : null;
  overlayHadFocus = false;
  if (opener !== null) {
    requestAnimationFrame(() => runNet(false, false, opener));
    return;
  }
  focusedOutside = target;
  if (!isTerminalTarget(target)) {
    if (isTextEntryTarget(target)) {
      barField = target as HTMLElement;
    } else {
      if (press !== null) press.button = target;
      if (barField !== null && !inBarOf(barField, target as Node)) barField = null;
    }
    return;
  }
  barField = null;
  remembered = target;
  if (!target.classList.contains("xterm-helper-textarea")) return;
  // A click in the grid focuses the terminal's own textarea. While its
  // session is at a prompt the editor is the place to type, so the editor
  // takes the keyboard back. What is selected in the grid is not touched.
  for (const [sessionId, entry] of editors) {
    if (terminals.textarea(sessionId) !== target) continue;
    if (entry.wantsKeys() && canTakeFocus(entry.el)) focusElement(entry.el);
    return;
  }
}

/**
 * Gives the keyboard back when nobody has it. `button` is one that has focus
 * without the user having chosen to type there, because it was clicked or
 * because its menu closed: it counts as nobody.
 */
function runNet(metaKey: boolean, heldKey = false, button: EventTarget | null = null): void {
  const active = document.activeElement;
  if (!nobodyHasFocus() && active !== button) return;
  // A session's panel lets go of the keyboard when the session is hidden, but
  // a full-screen program has no panel. Its terminal kept focus behind the
  // home view, and what was typed there went to the program.
  if (isHiddenTerminal(active)) active.blur();
  // An open bar comes first. A field that is switched off does not take
  // focus, and then nobody has it until the bar's answer is there.
  let direct = openBarField();
  const panel = direct === null ? activePanelSession() : null;
  // Without a panel in the active pane (a full-screen program, the panel
  // turned off) the terminal that had focus last gets it back, if it is still
  // on screen. One that belongs to another pane's panel is not used: that
  // pane is not the active one.
  if (direct === null && panel === null && remembered !== null) {
    if (!remembered.isConnected) remembered = null;
    else if (canTakeFocus(remembered) && !belongsToPanel(remembered)) direct = remembered;
  }
  const decision = netDecision({
    activeIsBody: true,
    overlayOpen: overlayOpen(),
    metaKey,
    pageSelection: pageSelection(),
    rememberedUsable: direct !== null,
    activePanel: panel !== null,
    heldKey,
  });
  if (decision === "skip") return;
  if (panel !== null) focusSessionInput(panel);
  else if (direct !== null) focusElement(direct);
}

function onKey(event: KeyboardEvent): void {
  // Chosen from the native menu, the home view hides a session without any
  // event that the net could see, and the first key is still aimed at it. The
  // other listeners of the window get that key: it may be typing for a panel.
  if (event.type === "keydown" && isHiddenTerminal(event.target)) event.stopPropagation();
  if (event.type === "keydown" && !event.repeat) {
    press = null;
    const state = keyState(event);
    const inSession = isSessionKey(state);
    if (inSession && state.aim === "page") unclaimed.add(event);
    if (!MODIFIER_KEYS.has(event.key)) down = { code: event.code, inSession };
  } else if (event.type === "keydown") {
    const held = heldKeyDecision({
      repeat: true,
      beganInSession: down === null || down.code !== event.code || down.inSession,
      aimedAtSession: isTerminalTarget(event.target),
    });
    if (held === "drop") {
      // Stopped here, at the window, before the editor, the terminal and the
      // app's own key handlers see it.
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
  }
  // The key-up that follows an Escape which closed a bar is what restores
  // focus, so the key after it is not lost.
  runNet(event.metaKey || event.key === "Meta", event.type === "keydown" && event.repeat);
  if (unclaimed.has(event)) passOn(event);
}

/**
 * A key that landed on nothing has just made the net give a terminal the
 * keyboard. A character gets there by itself: the press goes on with a
 * `keypress`, and that goes to whatever has focus by then. Any other key is
 * its key-down and nothing else: the first arrow or Backspace after a dialog
 * closed by itself would be lost. The terminal gets it as an event of its own,
 * and nobody else sees the one that landed on nothing.
 */
function passOn(event: KeyboardEvent): void {
  const terminal = document.activeElement;
  if (!isTerminalTarget(terminal) || !terminal.classList.contains("xterm-helper-textarea")) return;
  if (event.key.length === 1 && (event.altKey || !event.ctrlKey)) return;
  if (MODIFIER_KEYS.has(event.key) || event.key === "Dead" || event.isComposing) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const { key, code, keyCode, location, ctrlKey, shiftKey, altKey } = event;
  terminal.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      code,
      keyCode,
      location,
      ctrlKey,
      shiftKey,
      altKey,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function onPress(event: PointerEvent): void {
  press = { button: null };
  const target = event.target;
  if (barField === null || !(target instanceof Element)) return;
  if (target.closest(OVERLAY) === null && !inBarOf(barField, target)) barField = null;
}

function onPointer(): void {
  // A click that closes something removes the focused field inside its click
  // handler: look one frame later. WebKit does not focus a button that is
  // clicked. Other engines do, but the user did not choose to type there. A
  // button that is pressed with the keyboard has focus for a reason.
  const button = press?.button ?? null;
  requestAnimationFrame(() => {
    press = null;
    runNet(false, false, button);
  });
}

/** Where the installed net keeps the function that removes it, one per window. */
const NET_SLOT = "__tethraFocusNetOff";

/**
 * Installs the focus net's listeners on this window, once. Safe to call
 * again; a hot reload of this module replaces the listeners of the old one.
 * Does nothing where there is no document.
 *
 * It does not ask `document.hasFocus()`: key and pointer events reach a
 * window only when it can take them, and the call is false in a web view
 * that is not the key window.
 */
export function installFocusNet(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const slot = window as unknown as Record<string, (() => void) | undefined>;
  if (slot[NET_SLOT] === removeNet) return;
  slot[NET_SLOT]?.();
  document.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("pointerdown", onPress, true);
  window.addEventListener("pointerup", onPointer, true);
  window.addEventListener("click", onPointer, true);
  slot[NET_SLOT] = removeNet;
}

function removeNet(): void {
  document.removeEventListener("focusin", onFocusIn, true);
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("keyup", onKey, true);
  window.removeEventListener("pointerdown", onPress, true);
  window.removeEventListener("pointerup", onPointer, true);
  window.removeEventListener("click", onPointer, true);
}

installFocusNet();
