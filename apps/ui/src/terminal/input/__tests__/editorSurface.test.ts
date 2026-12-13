// The prompt box's text field: what reaches the shell's line from an input
// method, a dead key, the emoji picker, dictation, the accent menu and a drop.
// The events are the ones WebKit sends on a Mac, in their order and with what
// the field holds at each of them; one sequence is Chromium's.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EditorSurface, type SurfaceArea } from "../editorSurface";
import { edited, type LineEdit } from "../lineText";

type Listener = (event: unknown) => void;

/** A text field that does nothing by itself: the test says what the browser did to it. */
class Field {
  #value = "";
  selectionStart = 0;
  selectionEnd = 0;
  /** How often the surface wrote the text or the selection. */
  writes = 0;
  readonly #listeners = new Map<string, Listener[]>();
  readonly #page = new Map<string, () => void>();
  readonly ownerDocument = {
    activeElement: null as unknown,
    addEventListener: (type: string, listener: () => void) => void this.#page.set(type, listener),
    removeEventListener: (type: string) => void this.#page.delete(type),
  };
  constructor() {
    this.ownerDocument.activeElement = this;
  }
  get value(): string {
    return this.#value;
  }
  set value(text: string) {
    this.writes += 1;
    this.browser(text);
  }
  setSelectionRange(start: number, end: number): void {
    this.writes += 1;
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((one) => one !== listener));
  }
  /** The mouse button comes up. */
  release(): void {
    this.#page.get("mouseup")?.();
  }
  /** The browser changes the field. */
  browser(text: string, start = text.length, end = start): void {
    this.#value = text;
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  /** Sends an event. Returns whether its default may happen. */
  send(type: string, fields: Record<string, unknown> = {}): boolean {
    let goes = true;
    const event = { type, data: null, dataTransfer: null, preventDefault: () => (goes = false), ...fields };
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
    return goes;
  }
}

/** The surface on a field, and a line that takes whatever it is told. */
function box(line = "echo ") {
  const field = new Field();
  const calls: unknown[][] = [];
  const state = { line, accepts: (_leaving: boolean) => true };
  const take = (call: unknown[], next: string) => {
    calls.push(call);
    state.line = next;
    surface.render(next, next.length);
  };
  const surface: EditorSurface = new EditorSurface(field as unknown as SurfaceArea, {
    insert: (text, dropped) =>
      take(dropped ? ["insert", text, "dropped"] : ["insert", text], state.line + text),
    replace: (edit: LineEdit, chosen) => take(["replace", edit, chosen], edited(state.line, edit)),
    erase: () => take(["erase"], state.line.slice(0, -1)),
    paste: (text) => calls.push(["paste", text]),
    undo: () => calls.push(["undo"]),
    redo: () => calls.push(["redo"]),
    place: (offset) => {
      calls.push(["place", offset]);
      surface.render(state.line, offset);
    },
    accepts: (leaving) => state.accepts(leaving),
  });
  surface.render(line, line.length);
  return { field, surface, calls, state };
}

type Box = ReturnType<typeof box>;

/** An input method shows `text` as what it is composing. */
function compose({ field, surface }: Box, text: string, at = field.selectionStart): void {
  if (!surface.composing) field.send("compositionstart", { data: "" });
  field.send("compositionupdate", { data: text });
  field.send("beforeinput", { inputType: "insertCompositionText", data: text });
  const { value, selectionEnd } = field;
  field.browser(value.slice(0, at) + text + value.slice(selectionEnd), at + text.length);
  field.send("input", { inputType: "insertCompositionText", data: text });
}

/** It accepts `text` in the place of what it was composing, which began at `at`. */
function accept({ field }: Box, text: string, at: number): void {
  const behind = field.value.slice(field.selectionEnd);
  field.send("beforeinput", { inputType: "deleteCompositionText" });
  field.browser(field.value.slice(0, at) + behind, at);
  field.send("input", { inputType: "deleteCompositionText" });
  assert.equal(field.send("beforeinput", { inputType: "insertFromComposition", data: text }), true);
  field.browser(field.value.slice(0, at) + text + behind, at + text.length);
  field.send("input", { inputType: "insertFromComposition", data: text });
  field.send("compositionend", { data: text });
}

