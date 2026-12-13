/**
 * File paths in the output of a local terminal, as links: which of them are
 * there, and what opens one.
 *
 * What reads like a path is a guess (pure/pathText.ts), and the app's own side
 * says which guesses are files. It is asked once for the line under the
 * pointer, in one question. The files are opened as text or shown in the
 * Finder, never run (open_file.rs). On a host the output names files of
 * another computer, so there are no such links.
 */

import type { Terminal } from "@xterm/xterm";

import { fileEditors, findFiles, openFile, type FoundFile } from "../lib/ipc";
import { getPref, type FileEditorPref } from "../lib/prefs";
import { printedBy } from "./blocks";
import { pushNotice } from "./notices";
import type { CellRange, LogicalLine } from "./pure/linkText";
import { readLogicalLine } from "./pure/linkText";
import { cellsOf, guessPaths, textOnRow, withoutOverlaps, type PathGuess } from "./pure/pathText";
import { actionCwd, isSessionLocal, placeToShow } from "./sessionPlace";

/** A file or a folder that a path in the output names. */
export interface FileTarget {
  kind: "file";
  /** Its real path. This is what is shown, copied and opened. */
  path: string;
  folder: boolean;
  /** The text editor of macOS would show it as a document and not as text. */
  formatted: boolean;
  /** The same as it is shown: `~` stands for the home. */
  shown: string;
  line?: number;
  column?: number;
}

/** A path in the output with the cells it stands in. */
export interface FileLink {
  target: FileTarget;
  range: CellRange;
}

export const EDITOR_NAMES: Record<FileEditorPref, string> = {
  textEditor: "Text editor of macOS",
  vscode: "Visual Studio Code",
  cursor: "Cursor",
  zed: "Zed",
  finder: "Finder",
};

/** Editors that go to a line. */
const TAKES_A_LINE: ReadonlySet<FileEditorPref> = new Set(["vscode", "cursor", "zed"]);

let installed: readonly FileEditorPref[] = [];
let asked: Promise<void> | undefined;
const watchers = new Set<() => void>();

const isEditor = (name: string): name is FileEditorPref => Object.hasOwn(EDITOR_NAMES, name);

/** What files can be opened with on this computer, as far as is known, in the order to offer it. */
export function knownEditors(): readonly FileEditorPref[] {
  return installed;
}

/** Called when `knownEditors` has changed. */
export function subscribeEditors(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}

/** Ask what is installed. Until the answer is there, and where it is nothing, no path is a link. */
export async function refreshEditors(): Promise<void> {
  const editors = await fileEditors().then(
    (names) => names.filter(isEditor),
    () => installed,
  );
  if (editors.join() === installed.join()) return;
  installed = editors;
  for (const watcher of [...watchers]) watcher();
}

/** The same, once for all terminals. */
export function learnEditors(): Promise<void> {
  return (asked ??= refreshEditors());
}

/** The one that is chosen, or the first where that is not installed. */
export function editorInUse(): FileEditorPref {
  const chosen = getPref("fileEditor");
  return installed.length === 0 || installed.includes(chosen) ? chosen : installed[0];
}

/**
 * Whether a click shows a file in the Finder and does not open it. What turns
 * out not to be text is shown there too, but nothing reads a file before that.
 */
export function showsInFinder({ folder, formatted }: FileTarget): boolean {
  const editor = editorInUse();
  return folder || editor === "finder" || (formatted && editor === "textEditor");
}

/** What a click on a file does, to stand behind the name of the gesture. */
export function fileHint(file: FileTarget): string {
  if (showsInFinder(file)) return "to show in the Finder";
  const { line } = file;
  const editor = editorInUse();
  const place = line !== undefined && TAKES_A_LINE.has(editor) ? ` at line ${line}` : "";
  return `to open in ${editor === "textEditor" ? "the text editor" : EDITOR_NAMES[editor]}${place}`;
}

/**
 * Commands whose output comes from another computer, or from a container with
 * files of its own. A path there can name a file here by chance.
 */
const ELSEWHERE =
  /^\s*(?:(?:sudo|command|exec|time)\s+)*(?:\S*\/)?(?:(?:ssh|slogin|mosh|telnet|autossh|et)(?:\s|$)|(?:docker|podman|nerdctl|kubectl)\s+(?:compose\s+)?(?:exec|run|attach|logs|start)\b)/;

/** Whether the paths on a row can be files of this computer, and where to look them up. */
function placeOf(sessionId: string, row: number): { folder: string | undefined; output: boolean } | undefined {
  if (!isSessionLocal(sessionId)) return undefined;
  const by = printedBy(sessionId, row);
  if (by && ELSEWHERE.test(by.command)) return undefined;
  return by ?? { folder: actionCwd(sessionId), output: true };
}

/** An answer is good for this long: files come and go. */
const ANSWER_MS = 2000;
/** How many answers are kept. */
const ANSWERS = 64;

type Found = ReadonlyArray<FoundFile | null>;

