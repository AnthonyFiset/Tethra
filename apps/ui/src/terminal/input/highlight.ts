// The parts of a command line, told apart for their colours.
//
// This goes by how bash and zsh are written, and by nothing else. Whether a
// command or a file exists only the host knows: what it says of a command is in
// shellKnows.ts, and nothing here says that a word is right or wrong. What can be seen in the line itself
// is said: a quote, a substitution or a backslash that is still open.
//
// Pure. One pass over the line, so its cost grows with the length and no more.

export type TokenKind =
  | "text"
  | "command"
  | "option"
  | "string"
  | "path"
  | "variable"
  | "operator"
  | "comment"
  /** What has begun and not ended. */
  | "error";

/** The part from `start` up to `end`. Offsets as in a string. */
export interface Token {
  start: number;
  end: number;
  kind: TokenKind;
}

export interface TokenizeOptions {
  /** `#` begins a comment: always in bash, and in zsh only where it is set to. */
  comments?: boolean;
}

/** Words of the shell itself, where a command could stand. A command comes behind these. */
const BEFORE_COMMAND: ReadonlySet<string> = new Set([
  "if", "then", "elif", "else", "while", "until", "do", "{", "!", "time", "coproc",
]);
/** And behind these none does. */
const CLOSING: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"]);
/** These are followed by a name. */
const BEFORE_NAME: ReadonlySet<string> = new Set(["for", "select", "case", "function", "foreach"]);

/** Commands that run the one behind them, and their options that take the next word. */
const RUNNERS: ReadonlyMap<string, string> = new Map([
  ["builtin", ""],
  ["command", ""],
  ["doas", "uC"],
  ["env", "uCPS"],
  ["exec", "a"],
  ["nice", "n"],
  ["nocorrect", ""],
  ["noglob", ""],
  ["nohup", ""],
  ["sudo", "CDRTUghprtu"],
  ["xargs", "EILPdns"],
]);