test("composed text reaches the line once, when it is accepted", () => {
  const it = box();
  for (const text of ["ｎ", "に", "にｈ", "にほ", "日本"]) {
    it.field.selectionStart = 5;
    compose(it, text, 5);
    assert.deepEqual(it.calls, []);
    assert.equal(it.surface.composing, true);
  }
  accept(it, "日本", 5);
  assert.deepEqual(it.calls, [["insert", "日本"]]);
  assert.equal(it.surface.composing, false);
  assert.equal(it.field.value, "echo 日本");
  // The Enter that accepted it comes after its end.
  assert.equal(it.surface.endedBy({ keyCode: 229 }), true);
  assert.equal(it.surface.endedBy({ keyCode: 229 }), false);
});

test("the field is not written to while something is composed", () => {
  const it = box();
  compose(it, "に");
  const { writes } = it.field;
  it.surface.render("echo and more output", 4);
  it.surface.render("echo ", 5);
  assert.equal(it.field.writes, writes);
  assert.equal(it.field.value, "echo に");
  it.surface.render("echo x", 6);
  accept(it, "に", 5);
  assert.equal(it.state.line, "echo に");
});

test("a key accepts one text and begins the next", () => {
  const it = box();
  compose(it, "か");
  accept(it, "か", 5);
  compose(it, "ｓ");
  assert.equal(it.field.value, "echo かｓ");
  accept(it, "さ", 6);
  assert.deepEqual(it.calls, [["insert", "か"], ["insert", "さ"]]);
});

test("a key that the input method left alone after accepting is the shell's", () => {
  const it = box();
  compose(it, "한");
  accept(it, "한", 5);
  assert.equal(it.surface.endedBy({ keyCode: 32 }), false);
});

test("what is composed takes no part of a line that has changed meanwhile", () => {
  const it = box("echo one");
  it.field.setSelectionRange(5, 8);
  compose(it, "か", 5);
  // The shell has brought up another line.
  it.surface.render("make all", 8);
  it.state.line = "make all";
  accept(it, "か", 5);
  assert.deepEqual(it.calls, [["insert", "か"]]);
  // The field loses the keyboard: the text stands in the line as it was.
  const left = box("echo ");
  compose(left, "か", 5);
  left.surface.render("make ", 5);
  left.state.line = "make ";
  left.field.send("compositionend", { data: "" });
  assert.deepEqual(left.calls, [["insert", "か"]]);
});

test("a composition that is dropped leaves nothing", () => {
  const it = box();
  compose(it, "ｋ");
  it.field.send("beforeinput", { inputType: "deleteCompositionText" });
  it.field.browser("echo ");
  it.field.send("input", { inputType: "deleteCompositionText" });
  it.field.send("compositionend", { data: "" });
  assert.deepEqual(it.calls, []);
  assert.equal(it.field.value, "echo ");
  assert.equal(it.surface.endedBy({ keyCode: 229 }), true);
});

test("a field that loses the keyboard keeps what was composed, unless it may not", () => {
  const it = box();
  compose(it, "か");
  it.field.send("compositionend", { data: "" });
  assert.deepEqual(it.calls, [["insert", "か"]]);

  const locked = box();
  const asked: boolean[] = [];
  locked.state.accepts = (leaving) => {
    asked.push(leaving);
    return !leaving;
  };
  compose(locked, "か");
  locked.field.send("compositionend", { data: "" });
  assert.deepEqual([locked.calls, asked], [[], [true]]);
  assert.equal(locked.field.value, "echo ");
});

test("a composition in Chromium's order", () => {
  const it = box();
  compose(it, "に");
  it.field.selectionStart = 5;
  compose(it, "日本", 5);
  it.field.send("compositionend", { data: "日本" });
  assert.deepEqual(it.calls, [["insert", "日本"]]);
  assert.equal(it.field.value, "echo 日本");
});

test("composed text takes the place of the selection", () => {
  const it = box("echo one");
  it.field.setSelectionRange(5, 8);
  compose(it, "か", 5);
  accept(it, "か", 5);
  assert.deepEqual(it.calls, [["replace", { start: 5, end: 8, text: "か" }, true]]);
  assert.equal(it.field.value, "echo か");
});

