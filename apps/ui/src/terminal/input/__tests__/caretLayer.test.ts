// How the line falls apart around the cursor and into its parts, and what of it
// is drawn again when it changes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CaretLayer, layerParts, layerPieces, type LayerText } from "../caretLayer";
import { tokenize } from "../highlight";

const parts = (text: string, caret: number | null, suggestion = "") => {
  const { before, at, atSuggested, after, suggestion: rest } = layerParts({ text, caret, suggestion });
  // Nothing is lost, and nothing but a blank at the end is added.
  assert.equal((before + at + after + rest).trimEnd(), (text + suggestion).trimEnd());
  return [before, at, atSuggested ? "suggested" : "own", after, rest];
};

test("the cursor stands on a whole character", () => {
  assert.deepEqual(parts("echo", 1), ["e", "c", "own", "ho", ""]);
  assert.deepEqual(parts("a👍🏽b", 1), ["a", "👍🏽", "own", "b", ""]);
  assert.deepEqual(parts("e\u0301x", 0), ["", "e\u0301", "own", "x", ""]);
  assert.deepEqual(parts("漢字", 1), ["漢", "字", "own", "", ""]);
});

test("at the end it stands on a blank, or on the first character that is suggested", () => {
  assert.deepEqual(parts("ls", 2), ["ls", " ", "own", "", ""]);
  assert.deepEqual(parts("", 0), ["", " ", "own", "", ""]);
  assert.deepEqual(parts("git", 3, " status"), ["git", " ", "suggested", "", "status"]);
  assert.deepEqual(parts("git", 1, " status"), ["g", "i", "own", "t", " status"]);
});

test("there is none while an input method has its own", () => {
  assert.deepEqual(parts("echo に", null), ["echo に", "", "own", "", ""]);
  // The last row has its height, though nothing stands in it.
  assert.deepEqual(parts("a\n", null), ["a\n", "", "own", "", " "]);
});

const drawn = (text: string, caret: number | null, suggestion = "") =>
  layerPieces({ text, caret, suggestion }, tokenize(text)).map(
    ({ kind, caret: on, text: part }) => `${kind}${on ? "|" : ":"}${part}`,
  );

test("the cursor stands in a part of the line and takes its kind", () => {
  assert.deepEqual(drawn("git -v", 4), ["command:git", "text: ", "option|-", "option:v"]);
  assert.deepEqual(drawn("git", 1), ["command:g", "command|i", "command:t"]);
  assert.deepEqual(drawn("git", 0), ["command|g", "command:it"]);
  assert.deepEqual(drawn("git", 3), ["command:git", "text| "]);
  assert.deepEqual(drawn("git", 3, " log"), ["command:git", "suggestion| ", "suggestion:log"]);
  assert.deepEqual(drawn("git", null), ["command:git"]);
  assert.deepEqual(drawn("", 0), ["text| "]);
  // One character can begin in one part and end in the next: it is drawn once.
  assert.deepEqual(drawn("$a\u0301b", 1), ["variable:$", "variable|a\u0301", "command:b"]);
});

/** As much of an element as the layer uses. */
class Element {
  children: Element[] = [];
  dataset: Record<string, string> = {};
  className = "";
  textContent = "";
  parent: Element | null = null;
  clientHeight = 0;
  scrollHeight = 0;
  made = 0;
  ownerDocument = {
    createElement: () => {
      this.made += 1;
      return new Element();
    },
  };
  insertBefore(child: Element, before: Element | null): void {
    const at = before ? this.children.indexOf(before) : this.children.length;
    assert.ok(at >= 0);
    this.children.splice(at, 0, child);
    child.parent = this;
  }
  replaceChildren(): void {
    this.children = [];
  }
  remove(): void {
    const { parent } = this;
    parent?.children.splice(parent.children.indexOf(this), 1);
  }
  look(): string[] {
    return this.children.map(
      ({ dataset, className, textContent }) =>
        `${dataset.kind}${className === "tin-caret" ? "|" : ":"}${textContent}`,
    );
  }
}

