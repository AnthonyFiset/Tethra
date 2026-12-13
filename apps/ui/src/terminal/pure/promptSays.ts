/**
 * What the shell's own prompt says that the prompt box does not.
 *
 * While the box has the line, the terminal shows nothing of the prompt that
 * waits: the two stood under each other and said the same. But a prompt can
 * say more than where one is: the Kubernetes context, the Python environment,
 * the time, how long the last command took. That is what is left here, as the
 * words of the prompt without its ornaments, for one place in the box.
 */

/** What the box shows itself. */
export interface PromptPlace {
  cwd?: string;
  branch?: string;
  host?: string;
}

/** Words that lead to the next one, and say nothing without it. */
const LEADS = new Set(["on", "in", "at", "via", "is", "with", "and"]);

/** Icons of fonts made for prompts, and what separates the parts of one. */
const ORNAMENT = /[\p{Co}←-⇿⌀-⏿─-◿☀-➿⬀-⯿|]+/gu;
const EDGES = /^[^\p{L}\p{N}~/.+\-!?*]+|[^\p{L}\p{N}~/%*]+$/gu;
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;

/** `~/a/b`, `a/b`, `…/b`, `b` and `~/c/b` of a prompt that shortens names. */
function isPlace(word: string, cwd: string | undefined): boolean {
  if (!cwd) return word === "~" || word.startsWith("~/");
  const name = cwd.split("/").filter(Boolean).at(-1) ?? "/";
  if (word === cwd || word === name || word === "~") return true;
  return word.includes("/") && word.split("/").filter(Boolean).at(-1) === name;
}

/** The line without a directory whose name is more than one word. */
function withoutSpacedPlace(line: string, cwd: string | undefined): string {
  if (!cwd || !/\s/u.test(cwd)) return line;
  const name = cwd.split("/").filter(Boolean).at(-1) ?? "/";
  return line.split(cwd).join(" ").split(name).join(" ");
}

/**
 * The words of the prompt `lines` that `place` does not have. The account's
 * name is known by what stands behind it: `name@host`.
 */
export function promptSays(lines: readonly string[], place: PromptPlace): string {
  const words = lines
    .flatMap((line) =>
      withoutSpacedPlace(line, place.cwd)
        .replace(ORNAMENT, " ")
        // bash as macOS sets it up: `host:directory account$`.
        .replace(/^\s*[^\s:@/]+:([~/\S]+) [\w.-]+[$#]\s*$/u, " $1 ")
        .split(/\s+/u),
    )
    .map((word) => {
      // `(main)`, `[main]` and `git:(main)`, and `(venv)` as it is written.
      const bare = word.replace(EDGES, "");
      const known =
        isPlace(bare, place.cwd) ||
        (place.branch !== undefined && (bare === place.branch || word === `git:(${place.branch})`)) ||
        /^[^@\s]+@[^@\s]+$/u.test(bare) ||
        bare === place.host;
      return known || !SAYS_SOMETHING.test(word) ? null : word;
    });
  return words
    .filter((word, at) => word !== null && !(LEADS.has(word) && words[at + 1] == null))
    .join(" ");
}
