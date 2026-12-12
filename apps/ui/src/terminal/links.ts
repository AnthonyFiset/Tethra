/**
 * Links in a terminal: web addresses in the output, and the hyperlinks that
 * programs print (OSC 8).
 *
 * Whatever ran in the terminal wrote them, so a link opens only on the user's
 * own click, with Cmd held unless they have chosen otherwise, and only when
 * it is a web address. Any other target is copied. An address that signs in
 * somewhere is asked about first. The program sees nothing of a click that
 * follows a link.
 */

import type { ILinkProvider, Terminal } from "@xterm/xterm";

import { detectChromeStyle } from "../lib/chrome";
import { openExternal, writeClipboardText } from "../lib/ipc";
import { getPref } from "../lib/prefs";
import { createLinkTooltip } from "./LinkTooltip";
import type { FeatureContext } from "./features";
import { pushNotice } from "./notices";
import { copyOnlyNotice, linkTooltipLines, signsIn, type TooltipLine } from "./pure/linkMessages";
import {
  classifyTarget,
  otherHostShown,
  provideLinksFor,
  type CellRange,
  type LinkVerdict,
  type OtherTarget,
  type WebTarget,
} from "./pure/linkText";

/** An address found in the text, or a hyperlink, whose text can be anything. */
export type LinkSource = "detected" | "osc8";

export interface TerminalLink {
  source: LinkSource;
  /** The target as the output gives it. */
  target: string;
}

/** The link under the pointer. */
export interface HoveredLink extends TerminalLink {
  /** What may be done with it. */
  verdict: LinkVerdict;
}

interface Port {
  ctx: FeatureContext;
  hovered?: HoveredLink;
}

const ports = new Map<string, Port>();

/** The link that the pointer is on in a session's terminal, if it is on one. */
export function getHoveredLink(sessionId: string): HoveredLink | undefined {
  return ports.get(sessionId)?.hovered;
}

// ------------------------------------------------------------ the question

/** A link that signs in and waits for the user's yes. The object never changes. */
export interface LinkQuestion {
  /** A new number for every question. */
  id: number;
  sessionId: string;
  target: WebTarget;
}

const waiting = new Map<string, { question: LinkQuestion; resolve(go: boolean): void }>();
const listeners = new Set<() => void>();
let lastQuestionId = 0;

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** The question a session has on show, if any. */
export function getLinkQuestion(sessionId: string): LinkQuestion | undefined {
  return waiting.get(sessionId)?.question;
}

/** Call `listener` whenever any session's question appears or goes. */
export function subscribeLinkQuestions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Say no to what a session is asking: nobody is left to answer it. */
export function cancelLinkQuestion(sessionId: string): void {
  const entry = waiting.get(sessionId);
  if (entry) answerLinkQuestion(sessionId, entry.question.id, false);
}

/** Answer the question with that number, if it is still the one on show. */
export function answerLinkQuestion(sessionId: string, id: number, go: boolean): void {
  const entry = waiting.get(sessionId);
  if (entry?.question.id !== id) return;
  waiting.delete(sessionId);
  changed();
  entry.resolve(go);
}

function ask(sessionId: string, target: WebTarget): Promise<boolean> {
  cancelLinkQuestion(sessionId); // the user has gone on to another link
  return new Promise((resolve) => {
    const question = Object.freeze({ id: ++lastQuestionId, sessionId, target });
    waiting.set(sessionId, { question, resolve });
    changed();
  });
}

// ------------------------------------------------------- following a link

function writeText(sessionId: string, text: string): Promise<boolean> {
  const clipboard = ports.get(sessionId)?.ctx.clipboard;
  return clipboard ? clipboard.writeText(text) : writeClipboardText(text);
}

async function copyAddress(sessionId: string, address: string): Promise<void> {
  if (await writeText(sessionId, address)) return;
  pushNotice({
    sessionId,
    key: "link-not-copied",
    tone: "warning",
    text: "The address could not be copied.",
  });
}

/** Copy the address of a link: what would be opened, or the target as it is. */
export function copyLinkAddress(link: HoveredLink, sessionId: string): Promise<void> {
  const { verdict } = link;
  return copyAddress(sessionId, verdict.kind === "open" ? verdict.url : verdict.text);
}

async function openWeb(sessionId: string, target: WebTarget): Promise<void> {
  if (signsIn(target) && !(await ask(sessionId, target))) return;
  try {
    await openExternal(target.url);
  } catch {
    pushNotice({
      sessionId,
      key: "link-not-opened",
      tone: "warning",
      text: "The link could not be opened in the browser.",
      action: { label: "Copy address", run: () => void copyAddress(sessionId, target.url) },
    });
  }
}