test("what is drawn is the line as it is now, whatever stood there before", () => {
  const element = new Element();
  new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement).draw({ text: "from another time", caret: 3, suggestion: "" });
  const layer = new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement);
  const show = ({ text, caret, suggestion }: LayerText) => {
    layer.draw({ text, caret, suggestion, command: true });
    assert.deepEqual(element.look(), drawn(text, caret, suggestion));
  };
  let seed = 3;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  let text = "";
  for (let i = 0; i < 4000; i += 1) {
    const at = next(text.length + 1);
    const piece = ["git ", "-v ", "'", "$x", "|", "/", "a", ""][next(8)];
    text = text.slice(0, at) + piece + text.slice(Math.min(text.length, at + next(4)));
    if (text.length > 60) text = "";
    const caret = [null, at, text.length, next(text.length + 1)][next(4)];
    show({ text, caret: caret && Math.min(caret, text.length), suggestion: next(3) ? "" : "more -x" });
  }
});

test("a character typed into a long line is the work of a few elements", () => {
  const element = new Element();
  const layer = new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement);
  const line = "cp -v ~/a '$x' | ".repeat(200);
  const type = (front: string, back: string): number => {
    layer.draw({ text: front + back, caret: front.length, suggestion: "", command: true });
    element.made = 0;
    layer.draw({ text: `${front}e${back}`, caret: front.length + 1, suggestion: "", command: true });
    return element.made;
  };
  assert.ok(type(line, "") <= 3);
  assert.ok(type(line.slice(0, 1701), line.slice(1701)) <= 4);
  layer.draw({ text: line, caret: 0, suggestion: "", command: true });
  assert.equal(element.look().length, layerPieces({ text: line, caret: 0, suggestion: "" }, tokenize(line)).length);
});

test("what is not a command line has no parts", () => {
  const element = new Element();
  const layer = new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement);
  layer.draw({ text: "ls -v", caret: 5, suggestion: "", command: true });
  layer.draw({ text: "ls -v", caret: 5, suggestion: "", command: false });
  assert.deepEqual(element.look(), ["text:ls -v", "text| "]);
});

test("a cursor that has moved is a new one, which begins lit", () => {
  const element = new Element();
  const layer = new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement);
  const cursor = () => element.children.find(({ className }) => className === "tin-caret");
  const draw = (text: string, caret: number) =>
    layer.draw({ text, caret, suggestion: "", command: true });
  draw("ls", 2);
  const first = cursor();
  draw("lsof", 4);
  const second = cursor();
  assert.ok(first && second && second !== first, "at the end it always stands on a blank");
  draw("lsof", 4);
  assert.equal(cursor(), second, "it has not moved");
});

test("what a search has found is a part of its own, also under the cursor", () => {
  const element = new Element();
  const layer = new CaretLayer(element as unknown as HTMLElement, element as unknown as HTMLElement);
  const pieces = (found: [number, number] | null) => {
    layer.draw({ text: "echo one", caret: 0, suggestion: "", command: false, found });
    return element.look();
  };
  assert.deepEqual(pieces([0, 2]), ["found|e", "found:c", "text:ho one"]);
  assert.deepEqual(pieces([5, 8]), ["text|e", "text:cho ", "found:one"]);
  assert.deepEqual(pieces(null), ["text|e", "text:cho one"]);
});

test("in front of a line end the cursor stands on nothing", () => {
  assert.deepEqual(parts("a\nb", 1), ["a", "", "own", "\nb", ""]);
  assert.deepEqual(drawn("a\n\nb", 2), ["command:a", "text:\n", "text|", "text:\n", "command:b"]);
  assert.deepEqual(drawn("a\n", 2), ["command:a", "text:\n", "text| "]);
});
