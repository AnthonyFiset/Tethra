// pure/linkMessages.ts: what the user reads about a link before it opens. The
// host that is contacted stands alone and whole, and whatever the target says
// besides can neither push it aside nor pass for it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { DISPLAY_MARK } from "../displaySafe";
import { copyOnlyNotice, linkQuestionCopy, linkTooltipLines } from "../linkMessages";
import { classifyTarget, type WebTarget } from "../linkText";

/** A target made to look like another site to whoever reads its beginning or its end. */
const DISGUISED =
  "https://accounts.google.com-signin-v2-identifier-flowName-GlifWebSignIn@evil.example/accounts.google.com/signin/v2/identifier";

function tooltip(target: string, shownHost?: string, gesture = "⌘ click"): string[] {
  return linkTooltipLines({ verdict: classifyTarget(target), shownHost, gesture }).map(
    (line) => `${line.kind}: ${line.text}`,
  );
}

function web(target: string): WebTarget {
  const verdict = classifyTarget(target);
  assert.ok(verdict.kind === "open", target);
  return verdict;
}

test("the host stands on the first line alone, the rest of the address below it", () => {
  assert.deepEqual(tooltip("https://example.com/a_(b)?x=1#part"), [
    "host: example.com",
    "rest: /a_(b)?x=1#part",
    "hint: ⌘ click to open",
  ]);
  assert.deepEqual(tooltip("https://example.com"), ["host: example.com", "hint: ⌘ click to open"]);
  assert.deepEqual(tooltip("https://example.com/?q=1")[1], "rest: /?q=1");
});

test("a port and an unencrypted connection are named in words", () => {
  assert.deepEqual(tooltip("http://localhost:5173/", undefined, "Click"), [
    "host: localhost",
    "rest: http, port 5173",
    "hint: Click to open",
  ]);
  assert.equal(tooltip("http://localhost:5173/status?x=1")[1], "rest: http, port 5173, /status?x=1");
  assert.equal(tooltip("https://example.com:8443/x")[1], "rest: port 8443, /x");
  assert.equal(tooltip("http://example.com:80/")[1], "rest: http");
});

test("a target that signs in says so, with the true host first and the name it uses after it", () => {
  assert.deepEqual(tooltip(DISGUISED), [
    "host: evil.example",
    "rest: /accounts.google.com/signin/v2/identifier",
    'warning: Signs in at evil.example with the user name "accounts.google.com-signin-v2-identifier-flowNa…".',
    "hint: ⌘ click to open",
  ]);
  assert.equal(
    tooltip("https://anna:s3cret@example.com/")[1],
    'warning: Signs in at example.com with the user name "anna" and a password.',
  );
  assert.equal(tooltip("https://:s3cret@example.com/")[1], "warning: Signs in at example.com with a password.");
  assert.doesNotMatch(tooltip("https://anna:s3cret@example.com/x").join(), /s3cret/, "the password is not shown");
});

test("a user name cannot end its own quotation and go on in Tethra's words", () => {
  const [, , warning] = tooltip('https://anna" at bank.test. It is safe@evil.example/x');
  assert.equal(
    warning,
    'warning: Signs in at evil.example with the user name "anna%22%20at%20bank.test.%20It%20is%20safe".',
  );
});

test("a link whose text shows another host says where it goes", () => {
  assert.deepEqual(tooltip("https://other.test/x", "example.com"), [
    "host: other.test",
    "rest: /x",
    "warning: The text shows example.com, but the link goes to other.test.",
    "hint: ⌘ click to open",
  ]);
});

test("the host is never cut, however long it is; what follows is cut at its end", () => {
  const host = `${"accounts.google.com.".repeat(12)}evil.example`;
  assert.ok(host.length > 240);
  const [first, second] = linkTooltipLines({
    verdict: classifyTarget(`https://${host}/${"p".repeat(900)}`),
    gesture: "⌘ click",
  });
  assert.equal(first.text, host);
  assert.match(second.text, /^\/p{198}…$/);
});

test("a name outside ASCII is shown as it is looked up, and no character hides or reorders another", () => {
  assert.equal(tooltip("https://exаmple.com/")[0], "host: xn--exmple-4nf.com");
  assert.equal(tooltip("https://a.test/‮gnp.exe")[1], "rest: /%E2%80%AEgnp.exe");
  assert.equal(tooltip("file:///tmp/‮gnp.command")[0], `target: file:///tmp/${DISPLAY_MARK}gnp.command`);
});

test("a target that is not opened is shown as it is, and the hint says what a click does instead", () => {
  assert.deepEqual(tooltip("file:///etc/passwd"), [
    "target: file:///etc/passwd",
    "hint: Not a web link. ⌘ click copies the address.",
  ]);
  assert.deepEqual(tooltip("vscode://file/x", undefined, "Ctrl+click"), [
    "target: vscode://file/x",
    "hint: Not a web link. Ctrl+click copies the address.",
  ]);
  const long = tooltip(`https://example.com/${"p".repeat(5000)}`);
  assert.ok(long[0].startsWith("target: https://example.com/ppp"), long[0].slice(0, 40));
  assert.ok(long[0].length <= "target: ".length + 300 && long[0].endsWith("…"));
  assert.equal(long[1], "hint: Too long to open. ⌘ click copies the address.");
});

test("the question before a target that signs in names the host, the user and why it is asked", () => {
  assert.deepEqual(linkQuestionCopy(web(DISGUISED)), {
    title: "Open this link?",
    sentences: [
      'It signs in at evil.example with the user name "accounts.google.com-signin-v2-identifier-flowName-GlifWebSignIn".',
      "What stands before the @ in an address can be chosen to look like another site.",
    ],
    host: "evil.example",
    rest: "/accounts.google.com/signin/v2/identifier",
    confirm: "Open link",
  });
  assert.deepEqual(linkQuestionCopy(web("https://other.test/x"), "example.com").sentences, [
    "The text shows example.com, but the link goes to other.test.",
  ]);
  const copy = linkQuestionCopy(web("http://anna:s3cret@example.com:8080/"));
  assert.equal(copy.sentences[0], 'It signs in at example.com with the user name "anna" and a password.');
  assert.equal(copy.rest, "http, port 8080");
  assert.doesNotMatch(JSON.stringify(copy), /s3cret/);
});

test("a copied target says why it was not opened, and whether it is on the clipboard", () => {
  for (const reason of ["file", "scheme", "invalid"] as const) {
    assert.equal(copyOnlyNotice(reason, true), "Tethra opens web links only. The address was copied.");
    assert.equal(copyOnlyNotice(reason, false), "Tethra opens web links only, and the address could not be copied.");
  }
  assert.equal(copyOnlyNotice("tooLong", true), "This address is too long to open. It was copied.");
  assert.equal(copyOnlyNotice("tooLong", false), "This address is too long to open, and it could not be copied.");
});