interface Answer {
  at: number;
  coming: Promise<Found>;
  found?: Found;
}

const answers = new Map<string, Answer>();

/** Ask which of these are there, unless that was just asked. `old`: an answer of any age will do. */
function ask(paths: string[], folder: string | undefined, old = false): Answer {
  const key = JSON.stringify([folder, paths]);
  const known = answers.get(key);
  const age = known ? Date.now() - known.at : Infinity;
  if (known && (old || (age >= 0 && age < ANSWER_MS))) return known;
  const answer: Answer = {
    at: Date.now(),
    coming: findFiles(paths, folder).then(
      (found) => (answer.found = found),
      () => [],
    ),
  };
  answers.delete(key);
  answers.set(key, answer);
  if (answers.size > ANSWERS) answers.delete(answers.keys().next().value as string);
  return answer;
}

interface Asked {
  logical: LogicalLine;
  guesses: PathGuess[];
}

function linksOf(sessionId: string, { logical, guesses }: Asked, found: Found): FileLink[] {
  const right = guesses.flatMap((guess, index) => {
    const file = found[index];
    return file ? [{ ...guess, file }] : [];
  });
  return withoutOverlaps(right).map(({ start, end, file, line, column }) => ({
    range: cellsOf(logical, start, end),
    target: {
      kind: "file",
      path: file.path,
      folder: file.folder,
      formatted: file.formatted,
      shown: placeToShow(sessionId, file.path) ?? file.path,
      ...(line !== undefined && { line }),
      ...(column !== undefined && { column }),
    },
  }));
}

/** What to ask about a buffer row, from 0; undefined when there is nothing. */
function questionOf(sessionId: string, terminal: Terminal, row: number): (Asked & { folder?: string }) | undefined {
  const place = installed.length > 0 ? placeOf(sessionId, row) : undefined;
  const logical = place && readLogicalLine(terminal, row);
  const here = logical && textOnRow(logical, row);
  if (!here) return undefined;
  const guesses = guessPaths(logical.text, here.first, here.last);
  return guesses.length > 0 ? { logical, guesses, folder: place?.folder } : undefined;
}

/**
 * The files named on a row of the buffer, from 0. At once when there is
 * nothing to ask. A row that is drawn again under a pointer `atRest` gives its
 * links at once too: a wait would take the tooltip away and bring it back.
 */
export function fileLinksOn(
  sessionId: string,
  terminal: Terminal,
  row: number,
  atRest = false,
): Promise<FileLink[]> | FileLink[] | undefined {
  const question = questionOf(sessionId, terminal, row);
  if (!question) return undefined;
  const paths = question.guesses.map(({ path }) => path);
  const { found, coming } = ask(paths, question.folder, atRest);
  if (found) return linksOf(sessionId, question, found);
  return coming.then((late) => linksOf(sessionId, question, late));
}

/** Whether a path says so itself: it has a folder or an ending. Any word can be the name of a folder. */
const READS_LIKE_A_PATH = /\/|[^./]\.\w/;

/** One question holds at most so many paths (open_file.rs). */
const QUESTION_MAX = 512;

/**
 * The files named in the output on these rows of the buffer, each with its
 * row: for whoever looks for one without a pointer. One question for all.
 */
export async function filesOnRows(
  sessionId: string,
  terminal: Terminal,
  rows: readonly number[],
): Promise<Array<FileLink & { row: number }>> {
  const all: Array<Asked & { row: number; folder?: string }> = [];
  let count = 0;
  for (const row of rows) {
    if (!placeOf(sessionId, row)?.output) continue;
    const question = questionOf(sessionId, terminal, row);
    const guesses = question?.guesses.filter(({ path }) => READS_LIKE_A_PATH.test(path)) ?? [];
    if (!question || guesses.length === 0 || count + guesses.length > QUESTION_MAX) continue;
    count += guesses.length;
    all.push({ ...question, guesses, row });
  }
  const folders = [...new Set(all.map(({ folder }) => folder))];
  const links = await Promise.all(
    folders.map(async (folder) => {
      const lines = all.filter((line) => line.folder === folder);
      const paths = lines.flatMap(({ guesses }) => guesses.map(({ path }) => path));
      const found = await ask(paths, folder).coming;
      let at = 0;
      return lines.flatMap((line) => {
        const its = found.slice(at, (at += line.guesses.length));
        return linksOf(sessionId, line, its).map((link) => ({ ...link, row: line.row }));
      });
    }),
  );
  return links.flat();
}

/** Open a file in the editor that is chosen, or show it in the Finder. */
export async function openFileTarget(
  sessionId: string,
  { path, line, column }: FileTarget,
  editor: FileEditorPref = editorInUse(),
): Promise<void> {
  try {
    await openFile(path, editor, line, column);
  } catch {
    pushNotice({
      sessionId,
      key: "file-not-opened",
      tone: "warning",
      text: "The file could not be opened. It may have been moved or removed.",
    });
  }
}
