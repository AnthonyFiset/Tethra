// Keeps recordings fit for a public repository.
//
// scrub: replaces what identifies the recording machine (rig directories,
// home path, login, host names) with the fixed names of the rig, then refuses
// the recording if anything on the leak list is still there.
// findLeaks: the leak list itself, used again by the gate on every committed
// scenario, so a file that never went through the scrub cannot pass.
//
// Bytes are handled as latin-1 strings: one character per byte, so offsets
// and replacements are exact for any content.

import { spawnSync } from "node:child_process";
import os from "node:os";

export const RIG_NAME = "rig";
export const RIG_HOME = "/home/rig";

const latin1 = (text) => Buffer.from(text, "utf8").toString("latin1");
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Names too common to say anything about a machine or a person, and the ones
// that examples are written with.
const GENERIC = new Set([
  "rig", "root", "runner", "ubuntu", "debian", "user", "admin", "test", "tester",
  "localhost", "local", "home", "build", "builder", "ci", "docker", "vagrant", "mac", "macbook",
  "alice", "bob", "carol",
]);
const telling = (name) => typeof name === "string" && name.length >= 4 && !GENERIC.has(name.toLowerCase());
// Such a name counts wherever it stands, also right behind other letters: the
// end of a colour sequence, output without a line break. A short one is the
// start of other words, though, "mark" of "market" and of the "markKey" in every
// scenario: it does not count where a letter follows, unless that is the "s" at
// the end of a word, as in the name macOS gives its owner's machine.
const named = (name) => escapeRe(latin1(name)) + (name.length < 8 ? "(?!(?!s(?![a-z]))[a-z])" : "");
// Two or three letters say as much, but turn up inside other words: such a
// name is replaced where it is a word of its own, and the gate, which would
// trip over every command of that name, does not look for it.
const short = (name) => /^(?=.*[A-Za-z])[A-Za-z0-9_-]{2,3}$/.test(name ?? "") && !GENERIC.has(name.toLowerCase());

/** What a program of this system prints, or "" where it is not there or has no answer. */
function systemAnswer(program, args) {
  const done = spawnSync(program, args, { encoding: "utf8", timeout: 5000 });
  return done.status === 0 ? done.stdout.trim() : "";
}

/**
 * What identifies the machine this process runs on and the person it runs
 * for: the names capture.py reads for a recording, so that the gate, and a
 * scrub of bytes from elsewhere, look for the same ones. The name a network
 * hands out (os.hostname) changes from place to place; on macOS the names the
 * owner gave the machine are asked for too, and they carry the owner's.
 */
export function machineIdentity(platform = process.platform, ask = systemAnswer) {
  const info = os.userInfo();
  const hosts = [os.hostname()];
  let fullName = "";
  if (platform === "darwin") {
    for (const name of ["ComputerName", "LocalHostName", "HostName"]) hosts.push(ask("/usr/sbin/scutil", ["--get", name]));
    fullName = ask("/usr/bin/id", ["-F"]);
  } else if (platform === "linux") {
    // The comment of the password entry; the name is what stands before its first comma.
    fullName = (ask("getent", ["passwd", info.username]).split(":")[4] ?? "").split(",")[0].trim();
  }
  return {
    roots: [],
    home: os.homedir(),
    login: info.username,
    fullName,
    hosts: [...new Set(hosts.flatMap((host) => [host, host.split(".")[0]]))].filter(Boolean),
  };
}

/** Ordered replacements for one recording: longest and most specific first. */
export function replacementsFor(identity) {
  const list = [];
  const roots = [...(identity.roots ?? [])].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    list.push({ what: "rig home", from: `${root}/home/rig`, to: RIG_HOME });
    list.push({ what: "rig temp", from: `${root}/tmp`, to: "/tmp/rig" });
    list.push({ what: "rig files", from: root, to: "/opt/rig" });
  }
  for (const dir of identity.privateDirs ?? []) {
    list.push({ what: "rig files", from: dir, to: "/tmp/rig-private" });
  }
  if (identity.home && identity.home !== "/") {
    list.push({ what: "home path", from: identity.home, to: RIG_HOME });
  }
  const name = (what, from) => {
    if (telling(from)) list.push({ what, from, to: RIG_NAME, anyCase: true });
    else if (short(from)) list.push({ what, from, to: RIG_NAME, word: true });
  };
  for (const host of [...(identity.hosts ?? [])].sort((a, b) => b.length - a.length)) name("host name", host);
  name("full name", identity.fullName);
  name("login", identity.login);
  return list;
}