test("an accent that is given up does not come back", () => {
  const it = box();
  compose(it, "´");
  it.surface.discard();
  assert.equal(it.field.value, "echo ");
  it.field.send("compositionend", { data: "´" });
  assert.deepEqual(it.calls, []);
  assert.equal(it.surface.endedBy({ keyCode: 229 }), false);
});

test("emoji, dictation and the accent menu", () => {
  const it = box();
  for (const text of ["🎉", "👩\u200d💻"]) {
    assert.equal(it.field.send("beforeinput", { inputType: "insertText", data: text }), false);
  }
  assert.deepEqual(it.calls.splice(0), [["insert", "🎉"], ["insert", "👩\u200d💻"]]);

  const accent = box("echo cafe");
  // WebKit has put the selection on what the choice replaces.
  accent.field.setSelectionRange(8, 9);
  assert.equal(accent.field.send("beforeinput", { inputType: "insertReplacementText", data: "é" }), false);
  assert.deepEqual(accent.calls, [["replace", { start: 8, end: 9, text: "é" }, false]]);
  assert.deepEqual([accent.field.value, accent.field.selectionStart], ["echo café", 9]);
});

test("a correction that was not made leaves nothing selected", () => {
  const field = new Field();
  const host = { insert() {}, replace() {}, erase() {}, paste() {}, undo() {}, redo() {},
    place() {}, accepts: () => true };
  const surface = new EditorSurface(field as unknown as SurfaceArea, host);
  surface.render("echo cafe", 9);
  field.setSelectionRange(5, 9);
  field.send("beforeinput", { inputType: "insertReplacementText", data: "café" });
  assert.equal(surface.selection, null);
  assert.equal(field.selectionStart, 9);
});

test("a drop goes in at the shell's caret, and the box's own text cannot be dragged", () => {
  const it = box();
  it.field.setSelectionRange(0, 4);
  assert.equal(it.field.send("beforeinput", { inputType: "insertFromDrop", data: "a\nb" }), false);
  it.field.send("beforeinput", {
    inputType: "insertFromDrop",
    dataTransfer: { getData: (type: string) => (type === "text/plain" ? "c" : "") },
  });
  // Text the system kept from an earlier deletion was typed by nobody either.
  it.field.send("beforeinput", { inputType: "insertFromYank", data: "d" });
  assert.deepEqual(it.calls, ["a\nb", "c", "d"].map((text) => ["insert", text, "dropped"]));
  assert.equal(it.field.send("dragstart"), false);
});

test("nothing is edited in the field itself", () => {
  const it = box("echo one");
  const tried: [string, unknown[][]][] = [
    ["insertLineBreak", []],
    ["insertParagraph", []],
    ["insertFromComposition", []],
    ["deleteByDrag", []],
    ["deleteWordBackward", []],
    ["historyUndo", [["undo"]]],
    ["historyRedo", [["redo"]]],
    ["deleteContentBackward", [["erase"]]],
  ];
  for (const [inputType, calls] of tried) {
    assert.equal(it.field.send("beforeinput", { inputType, data: "x" }), false, inputType);
    assert.deepEqual(it.calls.splice(0), calls, inputType);
  }
  it.field.send("beforeinput", { inputType: "insertFromPaste", data: "two" });
  it.field.setSelectionRange(5, 7);
  it.field.send("beforeinput", { inputType: "deleteByDrag" });
  assert.equal(it.calls.length, 1);
  it.field.send("beforeinput", { inputType: "deleteByCut" });
  assert.deepEqual(it.calls, [["paste", "two"], ["replace", { start: 5, end: 7, text: "" }, true]]);
});

test("a change that could not be prevented is taken over as the change it is", () => {
  const it = box("print it");
  it.field.browser("printf it", 6);
  it.field.send("input", { inputType: "insertReplacementText" });
  assert.deepEqual(it.calls, [["insert", "f"]]);
  const other = box("helo world");
  other.field.browser("hello there");
  other.field.send("input");
  assert.equal(other.state.line, "hello there");
  assert.equal(other.calls.length, 1);
});