const ASSIGNS = /[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]\s]*\])?\+?=/y;
const NAME = /[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-]/y;
/** The number of the file can stand in front of it, and the number of another one behind it. */
const REDIRECTS = /[0-9]*(?:[<>]&(?:[0-9]+|-)?|<<<|<<-|<<|<>|>>|>\||[<>])/y;
const JOINS = /\|\||&&|\|&|&>>|&>|&\||&!|;;&|;;|;&|[|&;]/y;
const BLANK = /[^\S\n]+/y;
const BREAKS = /\s*\n\s*/y;
/** The word that ends a text given in the lines below, as it is written. */
const HERE_WORD = /[^\S\n]*((?:\\.|'[^'\n]*'|"[^"\n]*"|[^\s;&|()<>\\'"])+)/y;

/** How deep one thing may stand in another before it is taken as plain text. */
const MAX_DEPTH = 24;

/** What the next word is. */
type Expects = "command" | "name" | "in" | "argument" | "file" | "value";

/** Takes `text` apart. The tokens cover it from start to end without a gap. */
export function tokenize(text: string, { comments = false }: TokenizeOptions = {}): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  let depth = 0;
  /** A backtick ends what is being read, however deep that is. */
  let ticked = false;

  /** The texts that begin below the line, with the sign that each was asked for by. */
  const texts: { sign: number; ends: string; tabs: boolean }[] = [];

  const match = (pattern: RegExp): string | null => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[0] ?? null;
  };
  /** The text up to `end` is of this kind. Returns where the token stands in the list. */
  const take = (end: number, kind: TokenKind): number => {
    if (end > at) tokens.push({ start: at, end, kind });
    at = Math.max(at, end);
    return tokens.length - 1;
  };
  const over = (): boolean => at >= text.length || (ticked && text[at] === "`");
  /** These tokens are of something that has not ended. */
  const open = (parts: readonly number[]): void => {
    for (const i of parts) tokens[i].kind = "error";
  };

  /** Commands, up to the character that ends them, or to the end of the line. */
  const commands = (until: ")" | "`" | null): boolean => {
    let expects: Expects = "command";
    /** What comes behind the file of a redirection. */
    let later: Expects = "command";
    /** Options of the command in front that take the next word. Null when it runs no other. */
    let runner: string | null = null;
    let parens = 0;
    while (!over()) {
      const breaks = match(BREAKS);
      if (breaks) {
        take(at + (texts.length > 0 ? breaks.indexOf("\n") + 1 : breaks.length), "text");
        hereTexts();
        // The names of a loop can stand below it.
        if (expects !== "in") expects = "command";
        runner = null;
        continue;
      }
      const blank = match(BLANK);
      if (blank) {
        take(at + blank.length, "text");
        continue;
      }
      const ch = text[at];
      if (ch === until && parens === 0) return true;
      if (ch === "(" || ch === ")") {
        parens = Math.max(0, parens + (ch === "(" ? 1 : -1));
        take(at + 1, "operator");
        expects = "command";
        runner = null;
        continue;
      }
      if (ch === "#" && comments) {
        const end = text.indexOf("\n", at);
        take(end < 0 ? text.length : end, "comment");
        continue;
      }
      const redirect = match(REDIRECTS);
      if (redirect && text[at + redirect.length] !== "(") {
        const sign = take(at + redirect.length, "operator");
        if (/<<-?$/.test(redirect) && !redirect.endsWith("<<<")) {
          HERE_WORD.lastIndex = at;
          const ends = HERE_WORD.exec(text)?.[1].replace(/\\(.)|['"]/g, "$1");
          if (ends) texts.push({ sign, ends, tabs: redirect.endsWith("-") });
        }
        if (expects !== "file") later = expects;
        if (!/&(?:[0-9]+|-)$/.test(redirect)) expects = "file";
        continue;
      }
      const join = redirect ? null : match(JOINS);
      if (join) {
        take(at + join.length, "operator");
        if (join.startsWith("&>")) {
          if (expects !== "file") later = expects;
          expects = "file";
        } else {
          expects = "command";
          runner = null;
        }
        continue;
      }
      if (expects === "command") {
        const assigned = match(ASSIGNS);
        if (assigned) {
          const sign = assigned.endsWith("+=") ? 2 : 1;
          take(at + assigned.length - sign, "variable");
          take(at + sign, "operator");
          if (text[at] === "(") {
            // A list of words.
            const from = take(at + 1, "operator");
            if (!list()) open([from]);
          } else if (at < text.length && !/[\s;&|()<>]/.test(text[at])) {
            word("value", null);
          }
          continue;
        }
      }

      const wanted = expects;
      const read = word(wanted, runner);
      if (wanted === "file") {
        expects = later;
      } else if (wanted === "name") {
        expects = "in";
      } else if (wanted === "in") {
        expects = read === "do" || read === "{" ? "command" : "argument";
      } else if (wanted === "value") {
        // The word that an option of sudo, env or their like takes.
        expects = "command";
      } else if (wanted === "command") {
        const runs = RUNNERS.get(read);
        if (BEFORE_COMMAND.has(read)) expects = "command";
        else if (BEFORE_NAME.has(read)) expects = "name";
        else if (read.startsWith("-") && runner !== null) {
          // As the last of several in one word as well: `-Hu`.
          const first = [...read].findIndex((one) => runner?.includes(one));
          const takes = first > 0 && first === read.length - 1 && !read.startsWith("--");
          expects = takes ? "value" : "command";
        } else if (runs !== undefined) runner = runs;
        else expects = "argument";
      }
    }
    return until === null || (until === "`" && at < text.length);
  };

  /** The lines that go to a command as they are, up to the one that ends them. */
  const hereTexts = (): void => {
    for (const { sign, ends, tabs } of texts.splice(0)) {
      let from = at;
      let done = false;
      while (!done && from < text.length) {
        const next = text.indexOf("\n", from);
        const end = next < 0 ? text.length : next;
        const line = text.slice(from, end);
        done = (tabs ? line.replace(/^\t+/, "") : line) === ends;
        from = done || next < 0 ? end : next + 1;
      }
      take(from, "string");
      if (!done) open([sign]);
    }
  };

  /** The words of a list, up to its closing bracket. */
  const list = (): boolean => {
    while (!over()) {
      const blank = match(BREAKS) ?? match(BLANK);
      if (blank) take(at + blank.length, "text");
      else if (text[at] === ")") {
        take(at + 1, "operator");
        return true;
      } else if (/[(;&|<>]/.test(text[at])) take(at + 1, "operator");
      else word("argument", null);
    }
    return false;
  };

  /**
   * One word, which can be made of several parts. Returns it as it is written
   * when it has no quotes and no substitutions in it, and nothing otherwise.
   */
  const word = (expects: Expects, runner: string | null): string => {
    const start = at;
    /** The parts of it that are plain characters, by their place in the list. */
    const plain: number[] = [];
    let unfinished = false;
    while (!over()) {
      const ch = text[at];
      if (/[\s;&|()]/.test(ch)) {
        // A pattern: *(.) and the like.
        if (ch !== "(" || plain.length === 0 || !/[*?+@!]$/.test(text.slice(start, at))) break;
        const close = text.indexOf(")", at);
        if (close < 0) break;
        plain.push(take(close + 1, "text"));
        continue;
      }
      if ((ch === "<" || ch === ">" || ch === "=") && text[at + 1] === "(" && at === start) {
        substitution(2);
        continue;
      }
      if (ch === "<" || ch === ">") break;
      if (ch === "\\") {
        if (at + 1 === text.length) {
          take(at + 1, "error");
          unfinished = true;
        } else {
          plain.push(take(at + [...text.slice(at, at + 3)].slice(0, 2).join("").length, "text"));
        }
        continue;
      }
      if (special()) continue;
      let end = at + 1;
      while (end < text.length && !/[\s;&|()`<>\\'"$]/.test(text[end])) end += 1;
      plain.push(take(end, "text"));
    }
    // Two signs of the shell that mean nothing together.
    if (at === start) plain.push(take(at + 1, "text"));
    const read = text.slice(start, at);
    const whole = plain.length > 0 && tokens[plain[0]].start === start;
    const bare = whole && plain.length === tokensSince(start) ? read : "";
    const written = plain.map((i) => text.slice(tokens[i].start, tokens[i].end)).join("");
    const kind = kindOf(expects, { bare, read: whole ? read : "", written }, runner);
    for (const i of plain) tokens[i].kind = kind;
    if (kind === "option") splitOption(plain);
    return unfinished ? "" : bare;
  };

  const tokensSince = (start: number): number => {
    let count = 0;
    while (count < tokens.length && tokens[tokens.length - 1 - count].start >= start) count += 1;
    return count;
  };

  /** What comes behind the sign in `--file=/etc/hosts` is a word of its own. */
  const splitOption = (plain: number[]): void => {
    const first = tokens[plain[0]];
    const sign = text.slice(first.start, first.end).indexOf("=");
    if (sign < 0) return;
    const end = first.start + sign + 1;
    const value = text.slice(end, tokens[plain[plain.length - 1]].end);
    const kind = isPath(value) ? "path" : "text";
    for (const i of plain.slice(1)) tokens[i].kind = kind;
    if (end === first.end) return;
    tokens.splice(plain[0] + 1, 0, { start: end, end: first.end, kind });
    first.end = end;
  };

  /** A quote or a `$` and what belongs to it. False when none begins here. */
  const special = (): boolean => {
    const ch = text[at];
    if (ch === "'") return quoted(1, false);
    if (ch === '"') return quoted(1, true);
    if (ch === "`") return substitution(1);
    if (ch !== "$") return false;
    const next = text[at + 1];
    if (next === "'") return quoted(2, false);
    if (next === '"') return quoted(2, true);
    if (next === "(") return substitution(text[at + 2] === "(" ? 3 : 2);
    if (next === "{") return braces();
    return variable();
  };

  const variable = (): boolean => {
    at += 1;
    const name = match(NAME);
    at -= 1;
    if (!name) return false;
    take(at + 1 + name.length, "variable");
    return true;
  };

  /** `mark`: the length of what opens it. `parts`: variables and substitutions work in it. */
  const quoted = (mark: number, parts: boolean): boolean => {
    const quote = text[at + mark - 1];
    const escapes = parts || mark === 2;
    /** The text of it, without what stands in it. */
    const own: number[] = [];
    let end = at + mark;
    while (end < text.length) {
      const ch = text[end];
      if (ticked && ch === "`") break;
      if (ch === quote) {
        take(end + 1, "string");
        return true;
      }
      if (escapes && ch === "\\") {
        end = Math.min(end + 2, text.length);
      } else if (parts && (ch === "`" || (ch === "$" && /[A-Za-z0-9_@*#?$!{(-]/.test(text[end + 1] ?? "")))) {
        own.push(take(end, "string"));
        // Anything but a quote: within this one they have no meaning after `$`.
        if (special()) end = at;
        else end += 1;
      } else {
        end += 1;
      }
    }
    own.push(take(end, "string"));
    open(own.filter((i) => tokens[i].kind === "string"));
    return true;
  };

  /** `$(...)`, `<(...)`, backticks, and `$((...))` with a `mark` of three. */
  const substitution = (mark: number): boolean => {
    if (depth >= MAX_DEPTH) {
      take(text.length, "text");
      return true;
    }
    depth += 1;
    const tick = text[at] === "`";
    const before = ticked;
    const from = take(at + mark, "operator");
    if (tick) ticked = true;
    const done = mark === 3 ? sum() : commands(tick ? "`" : ")");
    ticked = before;
    if (!done) open([from]);
    else if (mark !== 3) take(at + 1, "operator");
    depth -= 1;
    return true;
  };

  /** Arithmetic, up to its two closing brackets. */
  const sum = (): boolean => {
    let parens = 0;
    while (!over()) {
      const ch = text[at];
      if (ch === ")" && parens === 0) {
        take(at + (text[at + 1] === ")" ? 2 : 1), "operator");
        return true;
      }
      if (ch === "(") parens += 1;
      if (ch === ")") parens -= 1;
      if (!special()) take(at + 1, "text");
    }
    return false;
  };

  /** `${...}`: a variable all of it, but for what stands in it. */
  const braces = (): boolean => {
    if (depth >= MAX_DEPTH) {
      take(text.length, "text");
      return true;
    }
    depth += 1;
    const own = [take(at + 2, "variable")];
    let done = false;
    while (!over() && !done) {
      const ch = text[at];
      if (ch === "}") {
        done = true;
        take(at + 1, "variable");
      } else if (ch === "\\") own.push(take(Math.min(at + 2, text.length), "variable"));
      else if (!special()) own.push(take(at + 1, "variable"));
    }
    if (!done) open(own);
    depth -= 1;
    return true;
  };

  commands(null);
  return joined(tokens);
}

/** Neighbours of one kind become one token. */
function joined(tokens: readonly Token[]): Token[] {
  const all: Token[] = [];
  for (const token of tokens) {
    const last = all[all.length - 1];
    if (last?.kind === token.kind) last.end = token.end;
    else all.push({ ...token });
  }
  return all;
}

/**
 * The kind of a word's plain characters, which are `written`. `bare` is the
 * word when it is made of nothing else, `read` when it begins with them.
 */
function kindOf(
  expects: Expects,
  { bare, read, written }: { bare: string; read: string; written: string },
  runner: string | null,
): TokenKind {
  if (expects === "command") {
    if (BEFORE_COMMAND.has(bare) || BEFORE_NAME.has(bare) || CLOSING.has(bare)) return "operator";
    return runner !== null && read.startsWith("-") ? "option" : "command";
  }
  if (expects === "name") return "variable";
  if (expects === "in" && /^(?:in|do|\{)$/.test(bare)) return "operator";
  if ((expects === "argument" || expects === "in") && /^-./.test(read)) return "option";
  return isPath(written) ? "path" : "text";
}

/** Written like a place in the file system. An address on the web is not. */
function isPath(word: string): boolean {
  return /^~|^\.{1,2}$|\//.test(word) && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word);
}