// A mark that encloses its text in the key says how long that text is, and the
// app takes nothing from one whose number is wrong.
const ENCLOSED = /(133;[CG];(k=[0-9a-f]{32});n=)(\d{6}|\0{6})(;\2;)([^\x07\x1b]*)(?=;\2(?:\x07|\x1b))/g;

/** Applies the replacements to one buffer. Returns the new buffer and counts. */
export function scrubBytes(buffer, replacements, counts = {}) {
  // A number that is right is taken out and counted again at the end: what is
  // replaced in the text of the mark has another length. A wrong one stays.
  let text = buffer
    .toString("latin1")
    .replace(ENCLOSED, (whole, front, _key, count, then, content) =>
      Number(count) === content.length ? front + "\0".repeat(6) + then + content : whole,
    );
  for (const item of replacements) {
    const from = escapeRe(latin1(item.from));
    let pattern = new RegExp(from, "g");
    if (item.anyCase) pattern = new RegExp(named(item.from), "gi");
    // The last letter of a colour sequence is not part of the word after it.
    if (item.word) pattern = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=\\x1b\\[[0-9;]*m))${from}(?![A-Za-z0-9_])`, "g");
    text = text.replace(pattern, () => {
      counts[item.what] = (counts[item.what] ?? 0) + 1;
      return item.to;
    });
  }
  text = text.replace(ENCLOSED, (whole, front, _key, count, then, content) =>
    count.startsWith("\0") ? front + String(content.length).padStart(6, "0") + then + content : whole,
  );
  return Buffer.from(text, "latin1");
}

const EXAMPLE_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|invalid|test|localhost)$/i;

// In a terminal stream a secret can follow anything without a space: the
// echo of a key, or the last letter of a colour sequence. So no rule asks for
// a word boundary in front; where a prefix alone would match inside ordinary
// words, the rule names the characters that may not come before it.
//
// What a rule lets stand in front of the part it is looking for has an upper
// length. Without one it is tried again from every byte of a long word to its
// end: a line of 128 KB without a space took the gate 40 seconds, and a line
// twice as long four times that.
const RULES = [
  { id: "home-path", why: "a path under /Users/", re: /\/Users\/[^\s"'\x00-\x1f]*/g },
  {
    id: "other-home",
    why: "a home directory that is not the rig's",
    re: /\/home\/(?!rig(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+[^\s"'\x00-\x1f]*/g,
  },
  { id: "temp-path", why: "a per-user temp path", re: /\/(?:private\/)?var\/folders\/[^\s"'\x00-\x1f]*/g },
  {
    id: "private-key",
    why: "a private key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/g,
  },
  {
    id: "ssh-public-key",
    why: "an SSH public key",
    re: /(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+|sk-[a-z0-9-]+@openssh\.com) AAAA[0-9A-Za-z+/]{16,}/g,
  },
  { id: "aws-key", why: "an AWS access key id", re: /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  { id: "github-token", why: "a GitHub token", re: /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { id: "api-key", why: "an API key", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g },
  { id: "slack-token", why: "a Slack token", re: /xox[abeprs]-[A-Za-z0-9-]{10,}/g },
  { id: "jwt", why: "a signed web token", re: /eyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{8,}/g },
  {
    id: "service-token",
    why: "a token of a hosting, package, payment or network service",
    re: /AIza[A-Za-z0-9_-]{35}|[rs]k_live_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|tskey-[a-z]+-[A-Za-z0-9-]{16,}/g,
  },
  { id: "bearer", why: "a bearer token", re: /[Bb]earer\s+[A-Za-z0-9._~+/-]{20,}/g },
  { id: "basic-auth", why: "a login in an HTTP header", re: /authorization["']?\s*[:=]\s*["']?basic\s+[A-Za-z0-9+/=]{6,}/gi },
  { id: "url-credentials", why: "a URL with credentials", re: /[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@]{1,200}:[^\s/:@]{1,400}@/g },
  {
    id: "connection-secret",
    why: "a connection string secret",
    re: /(?:AccountKey|SharedAccessKey|SharedAccessSignature)=[A-Za-z0-9+/%=&-]{16,}/g,
  },
  {
    id: "secret-assignment",
    why: "a value assigned to a password, secret or token name",
    // As a shell, a .env file, YAML, JSON or a script spells it: the name may
    // be quoted, and so may the value, which then runs to the next quote.
    re: /[A-Za-z0-9_]{0,40}(?:PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|API[_-]?KEY)[A-Za-z0-9_-]{0,40}["']?\s*(?:=>?|:)\s*(?:"[^"\r\n]{8,}|'[^'\r\n]{8,}|[^\s'"]{8,})/gi,
  },
  {
    id: "private-address",
    why: "a private network address",
    re: /(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}(?![\d.])/g,
  },
  {
    id: "uuid",
    why: "an identifier in UUID form",
    re: /(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])/g,
  },
];

// A found secret is never printed whole: a failing gate must not spread it.
// A third of it at most, or a short one (a name, an address) would be.
function mask(text) {
  const shown = text.slice(0, Math.min(6, Math.floor(text.length / 3))).replace(/[^\x20-\x7e]/g, "?");
  return `${shown}... (${text.length} bytes)`;
}

/**
 * Everything on the leak list found in `buffer`.
 *   markKey   the only key marks may carry (null: none may carry one)
 *   identity  when given, the checking machine's own login, home and host
 *             names count as leaks too
 */
export function findLeaks(buffer, { markKey = null, identity = null } = {}) {
  const text = buffer.toString("latin1");
  const leaks = [];
  const add = (rule, why, at, found) => leaks.push({ rule, why, at, found: mask(found) });

  for (const rule of RULES) {
    for (const match of text.matchAll(rule.re)) add(rule.id, rule.why, match.index, match[0]);
  }
  // The working-directory report names the host; only the rig's name may show.
  // It is a sequence of its own, or a field of the mark that names the branch.
  const reports = [...text.matchAll(/\x1b\]7;([^\x07\x1b]*)/g)].map((match) => [match.index, match[1]]);
  for (const mark of text.matchAll(/\x1b\]133;G;([^\x07\x1b]*)/g)) {
    for (const field of mark[1].split(";")) if (field.startsWith("cwd=")) reports.push([mark.index, field.slice(4)]);
  }
  for (const [at, url] of reports) {
    if (!/^file:\/\/rig(?:\/|$)/.test(url)) {
      add("osc7-host", "a working-directory report that names another host than rig", at, url);
    }
  }
  for (const match of text.matchAll(/;k=([0-9a-f]{32})/g)) {
    if (match[1] !== markKey) add("mark-key", "a mark key other than the fixed test key", match.index, match[1]);
  }
  for (const match of text.matchAll(/[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+)/g)) {
    if (!EXAMPLE_DOMAIN.test(match[1])) add("address", "a mail or login address outside the example domains", match.index, match[0]);
  }
  if (identity) {
    const own = [];
    if (identity.home && identity.home !== "/" && identity.home !== RIG_HOME) own.push(["this machine's home path", escapeRe(latin1(identity.home))]);
    if (telling(identity.login)) own.push(["this machine's login", named(identity.login)]);
    if (telling(identity.fullName)) own.push(["the name of this machine's user", named(identity.fullName)]);
    for (const host of identity.hosts ?? []) if (telling(host)) own.push(["this machine's host name", named(host)]);
    for (const [why, pattern] of own) {
      for (const match of text.matchAll(new RegExp(pattern, "gi"))) {
        add("this-machine", why, match.index, match[0]);
      }
    }
  }
  return leaks;
}

// Colour and cursor sequences can sit in the middle of a word; the leak list
// is applied to the text with them removed as well.
function withoutEscapes(buffer) {
  const text = buffer
    .toString("latin1")
    .replace(/\x1b\[[0-9;?<=>]*[ -/]*[@-~]/g, "")
    .replace(/.\x08/g, "");
  return Buffer.from(text, "latin1");
}

/** The leak list over the bytes as recorded and as a person would read them. */
export function findLeaksInStream(buffer, options) {
  const seen = new Set();
  const all = [];
  for (const [view, bytes] of [["recorded", buffer], ["as shown", withoutEscapes(buffer)]]) {
    for (const leak of findLeaks(bytes, options)) {
      const key = `${leak.rule}:${leak.found}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ ...leak, view });
    }
  }
  return all;
}

export function describeLeak(leak) {
  return `${leak.rule}: ${leak.why} at byte ${leak.at} (${leak.view ?? "recorded"}): ${leak.found}`;
}