async function copyInstead(sessionId: string, { reason, text }: OtherTarget): Promise<void> {
  const copied = await writeText(sessionId, text);
  pushNotice({
    sessionId,
    key: "link-copied",
    tone: copied ? "info" : "warning",
    text: copyOnlyNotice(reason, copied),
  });
}

export interface LinkRequest {
  sessionId: string;
  /** Where the link was found. The same rules hold for both. */
  source?: LinkSource;
  /**
   * False for a click without the key that opens links. It follows a link
   * only when the user has chosen that in Settings.
   */
  modifier?: boolean;
}

/**
 * Follow a link the user has clicked in a session's terminal. The target is
 * as the output gives it: whether it is opened, asked about or copied is
 * decided here, for both engines.
 */
export function openTerminalLink(
  target: string,
  { sessionId, modifier = true }: LinkRequest,
): void {
  if (!modifier && getPref("linkOpen") !== "click") return;
  const verdict = classifyTarget(target);
  if (verdict.kind === "open") void openWeb(sessionId, verdict);
  else void copyInstead(sessionId, verdict);
}

/** What a menu offers for a link: opening it only when it is a web address. */
export function linkActions(
  link: HoveredLink,
  sessionId: string,
): { openLink?: () => void; copyLink: () => void } {
  const { source, target, verdict } = link;
  return {
    openLink:
      verdict.kind === "open" ? () => openTerminalLink(target, { sessionId, source }) : undefined,
    copyLink: () => void copyLinkAddress(link, sessionId),
  };
}

// ------------------------------------------------------------ the keyboard

/** A link on screen, found without the pointer. */
export interface NearbyLink {
  link: HoveredLink;
  /** What the pointer would be told about it, but for how to follow it. */
  about: TooltipLine[];
  /** Where it begins, or the top left where that is off screen: the row and column, from 0. */
  row: number;
  column: number;
}

/** Links of a line as the pointer would find them; `y` counts the buffer's lines from 1. */
function linksOnLine(terminal: Terminal, y: number): Array<TerminalLink & { range: CellRange }> {
  // Hyperlinks come from a provider of xterm's own, which it keeps with the
  // others. Where that list has gone, the addresses in the text are left.
  const core = (
    terminal as unknown as {
      _core?: { _linkProviderService?: { linkProviders?: readonly ILinkProvider[] } };
    }
  )._core;
  const found: Array<TerminalLink & { range: CellRange }> = [];
  for (const provider of core?._linkProviderService?.linkProviders?.slice(0, 1) ?? []) {
    provider.provideLinks(y, (links) => {
      for (const { text, range } of links ?? []) found.push({ source: "osc8", target: text, range });
    });
  }
  const none = { activate: () => undefined };
  for (const { text, range } of provideLinksFor(terminal, y, none) ?? []) {
    found.push({ source: "detected", target: text, range });
  }
  return found;
}

/**
 * The link on screen that is nearest to the selection, or to the cursor when
 * nothing is selected. Rows count first; of two as near, the upper one is
 * taken, because output stands above the prompt.
 */
export function findNearbyLink(sessionId: string): NearbyLink | undefined {
  const terminal = ports.get(sessionId)?.ctx.terminal;
  if (!terminal) return undefined;
  const { viewportY, baseY, cursorX, cursorY } = terminal.buffer.active;
  const selected = terminal.getSelectionPosition()?.start;
  const anchor = selected ?? { x: cursorX, y: baseY + cursorY };
  const row = Math.min(terminal.rows - 1, Math.max(0, anchor.y - viewportY));
  for (let distance = 0; distance < terminal.rows; distance++) {
    for (const at of distance === 0 ? [row] : [row - distance, row + distance]) {
      if (at < 0 || at >= terminal.rows) continue;
      const y = viewportY + at + 1;
      // How many cells lie between the anchor's column and the link on this row.
      const away = ({ start, end }: CellRange): number => {
        const from = start.y === y ? start.x - 1 : 0;
        const to = end.y === y ? end.x - 1 : terminal.cols - 1;
        return Math.max(from - anchor.x, anchor.x - to, 0);
      };
      // Sorting keeps a hyperlink ahead of an address in its own text, as the pointer does.
      const [nearest] = linksOnLine(terminal, y).sort((a, b) => away(a.range) - away(b.range));
      if (!nearest) continue;
      const { source, target, range } = nearest;
      const verdict = classifyTarget(target);
      const firstRow = range.start.y - 1 - viewportY;
      return {
        link: { source, target, verdict },
        about: linkTooltipLines({
          verdict,
          shownHost:
            verdict.kind === "open" ? otherHostShown(terminal, range, verdict.host) : undefined,
          gesture: "",
        }).filter(({ kind }) => kind !== "hint"),
        row: Math.max(0, firstRow),
        column: firstRow < 0 ? 0 : range.start.x - 1,
      };
    }
  }
  return undefined;
}

