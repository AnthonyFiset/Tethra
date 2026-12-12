// Evaluated before anything else in every test bundle (scripts/ui-test.mjs
// injects it). It gives application modules the few browser globals they touch
// while being imported, each with an honest equivalent under Node.
//
// It is deliberately NOT a DOM. There is no `document`, no element, no layout,
// no focus, no event dispatch, no clipboard, no matchMedia and no observers.
// Code that needs those is checked in a real browser engine (the replay tier);
// logic worth a unit test lives in a module that does not need them.
//
// apps/ui/tests/unit/harness.test.ts pins everything this file promises.

/** In-memory Web Storage: the methods only, no property access by key. */
class MemoryStorage {
  readonly #items = new Map<string, string>();

  get length(): number {
    return this.#items.size;
  }

  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#items.get(String(key)) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#items.set(String(key), String(value));
  }

  removeItem(key: string): void {
    this.#items.delete(String(key));
  }

  clear(): void {
    this.#items.clear();
  }
}

function define(name: string, value: unknown): void {
  // defineProperty, not assignment: Node already has accessors for some of
  // these names (navigator, and localStorage on newer versions).
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

// `window` and `self` are the global object, so `window.setTimeout`,
// `window.localStorage` and `typeof window !== "undefined"` behave.
define("window", globalThis);
define("self", globalThis);

// Empty at the start of every test file (each file runs in its own process).
define("localStorage", new MemoryStorage());
define("sessionStorage", new MemoryStorage());

// The identity of the shipped app (WKWebView on macOS), on every machine: a
// platform check must not give one answer on a Mac and another on the Linux CI
// runner. A test of another platform redefines the property and puts it back:
//
//   Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
//
// Only code that reads it when called sees that, not code that read it while
// being imported.
define("navigator", {
  platform: "MacIntel",
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
  language: "en-US",
  languages: ["en-US"],
  hardwareConcurrency: 8,
});

// Frames are zero-delay timers: a callback runs after the current task, in
// request order, and one requested from inside a callback waits for the next
// round. `setTimeout` is looked up at call time, so node:test mock timers
// drive frames too.
const frames = new Map<number, ReturnType<typeof setTimeout>>();
let nextFrame = 0;
define("requestAnimationFrame", (callback: (time: number) => void): number => {
  const id = ++nextFrame;
  frames.set(
    id,
    setTimeout(() => {
      frames.delete(id);
      callback(performance.now());
    }, 0),
  );
  return id;
});
define("cancelAnimationFrame", (id: number): void => {
  clearTimeout(frames.get(id));
  frames.delete(id);
});

export {};

// The runner ends a test process the moment its last test has finished, and
// whatever is still queued for the parent process is lost with it. With
// blocking writes nothing is ever queued.
(
  process.stdout as unknown as { _handle?: { setBlocking?: (blocking: boolean) => unknown } }
)._handle?.setBlocking?.(true);
