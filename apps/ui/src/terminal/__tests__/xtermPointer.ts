// The mouse over a terminal without a DOM. Links are found by the providers
// xterm itself asks, its own for hyperlinks among them, and are entered, left
// and clicked in the order of xterm's Linkifier; a press or a release that
// gets through to xterm is reported to the program by xterm's own encoder.
// What open() would have set up is stood in for here: the terminal's two
// elements, and a page that can be listened to. If xterm renames a part, the
// helper fails instead of testing nothing.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";

const CELL = { width: 8, height: 16 };
/** Where the top left cell is in the window. */
const ORIGIN = { left: 100, top: 50 };
export const WINDOW = { width: 1200, height: 800 };

interface Listening {
  type: string;
  listener: (event: unknown) => void;
}

/** What can be listened to. Every listener of the link code runs in the capture phase. */
class Target {
  readonly listening: Listening[] = [];
  addEventListener = (type: string, listener: (event: unknown) => void, options?: unknown): void => {
    assert.equal((options as { capture?: boolean }).capture, true, `${type}: ahead of xterm`);
    this.listening.push({ type, listener });
  };
  removeEventListener = (type: string, listener: (event: unknown) => void): void => {
    const at = this.listening.findIndex((entry) => entry.type === type && entry.listener === listener);
    if (at >= 0) this.listening.splice(at, 1);
  };
  tell(type: string, event: unknown): void {
    for (const entry of [...this.listening]) if (entry.type === type) entry.listener(event);
  }
}

