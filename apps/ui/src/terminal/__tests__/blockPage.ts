// As much of a browser page as the block overlay (../blockChrome.ts) asks for:
// elements with attributes, styles and children, events, and the focus. There
// is no layout: a test says where the terminal's rows are, and reads back where
// an element is from what was written to it. Every write is counted.

import assert from "node:assert/strict";

import type { RowFrame } from "../blockChrome";

type Listener = (event: Event) => void;

interface Listening {
  type: string;
  listener: Listener;
  capture: boolean;
}

/** Something events are sent to: an element, or the window. */
class Target {
  private listening: Listening[] = [];

  addEventListener(type: string, listener: Listener, how?: { capture?: boolean }): void {
    this.listening.push({ type, listener, capture: how?.capture === true });
  }

  removeEventListener(type: string, listener: Listener, how?: { capture?: boolean }): void {
    this.listening = this.listening.filter(
      (one) => one.type !== type || one.listener !== listener || one.capture !== (how?.capture === true),
    );
  }

  /** How many listeners are left. */
  get heard(): number {
    return this.listening.length;
  }

  hear(event: Event, capture: boolean): void {
    for (const one of [...this.listening]) {
      if (one.type === event.type && one.capture === capture) one.listener(event);
    }
  }
}

const BOUNDARY_EVENTS = ["pointerleave", "pointerenter"];

/** A page with one terminal's surface and the overlay's root in it. */
export class Page {
  readonly body = new FakeElement(this, "body");
  readonly surface = new FakeElement(this, "div");
  readonly root = new FakeElement(this, "div");
  readonly window = new Target();
  activeElement: FakeElement = this.body;
  /** Whether the focus came from the keyboard, as a browser keeps track of it. */
  focusVisible = true;
  /** What was written to the page since the last `take`. */
  private writes: string[] = [];

  /** Makes this the page that `document` and `window` are. */
  enter(): this {
    this.body.insertBefore(this.surface, null);
    this.surface.insertBefore(this.root, null);
    const page = this;
    define("document", {
      createElement: (tag: string) => new FakeElement(page, tag),
      createElementNS: (_: string, tag: string) => new FakeElement(page, tag),
      get activeElement() {
        return page.activeElement;
      },
    });
    define("addEventListener", this.window.addEventListener.bind(this.window));
    define("removeEventListener", this.window.removeEventListener.bind(this.window));
    this.take();
    return this;
  }

  note(what: string): void {
    this.writes.push(what);
  }

  /** The writes since the last call. */
  take(): string[] {
    return this.writes.splice(0);
  }

  /** The root, as the overlay takes it. */
  get host(): HTMLElement {
    return this.root as unknown as HTMLElement;
  }