/** Whether a key press asks for the link nearest to the cursor: Cmd+Shift+O, or Ctrl+Shift+O elsewhere. */
export function isLinkKey(event: KeyboardEvent): boolean {
  // The letter is the one the layout puts there, as for the app's other keys;
  // the place of the key stands in where a layout has no Latin letters.
  const isO = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === "o" : event.code === "KeyO";
  if (!isO || !event.shiftKey || event.altKey) return false;
  return detectChromeStyle() === "mac"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

/** That key, as a menu shows it. */
export function linkKeyLabel(): string {
  return detectChromeStyle() === "mac" ? "⇧⌘O" : "Ctrl+Shift+O";
}

// ------------------------------------------------------------ the pointer

/** The delay of every tooltip in the app. */
const TOOLTIP_DELAY_MS = 350;

/** xterm's class for the pointing hand. */
const HAND = "xterm-cursor-pointer";

/** Keys that go with another one; pressing one is not typing. */
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "AltGraph", "Shift", "CapsLock", "Fn"]);

/** Whether the key that opens links is held, Cmd on a Mac and Ctrl elsewhere, and no other. */
function holdsOpeningKey(event: MouseEvent | KeyboardEvent): boolean {
  if (event.altKey || event.shiftKey) return false;
  return detectChromeStyle() === "mac"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

/** Listen ahead of everything in the page, xterm included. Returns how to stop. */
function listen<E extends Event>(
  target: EventTarget,
  type: string,
  listener: (event: E) => void,
  passive = false,
): () => void {
  const options = { capture: true, passive };
  target.addEventListener(type, listener as EventListener, options);
  return () => target.removeEventListener(type, listener as EventListener, options);
}

/** The pointer on one link. */
interface Hover {
  link: HoveredLink;
  range: CellRange;
  /** The buffer's first line on screen: once that moves, the pointer is elsewhere. */
  viewportY: number;
  element: HTMLElement;
  screen: HTMLElement;
  /** Where the pointer is in the window. */
  at: { x: number; y: number };
  /** The key that opens links is held. */
  modifier: boolean;
  /** The pointer has moved here. The tooltip comes after that, and only once. */
  noticed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** There was a selection when the button went down. */
  hadSelection: boolean;
  /** xterm has taken the link back. */
  leaving: boolean;
  stops: Array<() => void>;
}

function isOn(hover: Hover, link: TerminalLink, range: CellRange): boolean {
  return (
    hover.link.source === link.source &&
    hover.link.target === link.target &&
    hover.range.start.x === range.start.x &&
    hover.range.start.y === range.start.y &&
    hover.range.end.x === range.end.x &&
    hover.range.end.y === range.end.y
  );
}

/** Find the links of one terminal, show where they lead, and follow them on a click. */
export function installLinks(ctx: FeatureContext): void {
  const { sessionId, terminal } = ctx;
  const port: Port = { ctx };
  ports.set(sessionId, port);
  const tooltip = createLinkTooltip();
  let hover: Hover | undefined;
  let stopRelease: (() => void) | undefined;

  // A program that tracks the mouse has the plain clicks.
  const plainClickOpens = (): boolean =>
    ctx.pref("linkOpen") === "click" && terminal.modes.mouseTrackingMode === "none";

  const showHand = ({ screen, modifier }: Hover): void => {
    screen.classList.toggle(HAND, modifier || plainClickOpens());
  };

  const dismissTooltip = (on: Hover): void => {
    clearTimeout(on.timer);
    tooltip.hide();
  };

  const end = (): void => {
    if (!hover) return;
    dismissTooltip(hover);
    for (const stop of hover.stops) stop();
    hover = undefined;
    port.hovered = undefined;
  };

  const showTooltip = (on: Hover): void => {
    const { link, range, viewportY, element, screen, at } = on;
    const { verdict } = link;
    const box = screen.getBoundingClientRect();
    const rowHeight = box.height / terminal.rows;
    const row = Math.min(terminal.rows - 1, Math.max(0, Math.floor((at.y - box.top) / rowHeight)));
    const column = viewportY + row + 1 === range.start.y ? range.start.x - 1 : 0;
    const gesture = detectChromeStyle() === "mac" ? "⌘ click" : "Ctrl+click";
    const lines = linkTooltipLines({
      verdict,
      shownHost:
        verdict.kind === "open" ? otherHostShown(terminal, range, verdict.host) : undefined,
      gesture: plainClickOpens() ? "Click" : gesture,
    });
    tooltip.show(element, lines, {
      top: box.top + row * rowHeight,
      bottom: box.top + (row + 1) * rowHeight,
      left: box.left + column * (box.width / terminal.cols),
      pointer: at.x,
    });
  };

  const moved = (on: Hover, event: MouseEvent): void => {
    on.at = { x: event.clientX, y: event.clientY };
    on.modifier = holdsOpeningKey(event);
    showHand(on);
    if (on.noticed) return;
    on.noticed = true;
    // Nothing comes up in the way of a drag, nor where one has just ended.
    if (event.buttons !== 0) return;
    on.timer = setTimeout(() => showTooltip(on), TOOLTIP_DELAY_MS);
  };

  const keyChanged = (on: Hover, event: KeyboardEvent): void => {
    on.modifier = holdsOpeningKey(event);
    showHand(on);
    if (event.type === "keydown" && !MODIFIER_KEYS.has(event.key)) dismissTooltip(on);
  };

  // With the key held the press is not for xterm: no selection begins, the
  // program gets no mouse report, and the keyboard stays where it is. The
  // link is followed when the button comes up, if the pointer is still on it.
  const pressed = (on: Hover, event: MouseEvent): void => {
    dismissTooltip(on);
    on.hadSelection = terminal.hasSelection();
    if (event.button !== 0 || !holdsOpeningKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const { link, range, element } = on;
    const doubled = event.detail > 1; // the first click has followed it already
    stopRelease?.();
    stopRelease = listen<MouseEvent>(window, "mouseup", (release) => {
      if (release.button !== 0) return;
      stopRelease?.();
      stopRelease = undefined;
      if (!element.contains(release.target as Node)) return;
      release.preventDefault();
      release.stopPropagation();
      if (!doubled && hover && isOn(hover, link, range)) {
        openTerminalLink(link.target, { sessionId, source: link.source });
      }
    });
  };

  const enter = (event: MouseEvent, link: TerminalLink, range: CellRange): void => {
    const { viewportY } = terminal.buffer.active;
    if (hover?.viewportY === viewportY && isOn(hover, link, range)) {
      // The row was drawn again: xterm takes the link back and offers it anew.
      hover.leaving = false;
      showHand(hover);
      return;
    }
    end();
    const { element } = terminal;
    const screen = element?.querySelector<HTMLElement>(".xterm-screen");
    if (!element || !screen) return;
    const on: Hover = {
      link: { ...link, verdict: classifyTarget(link.target) },
      range,
      viewportY,
      element,
      screen,
      at: { x: event.clientX, y: event.clientY },
      modifier: holdsOpeningKey(event),
      noticed: false,
      hadSelection: false,
      leaving: false,
      stops: [
        listen<MouseEvent>(element, "mousemove", (move) => moved(on, move)),
        listen<MouseEvent>(element, "mousedown", (press) => pressed(on, press)),
        listen(element, "wheel", () => dismissTooltip(on), true),
        listen<KeyboardEvent>(window, "keydown", (key) => keyChanged(on, key)),
        listen<KeyboardEvent>(window, "keyup", (key) => keyChanged(on, key)),
        listen(window, "blur", () => {
          on.modifier = false;
          showHand(on);
          dismissTooltip(on);
        }),
      ],
    };
    hover = on;
    port.hovered = on.link;
    showHand(on);
    // An event that is over tells of no movement: the output brought the link
    // under a pointer at rest, and nobody has asked about it.
    if (event.eventPhase !== 0) moved(on, event);
  };

  const leave = (): void => {
    const on = hover;
    if (!on) return;
    on.leaving = true;
    queueMicrotask(() => {
      if (on.leaving && hover === on) end();
    });
  };

  // With `linkOpen` at "click". xterm calls this for every click on a link,
  // with any button and with any key held.
  const clicked = (event: MouseEvent, link: TerminalLink): void => {
    if (event.button !== 0 || event.detail > 1) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (!plainClickOpens()) return;
    // A click that ends a selection, or one made by dragging, is no request.
    if (hover?.hadSelection || terminal.hasSelection()) return;
    openTerminalLink(link.target, { sessionId, source: link.source, modifier: false });
  };

  ctx.onDispose(
    terminal.registerLinkProvider({
      provideLinks: (y, callback) =>
        callback(
          provideLinksFor(terminal, y, {
            activate: (event, target) => clicked(event, { source: "detected", target }),
            hover: (event, target, { range }) => enter(event, { source: "detected", target }, range),
            leave,
          }),
        ),
    }),
  );
  terminal.options.linkHandler = {
    // xterm would keep quiet about the others, and they are copied.
    allowNonHttpProtocols: true,
    activate: (event, target) => clicked(event, { source: "osc8", target }),
    hover: (event, target, range) => enter(event, { source: "osc8", target }, range),
    leave,
  };
  ctx.onDispose({
    dispose: () => {
      end();
      stopRelease?.();
      cancelLinkQuestion(sessionId);
      if (ports.get(sessionId) === port) ports.delete(sessionId);
    },
  });
}
