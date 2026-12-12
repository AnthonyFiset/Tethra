// A page small enough for a unit test, for the listeners of ../focus.ts: a
// tree of elements, one of which has focus, and key and pointer events that
// reach the listeners in the order a browser sends them.
//
// It is not a DOM. It does only what those listeners ask of one, and it loses
// focus the way WebKit does: without any event when the focused element is
// removed or switched off, and to nobody when a button is clicked. With
// `engine: "chromium"` a click focuses the button.

type Listener = (event: unknown) => void;
type Attributes = Record<string, string>;

class Listeners {
  readonly #byType = new Map<string, Listener[]>();
  add(type: string, listener: Listener): void {
    const list = this.#byType.get(type) ?? [];
    if (!list.includes(listener)) this.#byType.set(type, [...list, listener]);
  }
  remove(type: string, listener: Listener): void {
    this.#byType.set(type, (this.#byType.get(type) ?? []).filter((entry) => entry !== listener));
  }
  /** Calls the listeners in the order they were added, until one stops the event. */
  send(type: string, event: StandInEvent): void {
    for (const listener of this.#byType.get(type) ?? []) {
      if (event.stopped) return;
      listener(event);
    }
  }
}

export interface StandInEvent {
  type: string;
  target: StandInElement;
  key: string;
  code: string;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
  /** No further listener of the window gets the event, and its target does not either. */
  stopped: boolean;
  /** False once a listener of the window has stopped the event on its way down. */
  reachesTarget: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

/** One selector without spaces: a tag, classes, attributes with or without a value. */
function matchesOne(el: StandInElement, selector: string): boolean {
  const parts = selector.match(/^[a-z]+|\.[\w-]+|\[[^\]]+\]/gi) ?? [];
  if (parts.join("") !== selector) throw new Error(`selector not understood: ${selector}`);
  return parts.every((part) => {
    if (part.startsWith(".")) return el.classList.contains(part.slice(1));
    if (!part.startsWith("[")) return el.tagName === part.toUpperCase();
    const [, name, value] = /^\[([\w-]+)(?:='([^']*)')?\]$/.exec(part) ?? [];
    if (name === undefined) throw new Error(`selector not understood: ${selector}`);
    return value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value;
  });
}

export class StandInElement {
  parentElement: StandInElement | null = null;
  readonly children: StandInElement[] = [];
  readonly isContentEditable = false;
  disabled = false;
  /** The key-downs that reached the element and the characters typed into it, oldest first. */
  readonly received: string[] = [];
  readonly tagName: string;
  readonly ownerDocument: StandInPage["document"];
  readonly #page: StandInPage;
  readonly #attributes: Attributes;

  constructor(page: StandInPage, tag: string, attributes: Attributes) {
    this.#page = page;
    this.ownerDocument = page.document;
    this.tagName = tag.toUpperCase();
    this.#attributes = { ...attributes };
  }