class StandIn extends Target {
  className = "";
  textContent = "";
  readonly style: Record<string, string> = {};
  children: StandIn[] = [];
  parent?: StandIn;
  constructor(readonly box = { left: 0, top: 0, width: 200, height: 60 }) {
    super();
  }
  readonly classList = {
    toggle: (name: string, on: boolean): void => {
      const others = this.className.split(" ").filter((entry) => entry && entry !== name);
      this.className = [...others, ...(on ? [name] : [])].join(" ");
    },
    remove: (name: string): void => this.classList.toggle(name, false),
    contains: (name: string): boolean => this.className.split(" ").includes(name),
  };
  setAttribute(): void {}
  append(...nodes: StandIn[]): void {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  contains(node: StandIn | undefined): boolean {
    return node === this || (node !== undefined && this.contains(node.parent));
  }
  querySelector(selector: string): StandIn | null {
    const found = (nodes: StandIn[]): StandIn | undefined =>
      nodes.find((node) => node.classList.contains(selector.slice(1))) ??
      nodes.map((node) => found(node.children)).find(Boolean);
    return found(this.children) ?? null;
  }
  getBoundingClientRect(): object {
    const { left, top, width, height } = this.box;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
  /** The text of this element and all in it. */
  get words(): string {
    return this.textContent + this.children.map((child) => child.words).join("");
  }
}

export interface MouseFields {
  button?: number;
  buttons?: number;
  detail?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

interface Happened {
  prevented: boolean;
  /** Nothing behind the listeners of the link code was told, xterm included. */
  stopped: boolean;
}

interface Core {
  _linkProviderService: { linkProviders: ILinkProvider[] };
  coreMouseService: { triggerMouseEvent(event: Record<string, unknown>): boolean };
}

export interface Pointer {
  /** Move to a cell of the screen, counted from 1. */
  move(col: number, row: number, fields?: MouseFields): void;
  /** Off the terminal. */
  leave(): void;
  press(fields?: MouseFields): Happened;
  release(fields?: MouseFields & { outside?: boolean }): Happened;
  click(fields?: MouseFields): void;
  wheel(): void;
  key(type: "keydown" | "keyup", key: string, fields?: MouseFields): void;
  blur(): void;
  /** xterm has drawn its rows: it asks again what is under the pointer. */
  redraw(): void;
  /** The lines of the tooltip on show. */
  tooltip(): string[] | undefined;
  /** Where the tooltip is. */
  place(): { left: string; top: string };
  /** The link under the pointer has a line under it. */
  underlined(): boolean;
  /** The pointer is a hand. */
  hand(): boolean;
  /** How many listeners the link code has on the page and the terminal. */
  listening(): number;
}

export function openPointer(t: TestContext, terminal: Terminal): Pointer {
  const core = (terminal as unknown as { _core: Core })._core;
  const providers = core._linkProviderService.linkProviders;
  assert.equal(providers.length, 3, "xterm's own provider for hyperlinks, and Tethra's for addresses and files");
  assert.equal(typeof core.coreMouseService.triggerMouseEvent, "function");

  const size = { width: terminal.cols * CELL.width, height: terminal.rows * CELL.height };
  const element = new StandIn({ left: 86, top: 42, width: size.width + 28, height: size.height + 16 });
  const screen = new StandIn({ ...ORIGIN, ...size });
  screen.className = "xterm-screen";
  element.append(screen);
  Object.defineProperty(terminal, "element", { configurable: true, value: element });

  const page = new Target();
  const globals = {
    addEventListener: page.addEventListener,
    removeEventListener: page.removeEventListener,
    innerWidth: WINDOW.width,
    innerHeight: WINDOW.height,
    document: { createElement: () => new StandIn(), hasFocus: () => true, activeElement: null },
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }

  // --- xterm's Linkifier, as far as it decides what is told when ---
  let at = { col: 1, row: 1 };
  let lastMove: object | undefined;
  let line: number | undefined;
  let offered: ILink[] = [];
  let current: ILink | undefined;
  let pressedOn: ILink | undefined;
  let underlined = false;
  let ownHand = false;
  /** Counts the questions: xterm forgets an answer that comes after the next one. */
  let asked = 0;

  const bufferRow = (): number => terminal.buffer.active.viewportY + at.row;
  const covers = ({ range }: ILink): boolean => {
    const place = (x: number, y: number): number => y * terminal.cols + x;
    const here = place(at.col, bufferRow());
    return place(range.start.x, range.start.y) <= here && here <= place(range.end.x, range.end.y);
  };
  const offer = (event: object): void => {
    const link = offered.find(covers);
    if (!link) return;
    current = link;
    const { pointerCursor = true, underline = true } = link.decorations ?? {};
    underlined = underline;
    if (pointerCursor) screen.classList.toggle("xterm-cursor-pointer", true);
    ownHand = pointerCursor;
    link.hover?.(event as MouseEvent, link.text);
    // Only now can the link change how it is drawn, as in xterm.
    link.decorations = {
      pointerCursor,
      get underline() {
        return underlined;
      },
      set underline(on: boolean) {
        if (current === link) underlined = on;
      },
    };
  };
  const clear = (event: object): void => {
    if (!current) return;
    // xterm takes away only the hand that it has given.
    if (ownHand) screen.classList.toggle("xterm-cursor-pointer", false);
    underlined = false;
    current.leave?.(event as MouseEvent, current.text);
    current = undefined;
  };
  const ask = (event: object): void => {
    line = bufferRow();
    offered = [];
    const own = ++asked;
    let late = false;
    for (const provider of providers) {
      provider.provideLinks(line, (links) => {
        // xterm would take it for an answer to the question of now.
        assert.equal(own, asked, "an answer about a line the pointer has left");
        offered.push(...(links ?? []));
        if (late && !current) offer(lastMove ?? event);
      });
    }
    late = true;
    offer(event);
  };

  // --- events, in the order a browser hands them on ---
  const happen = (
    type: string,
    fields: object,
    targets: Target[],
    then?: (event: object) => void,
  ): Happened => {
    const done: Happened = { prevented: false, stopped: false };
    const event = {
      type,
      clientX: ORIGIN.left + (at.col - 0.5) * CELL.width,
      clientY: ORIGIN.top + (at.row - 0.5) * CELL.height,
      button: 0,
      buttons: 0,
      detail: 1,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: screen,
      ...fields,
      eventPhase: 1,
      preventDefault: () => {
        done.prevented = true;
      },
      stopPropagation: () => {
        done.stopped = true;
      },
    };
    Object.assign(globalThis, { event });
    for (const target of targets) if (!done.stopped) target.tell(type, event);
    if (!done.stopped) then?.(event);
    Reflect.deleteProperty(globalThis, "event");
    event.eventPhase = 0;
    return done;
  };
  const report = (action: number, { button = 0 }: MouseFields): void => {
    core.coreMouseService.triggerMouseEvent({
      col: at.col - 1,
      row: at.row - 1,
      x: 0,
      y: 0,
      button,
      action,
      ctrl: false,
      alt: false,
      shift: false,
    });
  };

  const pointer: Pointer = {
    move: (col, row, fields = {}) => {
      at = { col, row };
      happen("mousemove", fields, [page, element], (event) => {
        lastMove = event;
        if (line !== bufferRow()) {
          clear(event);
          ask(event);
        } else if (!current || !covers(current)) {
          clear(event);
          offer(event);
        }
      });
    },
    leave: () => clear({}),
    press: (fields = {}) =>
      happen("mousedown", { buttons: 1, ...fields }, [page, element], () => {
        pressedOn = current;
        report(1, fields);
      }),
    release: ({ outside = false, ...fields } = {}) =>
      happen("mouseup", { ...fields, ...(outside && { target: new StandIn() }) }, [page, element], (event) => {
        if (outside) return;
        if (current && pressedOn === current) current.activate(event as MouseEvent, current.text);
        report(0, fields);
      }),
    click: (fields) => {
      pointer.press(fields);
      pointer.release(fields);
    },
    wheel: () => void happen("wheel", {}, [page, element]),
    key: (type, key, fields = {}) => void happen(type, { key, ...fields }, [page]),
    blur: () => void happen("blur", {}, [page]),
    redraw: () => {
      assert.ok(lastMove);
      if (!current) return;
      clear(lastMove);
      ask(lastMove);
    },
    tooltip: () => element.querySelector(".xterm-hover")?.children.map((child) => child.words),
    place: () => {
      const { left, top } = element.querySelector(".xterm-hover")?.style ?? {};
      return { left, top };
    },
    underlined: () => underlined,
    hand: () => screen.classList.contains("xterm-cursor-pointer"),
    listening: () => page.listening.length + element.listening.length,
  };
  return pointer;
}