test("nothing is taken while it may not go to the shell", () => {
  const it = box();
  it.state.accepts = () => false;
  for (const inputType of ["insertText", "insertFromDrop", "insertFromPaste", "historyUndo", "historyRedo", "deleteContentBackward"]) {
    assert.equal(it.field.send("beforeinput", { inputType, data: "x" }), false);
  }
  it.field.browser("echo x");
  it.field.send("input");
  compose(it, "か");
  accept(it, "か", 5);
  assert.deepEqual(it.calls, []);
  assert.equal(it.field.value, "echo ");
});

test("the caret stands where the shell's does, and a selection is left alone", () => {
  const it = box("echo one");
  it.surface.render("echo one", 5);
  assert.deepEqual([it.field.selectionStart, it.field.selectionEnd], [5, 5]);
  it.field.setSelectionRange(0, 4);
  it.surface.render("echo one", 5);
  assert.deepEqual(it.surface.selection, { start: 0, end: 4 });
  it.surface.deselect();
  assert.equal(it.surface.selection, null);
  assert.equal(it.field.selectionStart, 5);
  // The mouse is about to select something.
  it.field.send("mousedown");
  it.field.setSelectionRange(2, 2);
  it.surface.render("echo one", 5);
  assert.equal(it.field.selectionStart, 2);
});

test("a click asks for the shell's cursor, and a selection does not", () => {
  const it = box("echo one");
  const click = (start: number, end = start) => {
    it.field.send("mousedown");
    it.field.setSelectionRange(start, end);
    it.field.release();
    it.field.send("click");
  };
  click(3);
  assert.deepEqual(it.calls, [["place", 3]]);
  assert.equal(it.field.selectionStart, 3);
  // Where it stands already, and over a word.
  click(3);
  click(0, 4);
  assert.equal(it.calls.length, 1);
  assert.deepEqual(it.surface.selection, { start: 0, end: 4 });
  // The click that gives up the selection is one like any other.
  click(6);
  assert.deepEqual(it.calls[1], ["place", 6]);
  // While something is composed the field is the input method's.
  compose(it, "に");
  click(1);
  assert.equal(it.calls.length, 2);
});

test("a cursor that cannot go there goes back to where the shell has it", () => {
  const field = new Field();
  const none = () => undefined;
  const surface = new EditorSurface(field as unknown as SurfaceArea, {
    insert: none,
    replace: none,
    erase: none,
    paste: none,
    undo: none,
    redo: none,
    place: none,
    accepts: () => true,
  });
  surface.render("echo one", 8);
  field.setSelectionRange(2, 2);
  field.send("click");
  assert.equal(field.selectionStart, 8);
});

test("the layer has the line, or what is being composed and no cursor", () => {
  const field = new Field();
  const none = () => undefined;
  const drawn: unknown[] = [];
  const surface = new EditorSurface(
    field as unknown as SurfaceArea,
    { insert: none, replace: none, erase: none, paste: none, undo: none, redo: none, place: none, accepts: () => true },
    none,
    { draw: ({ text, caret, suggestion }) => drawn.push([text, caret, suggestion]), selecting: none },
  );
  surface.render("git", 3, " status");
  assert.deepEqual(drawn.pop(), ["git", 3, " status"]);
  field.send("compositionstart", { data: "" });
  field.browser("gitに");
  field.send("input", { inputType: "insertCompositionText", data: "に" });
  assert.deepEqual(drawn.pop(), ["gitに", null, ""]);
  surface.render("git", 3, " status");
  assert.deepEqual(drawn.pop(), ["git", null, ""]);
  field.send("compositionend", { data: "に" });
  assert.deepEqual(drawn.pop(), ["git", 3, " status"]);
});

test("a field without the keyboard gets the text and no caret", () => {
  const it = box();
  it.field.ownerDocument.activeElement = null;
  it.field.writes = 0;
  it.surface.render("echo one", 5);
  it.surface.render("echo one", 3);
  assert.deepEqual([it.field.value, it.field.writes], ["echo one", 1]);
  it.surface.dispose();
  it.field.send("beforeinput", { inputType: "insertText", data: "x" });
  assert.deepEqual(it.calls, []);
});