  get classList(): { contains(name: string): boolean } {
    const names = (this.#attributes.class ?? "").split(" ");
    return { contains: (name) => names.includes(name) };
  }
  hasAttribute(name: string): boolean {
    return name in this.#attributes;
  }
  getAttribute(name: string): string | null {
    return this.#attributes[name] ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.#attributes[name] = value;
  }
  removeAttribute(name: string): void {
    delete this.#attributes[name];
  }

  add(tag: string, attributes: Attributes = {}): StandInElement {
    const child = new StandInElement(this.#page, tag, attributes);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  /** Takes the element off the page. Focus that was inside it is gone, and no event says so. */
  remove(): void {
    const siblings = this.parentElement?.children;
    siblings?.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
    this.#page.dropLostFocus();
  }
  /** Switches a control off or on; a control that has focus loses it without an event. */
  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.#page.dropLostFocus();
  }

  contains(other: unknown): boolean {
    for (let el = other as StandInElement | null; el; el = el.parentElement) {
      if (el === this) return true;
    }
    return false;
  }
  matches(selectors: string): boolean {
    return selectors.split(",").some((selector) => matchesOne(this, selector.trim()));
  }
  closest(selectors: string): StandInElement | null {
    for (let el: StandInElement | null = this; el; el = el.parentElement) {
      if (el.matches(selectors)) return el;
    }
    return null;
  }
  querySelector(selectors: string): StandInElement | null {
    for (const child of this.children) {
      const found = child.matches(selectors) ? child : child.querySelector(selectors);
      if (found) return found;
    }
    return null;
  }

  get isConnected(): boolean {
    return this.#page.document.documentElement.contains(this);
  }
  get offsetParent(): StandInElement | null {
    return this.isConnected ? this.parentElement : null;
  }
  /** What `focus()` can focus; a click focuses less (see `StandInPage.click`). */
  get focusable(): boolean {
    const control = ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(this.tagName);
    return this.isConnected && !this.disabled && (control || this.hasAttribute("tabindex"));
  }
  focus(): void {
    if (this.focusable) this.#page.moveFocus(this);
  }
  blur(): void {
    if (this.#page.document.activeElement === this) this.#page.moveFocus(this.#page.body);
  }
  dispatchEvent(event: StandInEvent): void {
    event.target = this;
    this.#page.deliver(event);
  }
}

export class StandInPage {
  readonly document: {
    documentElement: StandInElement;
    body: StandInElement;
    activeElement: StandInElement;
    querySelector(selectors: string): StandInElement | null;
    addEventListener(type: string, listener: Listener): void;
    removeEventListener(type: string, listener: Listener): void;
  };
  readonly body: StandInElement;
  /** Text is selected on the page. */
  selection = false;
  engine: "webkit" | "chromium" = "webkit";
  readonly #window = new Listeners();
  readonly #documentListeners = new Listeners();

  constructor() {
    const listeners = this.#documentListeners;
    this.document = {
      addEventListener: (type: string, listener: Listener) => listeners.add(type, listener),
      removeEventListener: (type: string, listener: Listener) => listeners.remove(type, listener),
    } as StandInPage["document"];
    const root = new StandInElement(this, "html", {});
    this.body = root.add("body");
    Object.assign(this.document, {
      documentElement: root,
      body: this.body,
      activeElement: this.body,
      querySelector: (selectors: string) => root.querySelector(selectors),
    });
  }

  /** Puts the page where code looks for one, for the rest of the test file. */
  install(): void {
    const globals = {
      document: this.document,
      Element: StandInElement,
      HTMLElement: StandInElement,
      Node: StandInElement,
      addEventListener: (type: string, listener: Listener) => this.#window.add(type, listener),
      removeEventListener: (type: string, listener: Listener) => this.#window.remove(type, listener),
      getSelection: () => ({ rangeCount: this.selection ? 1 : 0, isCollapsed: !this.selection }),
      KeyboardEvent: this.#keyboardEvent(),
    };
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
  }

  /** Empties the page. The listeners stay, as they do while the app runs. */
  clear(): void {
    while (this.body.children[0]) this.body.children[0].remove();
    this.selection = false;
    this.engine = "webkit";
  }

  moveFocus(to: StandInElement): void {
    if (this.document.activeElement === to) return;
    this.document.activeElement = to;
    if (to !== this.body) this.#documentListeners.send("focusin", this.#event("focusin", to));
  }
  dropLostFocus(): void {
    if (!this.document.activeElement.isConnected || this.document.activeElement.disabled) {
      this.document.activeElement = this.body;
    }
  }

  /** The constructor a page has for key events. Its target is set when the event is dispatched. */
  #keyboardEvent(): new (type: string, init: Partial<StandInEvent>) => StandInEvent {
    const make = (type: string, init: Partial<StandInEvent>) => this.#event(type, this.body, init);
    return function (type: string, init: Partial<StandInEvent>) {
      return make(type, init);
    } as unknown as new (type: string, init: Partial<StandInEvent>) => StandInEvent;
  }

  #event(type: string, target: StandInElement, init: Partial<StandInEvent> = {}): StandInEvent {
    const event: StandInEvent = {
      type,
      target,
      key: "",
      code: "",
      repeat: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      defaultPrevented: false,
      stopped: false,
      reachesTarget: true,
      ...init,
      preventDefault: () => void (event.defaultPrevented = true),
      stopPropagation: () => void (event.reachesTarget = false),
      stopImmediatePropagation: () => {
        event.stopped = true;
        event.reachesTarget = false;
      },
    };
    return event;
  }

  /** Sends an event down to its target, past the listeners of the window. */
  deliver(event: StandInEvent): void {
    this.#window.send(event.type, event);
    if (event.type !== "keydown" || !event.reachesTarget) return;
    const { ctrlKey, altKey, shiftKey, key } = event;
    const held = [ctrlKey && "Ctrl+", altKey && "Alt+", shiftKey && "Shift+"].filter(Boolean);
    event.target.received.push(held.join("") + key);
  }

  /**
   * Sends one key event to whatever has focus and returns it as the listeners
   * left it. What a press types goes to whatever has focus after the key-down,
   * unless that was prevented: a character, also one composed with Ctrl and
   * Alt, which is AltGr, and in WebKit an Escape too.
   */
  key(type: "keydown" | "keyup", key: string, init: Partial<StandInEvent> = {}): StandInEvent {
    const event = this.#event(type, this.document.activeElement, { key, code: key, ...init });
    this.deliver(event);
    const types =
      (key.length === 1 && (event.altKey || !event.ctrlKey)) ||
      key === "Enter" ||
      (key === "Escape" && this.engine === "webkit");
    if (type === "keydown" && types && !event.defaultPrevented) {
      this.document.activeElement.received.push(`typed ${key}`);
    }
    return event;
  }

  /** Presses the pointer on an element. Outside the window nobody hears it let go. */
  pointerDown(target: StandInElement): void {
    this.#window.send("pointerdown", this.#event("pointerdown", target));
  }

  /** Presses and releases the pointer on an element, then waits for the next frame. */
  async click(target: StandInElement, onClick?: () => void): Promise<void> {
    this.pointerDown(target);
    let takes: StandInElement | null = target;
    while (takes && !(takes.focusable && (takes.tagName !== "BUTTON" || this.engine === "chromium"))) {
      takes = takes.parentElement;
    }
    this.moveFocus(takes ?? this.body);
    this.#window.send("pointerup", this.#event("pointerup", target));
    this.#window.send("click", this.#event("click", target));
    onClick?.();
    await this.frame();
  }

  /** Presses the button that has focus with the keyboard: a click without a pointer. */
  async pressFocused(key: "Enter" | " "): Promise<void> {
    const button = this.document.activeElement;
    this.key("keydown", key);
    this.#window.send("click", this.#event("click", button));
    this.key("keyup", key);
    await this.frame();
  }

  /** Waits until what was asked for the next frame has run. */
  frame(): Promise<void> {
    return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }
}
