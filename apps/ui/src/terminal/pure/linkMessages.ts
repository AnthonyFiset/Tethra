/**
 * What Tethra says about a link: in the tooltip, in the question before one
 * that signs in, and in the notice when a target is copied instead of opened.
 *
 * Whoever wrote the output chose the target, and a long one can be made to
 * read like another site at its beginning or at its end. So the host that is
 * contacted stands on a line of its own and is never cut, what follows it is
 * cut at the end, and a user name is shown only as what it is.
 */

import { displaySafe } from "./displaySafe";
import type { LinkVerdict, OtherTarget, WebTarget } from "./linkText";

/** One line of the tooltip. */
export interface TooltipLine {
  /**
   * - "host": the host a web address leads to, or the name of a file, whole;
   * - "rest": the rest of the address or the path, cut at its end;
   * - "target": a target that is not opened;
   * - "warning": something the user should know before opening it;
   * - "hint": what a click does.
   */
  kind: "host" | "rest" | "target" | "warning" | "hint";
  text: string;
}

export interface LinkFacts {
  verdict: LinkVerdict;
  /** The host the link's own text names, when the link leads to another one. */
  shownHost?: string;
  /** What the user does to follow it: "⌘ click", "Ctrl+click" or "Click". */
  gesture: string;
}

const REST_MAX = 200;
const TARGET_MAX = 300;
const USER_MAX = 48;
/** In the question there is room for the whole name, unless it is absurd. */
const USER_IN_QUESTION_MAX = 300;
const SHOWN_HOST_MAX = 80;

/** A host as it is shown: no host that may be opened is as long as this limit. */
function whole(host: string): string {
  return displaySafe(host, 1000);
}

/**
 * What an address holds besides its host and whom it signs in: the scheme
 * when the connection is not encrypted, an unusual port, and the path.
 */
function restOf(target: WebTarget): string {
  const url = new URL(target.url);
  const path = url.pathname + url.search + url.hash;
  const parts = [
    url.protocol === "http:" ? "http" : "",
    url.port ? `port ${url.port}` : "",
    path === "/" ? "" : path,
  ];
  return displaySafe(parts.filter((part) => part !== "").join(", "), REST_MAX);
}

/** Whether opening the address hands a user name or a password to the host. */
export function signsIn(target: WebTarget): boolean {
  return target.user !== "" || target.password;
}

/** "at host with ...": the host first, since the name is there to be mistaken for it. */
function signInFacts(target: WebTarget, userMax: number): string {
  // The URL parser has encoded every quote and space in the name, so it
  // cannot end its own quotation.
  const user = target.user ? `the user name "${displaySafe(target.user, userMax)}"` : "";
  const password = target.password ? "a password" : "";
  return `at ${whole(target.host)} with ${[user, password].filter(Boolean).join(" and ")}`;
}

function otherHostFacts(shownHost: string, { host }: WebTarget): string {
  return `The text shows ${displaySafe(shownHost, SHOWN_HOST_MAX)}, but the link goes to ${whole(host)}.`;
}

export function linkTooltipLines({ verdict, shownHost, gesture }: LinkFacts): TooltipLine[] {
  if (verdict.kind === "copyOnly") {
    const why = verdict.reason === "tooLong" ? "Too long to open." : "Not a web link.";
    return [
      { kind: "target", text: displaySafe(verdict.text, TARGET_MAX) },
      { kind: "hint", text: `${why} ${gesture} copies the address.` },
    ];
  }
  const lines: TooltipLine[] = [{ kind: "host", text: whole(verdict.host) }];
  const rest = restOf(verdict);
  if (rest) lines.push({ kind: "rest", text: rest });
  if (signsIn(verdict)) {
    lines.push({ kind: "warning", text: `Signs in ${signInFacts(verdict, USER_MAX)}.` });
  }
  if (shownHost) {
    lines.push({
      kind: "warning",
      text: otherHostFacts(shownHost, verdict),
    });
  }
  lines.push({ kind: "hint", text: `${gesture} to open` });
  return lines;
}

/** What the tooltip says about a file: its name, whole, and the folder it is in. */
export function fileTooltipLines(shown: string, hint: string): TooltipLine[] {
  const cut = shown.lastIndexOf("/") + 1;
  const name = shown.slice(cut) || shown;
  const folder = shown.slice(0, cut).replace(/(.)\/$/, "$1");
  return [
    { kind: "host", text: displaySafe(name, 300) },
    ...(folder ? [{ kind: "rest" as const, text: displaySafe(folder, REST_MAX) }] : []),
    { kind: "hint", text: hint },
  ];
}

export interface LinkQuestionCopy {
  title: string;
  /** One entry for each thing the user is told, in reading order. */
  sentences: string[];
  /** The host, whole, and the rest of the address. */
  host: string;
  rest: string;
  /** The label of the button that opens it. */
  confirm: string;
}

/** The question before a link that signs in, or whose text is the address of
 * another host. */
export function linkQuestionCopy(target: WebTarget, shownHost?: string): LinkQuestionCopy {
  const signIn = [
    `It signs in ${signInFacts(target, USER_IN_QUESTION_MAX)}.`,
    "What stands before the @ in an address can be chosen to look like another site.",
  ];
  return {
    title: "Open this link?",
    sentences: [...(shownHost ? [otherHostFacts(shownHost, target)] : []), ...(signsIn(target) ? signIn : [])],
    host: whole(target.host),
    rest: restOf(target),
    confirm: "Open link",
  };
}

/** The notice for a target that was followed and is not a web address. */
export function copyOnlyNotice(reason: OtherTarget["reason"], copied: boolean): string {
  if (reason === "tooLong") {
    return copied
      ? "This address is too long to open. It was copied."
      : "This address is too long to open, and it could not be copied.";
  }
  return copied
    ? "Tethra opens web links only. The address was copied."
    : "Tethra opens web links only, and the address could not be copied.";
}