  /** Sends an event the way a browser does: down to the target, then up. */
  fire(target: FakeElement, type: string, over: Record<string, unknown> = {}): { prevented: boolean } {
    const seen = { prevented: false };
    let stopped = false;
    const event = {
      type,
      target,
      button: 0,
      buttons: 0,
      clientX: 0,
      clientY: 0,
      detail: 0,
      preventDefault: () => {
        seen.prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
      ...over,
    } as unknown as Event;
    const path: Target[] = [];
    for (let el: FakeElement | null = target; el; el = el.parentElement) path.push(el);
    if (BOUNDARY_EVENTS.includes(type)) path.length = 1;
    else path.push(this.window);
    for (const one of [...path].reverse()) one.hear(event, true);
    for (const one of path) {
      if (stopped) break;
      one.hear(event, false);
    }
    return seen;
  }

  /** Puts the focus on an element, or takes it from all. */
  focus(el: FakeElement | null): void {
    const before = this.activeElement;
    const next = el ?? this.body;
    if (next === before) return;
    this.activeElement = next;
    if (before !== this.body) this.fire(before, "focusout");
    if (next !== this.body) this.fire(next, "focusin");
  }

  /** The focus goes nowhere when what had it leaves the page. */
  left(el: FakeElement): void {
    if (el.contains(this.activeElement)) this.activeElement = this.body;
  }

  /** The elements in the overlay that match, in their order. */
  all(selector: string): FakeElement[] {
    return this.root.querySelectorAll(selector);
  }

  /** The only element that matches. */
  one(selector: string): FakeElement {
    const found = this.all(selector);
    if (found.length !== 1) throw new Error(`${found.length} elements match ${selector}`);
    return found[0];
  }
}

function define(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export class FakeElement extends Target {
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  private readonly attributes = new Map<string, string>();
  private readonly styles = new Map<string, string>();
  private ownText = "";

  constructor(
    private readonly page: Page,
    readonly tag: string,
  ) {
    super();
  }

  readonly style = {
    setProperty: (name: string, value: string): void => {
      this.page.note(`style ${name}`);
      this.styles.set(name, value);
    },
    getPropertyValue: (name: string): string => this.styles.get(name) ?? "",
  };

  readonly dataset = new Proxy({} as Record<string, string | undefined>, {
    get: (_, name: string) =>
      this.attributes.get(`data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`),
  });

  setAttribute(name: string, value: string): void {
    this.page.note(name);
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.page.note(name);
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(text: string) {
    this.page.note("text");
    this.ownText = text;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  insertBefore(child: FakeElement, before: FakeElement | null): void {
    if (child.parentElement) child.remove();
    this.page.note("insert");
    const at = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(at, 0, child);
    child.parentElement = this;
  }

  appendChild(child: FakeElement): void {
    this.insertBefore(child, null);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.page.note("remove");
    this.page.left(this);
    this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
    this.parentElement = null;
  }

  contains(other: FakeElement | null): boolean {
    for (let el = other; el; el = el.parentElement) if (el === this) return true;
    return false;
  }

  /** One simple selector: a tag, classes and attributes, or the visible focus. */
  matches(selector: string): boolean {
    if (selector === ":focus-visible") {
      return this.page.focusVisible && this.page.activeElement === this;
    }
    const parts = selector.match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/g);
    if (!parts || parts.join("") !== selector) throw new Error(`the page does not know ${selector}`);
    const classes = (this.attributes.get("class") ?? "").split(" ");
    return parts.every((part) => {
      if (part.startsWith(".")) return classes.includes(part.slice(1));
      if (!part.startsWith("[")) return part === this.tag;
      const [name, value] = part.slice(1, -1).split("=");
      const own = this.attributes.get(name);
      return own !== undefined && (value === undefined || value === `"${own}"`);
    });
  }

  closest(selector: string): FakeElement | null {
    for (let el: FakeElement | null = this; el; el = el.parentElement) if (el.matches(selector)) return el;
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  /** What it is, for a message. */
  toString(): string {
    const tag = [this.tag, this.attributes.get("class")].filter(Boolean).join(" ");
    return [`<${tag}>`, this.attributes.get("data-button")].filter(Boolean).join(" ");
  }

  blur(): void {
    if (this.page.activeElement === this) this.page.focus(null);
  }

  focus(): void {
    this.page.focus(this);
  }

  click(): void {
    this.page.fire(this, "click");
  }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number } {
    return { left: 0, top: 0, right: 0, bottom: 0 };
  }

  private px(name: string): number {
    const value = this.styles.get(name) ?? "0";
    // What stands on the rows, or at the top of the window if that is nearer.
    const onRows = /^calc\((-?[\d.]+)px - min\(var\(--block-down, 0px\), ([\d.]+)px\)\)$/.exec(value);
    if (!onRows) return Number.parseFloat(value);
    const down = Number.parseFloat(this.page.host.style.getPropertyValue("--block-down") || "0");
    return Number(onRows[1]) - Math.min(down, Number(onRows[2]));
  }

  /** Where the element is, from what was written to it and what it stands on:
   * its top and bottom edge, from the root's. */
  get edges(): [number, number] {
    let top = 0;
    for (let el: FakeElement | null = this; el && el !== this.page.root; el = el.parentElement) {
      top += el.px("top");
      const moved = /^translateY\((-?[\d.]+)px\)$/.exec(el.styles.get("transform") ?? "");
      if (moved) top += Number(moved[1]);
    }
    return [top, top + this.px("height")];
  }
}

/** Fails unless both are one and the same element. `assert.equal` would say so
 * by printing the whole page from each of them, which takes minutes. */
export function sameElement(found: FakeElement | null, wanted: FakeElement | null): void {
  assert.ok(found === wanted, `found ${found}, not ${wanted}`);
}

/** Rows of a whole number of pixels, under each other. */
export function rowsAt(rows: number, rowHeight = 17, top = 8): RowFrame {
  return {
    edges: Array.from({ length: rows + 1 }, (_, row) => top + row * rowHeight),
    left: 14,
    width: 1000,
    rowHeight,
    rootWidth: 1028,
    rootHeight: top * 2 + rows * rowHeight,
    rootTop: 100,
  };
}
