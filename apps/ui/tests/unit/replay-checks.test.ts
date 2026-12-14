// The judge of the replay harness (scripts/replay/checks.mjs): what makes a
// replay PASS, FAIL, KNOWN or ERROR. The reports here are written by hand, in
// the shape scripts/replay/page.js returns, around one small session:
//
//   row 0   rig@rig ~ % ls        a finished command with its header
//   row 1   file                  its output
//   row 2   rig@rig ~ %           the prompt being typed at, which the box shows
//
// Every check is seen to pass on that session and to fail on one changed in
// the way the check exists to catch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { CHECK_NAMES, judge } from "../../../../scripts/replay/checks.mjs";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Loose = any;

const b64 = (text: string): string => Buffer.from(text, "latin1").toString("base64");

function scenario(checks: string[], status = "required"): Loose {
  return {
    name: "hand-made",
    markKey: "00ff",
    steps: [
      { label: "startup", key: null, sent: "", box: "", out: b64("\x1b]133;A;v=2;sh=zsh;k=00ff\x07") },
      { label: 'key "l"', key: { key: "l" }, sent: b64("l"), box: "l" },
      { label: 'key "s"', key: { key: "s" }, sent: b64("s"), box: "ls" },
      { label: "Enter", key: { key: "Enter" }, sent: b64("\r"), box: "" },
    ],
    events: [...place("/home/rig/proj", "main"), { at: 1, event: { kind: "block", phase: "outputStart" } }],
    expect: { status, commands: ["ls"], checks },
  };
}

/** What a shell that signs its marks reports before each prompt. */
const place = (cwd: string, branch: string | null): Loose[] => [
  { at: 0, event: { kind: "cwd", host: "rig", path: cwd, verified: true } },
  { at: 0, event: { kind: "branch", name: branch, detached: false, verified: true } },
];

function look(label: string, kind: string): Loose {
  return {
    label,
    step: 3,
    kind,
    cell: 17,
    state: {
      rows: 6,
      viewportY: 0,
      baseY: 0,
      cursorY: 2,
      alternate: false,
      screen: ["rig@rig ~ % ls", "file", "rig@rig ~ % ", "", "", ""],
      running: false,
      blocks: [
        { kind: "ok", commandText: "ls", promptLine: 0, endLine: 2, exitCode: 0 },
        { kind: "active", commandText: "", promptLine: 2, endLine: 2, exitCode: null },
      ],
      model: { pending: 0 },
    },
    headers: [
      { shown: true, rows: [0, 0], alpha: 1, state: "ok", label: "ls", meta: "~/proj \u00b7 main \u00b7 0s" },
    ],
    blanks: [{ shown: true, rows: [2, 2], alpha: 1 }],
    groups: [],
    box: { present: true, shown: true, value: "", readOnly: false },
    prompts: [
      { a: 0, b: 0, col: 0, c: 1, d: 2, ran: true, ended: true, exit: 0 },
      { a: 2, b: 2, col: 0, c: null, d: null, ran: false, ended: false, exit: null },
    ],
    settled: true,
  };
}

function report(): Loose {
  return {
    error: null,
    env: { visibleAtStart: "visible", framesAtStart: 18, visibleAtEnd: "visible", framesAtEnd: 18 },
    steps: [
      { step: 0, label: "startup" },
      { step: 1, label: 'key "l"', sent: b64("l"), box: "l", boxOk: true },
      { step: 2, label: 'key "s"', sent: b64("s"), box: "ls", boxOk: true },
      { step: 3, label: "Enter", sent: b64("\r"), box: "", boxOk: true },
    ],
    snaps: [look("after ls", "snap"), look("end", "end")],
    stray: [],
    drawn: [],
  };
}

const EVERYDAY = ["box-mirror", "keys-sent", "no-raw-prompt", "no-output-cover", "cursor-row", "headers-match", "audit-mid", "audit-end"];

/** The rows moved to where they belong: the last one that says something ends
 * one padding above the box. */
function nextToTheBox({ state, blanks, cell }: Loose): Loose {
  const hidden = (row: number) => blanks.some((b: Loose) => b.shown && b.alpha === 1 && b.rows[0] <= row && row <= b.rows[1]);
  let used = state.rows - 1;
  while (used >= 0 && ((state.screen[used] ?? "").trim() === "" || hidden(used))) used -= 1;
  return { above: 0, below: 8 - (state.rows - 1 - used) * cell };
}

/** The verdict on the session after `change`, judged by `checks`. */
function verdictAfter(checks: string[], change: (report: Loose, scenario: Loose) => void, status = "required") {
  const theScenario = scenario(checks, status);
  const theReport = report();
  change(theReport, theScenario);
  for (const one of theReport.snaps) one.place ??= nextToTheBox(one);
  return judge(theScenario, theReport);
}

function failsWith(checks: string[], pattern: RegExp, change: (report: Loose, scenario: Loose) => void): void {
  const { verdict, reasons } = verdictAfter(checks, change);
  assert.equal(verdict, "FAIL", reasons.join("\n"));
  assert.match(reasons.join("\n"), pattern);
}

const eachLook = (theReport: Loose, change: (look: Loose) => void): void => theReport.snaps.forEach(change);

describe("the verdict", () => {
  test("the session as it should be passes every everyday check", () => {
    assert.deepEqual(verdictAfter(EVERYDAY, () => {}), { verdict: "PASS", reasons: [] });
    for (const name of EVERYDAY) assert.ok(CHECK_NAMES.includes(name), name);
  });

  test("a page that was not painted, or not visible, is an ERROR whatever it shows", () => {
    const starved = verdictAfter(EVERYDAY, (r) => (r.env.framesAtEnd = 3));
    assert.equal(starved.verdict, "ERROR");
    assert.match(starved.reasons[0], /^fresh-frames: .*18 and 3 frames in 1000 ms/);
    // Power-save is about 30 frames in the one-second window, and 8 is still
    // a clock that is running. Fewer than that is not.
    assert.equal(verdictAfter(EVERYDAY, (r) => Object.assign(r.env, { framesAtStart: 30, framesAtEnd: 24 })).verdict, "PASS");
    assert.equal(verdictAfter(EVERYDAY, (r) => Object.assign(r.env, { framesAtStart: 8, framesAtEnd: 8 })).verdict, "PASS");
    assert.equal(verdictAfter(EVERYDAY, (r) => (r.env.framesAtStart = 7)).verdict, "ERROR");
    assert.equal(verdictAfter(EVERYDAY, (r) => (r.env.framesAtStart = 5)).verdict, "ERROR");
    const hidden = verdictAfter(EVERYDAY, (r) => (r.env.visibleAtStart = "hidden"));
    assert.equal(hidden.verdict, "ERROR");
    assert.match(hidden.reasons[0], /not visible/);
    // Also for a scenario that names no check at all, and for a known defect.
    assert.equal(verdictAfter([], (r) => (r.env.framesAtStart = 0)).verdict, "ERROR");
    assert.equal(verdictAfter(EVERYDAY, (r) => (r.env.framesAtStart = 0), "known-defect:x-1").verdict, "ERROR");
  });

  test("a replay that broke off, or never came to rest at a named look, is an ERROR", () => {
    const broke = verdictAfter(EVERYDAY, (r) => (r.error = "waited 20000 ms for a host card"));
    assert.deepEqual(broke, { verdict: "ERROR", reasons: ["waited 20000 ms for a host card"] });
    // The runner is told apart what the machine did from what the page did.
    const starved = verdictAfter(EVERYDAY, (r) => Object.assign(r, { error: "the page was not being painted", starved: true }));
    assert.deepEqual(starved, { verdict: "ERROR", starved: true, reasons: ["the page was not being painted"] });
    const restless = verdictAfter(EVERYDAY, (r) => (r.snaps[0].settled = false));
    assert.equal(restless.verdict, "ERROR");
    assert.match(restless.reasons[0], /still changing at "after ls"/);
    assert.equal(verdictAfter(EVERYDAY, (r) => (r.snaps[1].settled = false)).verdict, "ERROR");
    // A look in passing is not waited for; it is judged as it was.
    const passing = verdictAfter(EVERYDAY, (r) => {
      r.snaps[0].kind = "mid";
      r.snaps[0].settled = false;
    });
    assert.equal(passing.verdict, "PASS");
  });

  test("a known defect that still shows is KNOWN; one that no longer shows fails until it is flipped", () => {
    const knownToFail = (...fails: string[]) => (change: (r: Loose) => void) =>
      verdictAfter(
        EVERYDAY,
        (r, s) => {
          s.expect.fails = fails;
          change(r);
        },
        "known-defect:box-1",
      );
    const boxWrong = (r: Loose) => (r.steps[1].boxOk = false);
    const still = knownToFail("box-mirror")(boxWrong);
    assert.equal(still.verdict, "KNOWN");
    assert.equal(still.reasons[0], "known-defect:box-1 still shows");
    assert.match(still.reasons[1], /^box-mirror: /);
    const gone = knownToFail("box-mirror")(() => {});
    assert.equal(gone.verdict, "FAIL");
    assert.deepEqual(gone.reasons, ['fixed: known-defect:box-1 no longer shows; flip "expect.status" to "required"']);

    // A known defect excuses the checks it names and no other: something
    // else that breaks in the same scenario is a failure.
    const more = knownToFail("box-mirror")((r) => {
      boxWrong(r);
      r.steps[1].sent = btoa("x");
    });
    assert.equal(more.verdict, "FAIL");
    assert.equal(more.reasons[0], "known-defect:box-1 is known to fail box-mirror; now keys-sent failed as well");
    assert.match(more.reasons[1], /^keys-sent: /);
    assert.equal(more.reasons.some((reason) => reason.startsWith("box-mirror: ")), false);

    // A named check that passes again must leave the list, so that it guards.
    const fewer = knownToFail("box-mirror", "keys-sent")(boxWrong);
    assert.equal(fewer.verdict, "FAIL");
    assert.deepEqual(fewer.reasons, [
      'fixed in part: keys-sent passed, known-defect:box-1 still fails box-mirror; take what passed out of "expect.fails"',
    ]);

    // A scenario that names nothing excuses nothing.
    assert.equal(knownToFail()(boxWrong).verdict, "FAIL");
  });

  test("a check nobody wrote fails the replay that names it", () => {
    failsWith(["looks-fine"], /^looks-fine: no such check$/, () => {});
  });

  test("a scenario that names no check is never a pass", () => {
    for (const change of [() => {}, (_r: Loose, s: Loose) => delete s.expect.checks]) {
      const { verdict, reasons } = verdictAfter([], change);
      assert.equal(verdict, "ERROR");
      assert.match(reasons[0], /names no check .* nothing was judged/);
    }
  });
});

describe("each check fails on what it exists to catch", () => {
  test("box-mirror: the input box shows something else than what was typed", () => {
    failsWith(["box-mirror"], /step 2 \(key "s"\): the input box shows "~ ls", typed "ls"/, (r) => {
      r.steps[2].box = "~ ls";
      r.steps[2].boxOk = false;
    });
    failsWith(["box-mirror"], /no input box to type into/, (r) => (r.steps[1] = { step: 1, label: 'key "l"', noBox: true }));
    failsWith(["box-mirror"], /no key step says what the input box must show/, (_r, s) => {
      for (const step of s.steps) step.box = null;
    });
  });

  test("keys-sent: the UI sent other bytes than the recording was made with", () => {
    failsWith(["keys-sent"], /step 3 \(Enter\): the UI sent "\\n" to the shell, the recording was made with "\\r"/, (r) => {
      r.steps[3].sent = b64("\n");
    });
    // Named as they were typed; bytes that are no text are shown one by one.
    failsWith(["keys-sent"], /the UI sent "\xff\xe9" to the shell, the recording was made with "日"/, (r, s) => {
      s.steps[3].sent = Buffer.from("日", "utf8").toString("base64");
      r.steps[3].sent = b64("\xff\xe9");
    });
  });

  test("keys-sent: the UI sent something that no key asked for", () => {
    // A line killed behind the user's back, a key sent twice, the clipboard
    // given to a program that asked for it.
    for (const sent of ["\x15", "s", "\x1b]52;c;c2VjcmV0\x07", "\x1b[3;1Rrm"]) {
      failsWith(["keys-sent"], /^keys-sent: the UI sent ".*" to the shell with no key pressed$/, (r) => r.stray.push(sent));
    }
    // The terminal's own answers to a program are part of a session.
    const answers = ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[0n", "\x1b[3;1R", "\x1b[?2026;2$y", "\x1b[8;42;156t", "\x1b[I", "\x1b[O"];
    const strings = ["\x1bP1$r0m\x1b\\", "\x1bP>|xterm.js(5.5.0)\x1b\\", "\x1b]11;rgb:0000/0000/0000\x1b\\", "\x1b]4;1;rgb:ff/00/00\x07"];
    assert.equal(verdictAfter(["keys-sent"], (r) => r.stray.push(...answers, ...strings, answers.join(""))).verdict, "PASS");
  });

  test("keys-sent: what the UI sent as it opened the tab counts as well", () => {
    // The page begins to look when the terminal has come to rest, some time
    // after that. This part of it runs without a page.
    const source = /^function watchShellInput\(sessionId\) \{\n[^]*?\n\}$/m.exec(readFileSync("scripts/replay/page.js", "utf8"));
    assert.ok(source);
    const writes = [{ sessionId: "another", data: b64("x") }, { sessionId: "this one", data: b64("\x15") }];
    const page = { __tethraPtyWrites: () => writes.slice(), __tethraAnswerInput: () => undefined };
    const sentToShell = new Function("window", `${source[0]}\nreturn watchShellInput("this one");`)(page);
    assert.deepEqual(sentToShell(), ["\x15"]);
    writes.push({ sessionId: "this one", data: b64("l") });
    assert.deepEqual([sentToShell(), sentToShell()], [["l"], []]);
  });

  test("keys-sent: the UI wrote something into the terminal that the shell did not print", () => {
    for (const drawn of ["\x1b[2K", "\x1b[?1049l", "\r\nok\r\n$ "]) {
      failsWith(["keys-sent"], /^keys-sent: the UI wrote ".*" into the terminal, which the shell did not print$/, (r) => r.drawn.push(drawn));
    }
  });

  test("slash-commands: a key typed in local mode reached the shell", () => {
    const local = (_r: Loose, s: Loose): void => {
      s.steps[1] = { label: 'key "/"', key: { key: "/" }, sent: "", local: true, box: "/" };
    };
    assert.equal(
      verdictAfter(["slash-commands"], (r, s) => {
        local(r, s);
        r.steps[1].sent = "";
      }).verdict,
      "PASS",
    );
    failsWith(["slash-commands"], /"\/" went to the shell, nothing may/, (r, s) => {
      local(r, s);
      r.steps[1].sent = b64("/");
    });
    // Also when it goes there a moment after the key.
    failsWith(["slash-commands"], /the UI sent "\/" to the shell with no key pressed/, (r, s) => {
      local(r, s);
      r.steps[1].sent = "";
      r.stray.push("/");
    });
    failsWith(["slash-commands"], /types nothing that must stay in the input box/, () => {});
  });

  test("no-raw-prompt: a prompt row with nothing over it", () => {
    failsWith(["no-raw-prompt"], /prompt row 0 is not covered: "rig@rig ~ % ls"/, (r) => {
      eachLook(r, (l) => (l.headers = l.headers.slice(1)));
    });
    // A blank or a group covers a row as well as a header does, if it is opaque.
    for (const kind of ["blanks", "groups"]) {
      const instead = (alpha: number) => (r: Loose) =>
        eachLook(r, (l) => {
          l.headers = l.headers.slice(1);
          l[kind].push({ shown: true, rows: [0, 0], alpha });
        });
      assert.equal(verdictAfter(["no-raw-prompt"], instead(1)).verdict, "PASS", kind);
      failsWith(["no-raw-prompt"], /prompt row 0 is not covered by anything opaque: "rig@rig ~ % ls"/, instead(0));
    }
    // A header the prompt can be read through covers nothing, whatever lies over it.
    failsWith(["no-raw-prompt"], /prompt row 0 is not covered by anything opaque/, (r) => {
      eachLook(r, (l) => {
        l.headers[0].alpha = 0.2;
        l.groups = [{ shown: true, rows: [0, 0], alpha: 0 }];
      });
    });
  });

  test("no-output-cover: an opaque cover over a row of output", () => {
    failsWith(["no-output-cover"], /row 1 is not a prompt row but is covered: "file"/, (r) => {
      eachLook(r, (l) => l.blanks.push({ shown: true, rows: [1, 1], alpha: 1 }));
    });
    // Not shown, or see-through, covers nothing.
    assert.equal(
      verdictAfter(["no-output-cover"], (r) => {
        eachLook(r, (l) => l.blanks.push({ shown: false, rows: [1, 1], alpha: 1 }, { shown: true, rows: [1, 1], alpha: 0 }));
      }).verdict,
      "PASS",
    );
  });

  test("cursor-row: the row being typed on is quiet, and no header is on it", () => {
    failsWith(["cursor-row"], /a header \("ls"\) is on the rows being typed on/, (r) => {
      eachLook(r, (l) => l.headers.push({ shown: true, rows: [2, 2], alpha: 1, state: "ok", label: "ls" }));
    });
    failsWith(["cursor-row"], /the row being typed on \(row 2\) is on show/, (r) => eachLook(r, (l) => (l.blanks = [])));
    failsWith(["cursor-row"], /the row being typed on \(row 2\) is on show/, (r) => eachLook(r, (l) => (l.blanks[0].alpha = 0.4)));
  });

  test("place: the last row that says something is right above the box, whatever the scenario names", () => {
    const at = (below: number) => (r: Loose) => eachLook(r, (l) => (l.place = { above: 0, below }));
    // Six rows of 17: "file" is on the second one.
    assert.equal(verdictAfter(["cursor-row"], at(8 - 4 * 17)).verdict, "PASS");
    failsWith(["cursor-row"], /place: .*row 1\) ends 76 px above the box, not 8/, at(8));
    failsWith(["cursor-row"], /place: .*ends 25 px above the box/, at(8 - 3 * 17));
    failsWith(["cursor-row"], /place: .*ends -9 px above the box/, at(8 - 5 * 17));
    const under = (below: number) => (r: Loose) => eachLook(r, (l) => (l.place = { above: 17, below, pinned: true }));
    assert.equal(verdictAfter(["cursor-row"], under(8 - 4 * 17 + 12)).verdict, "PASS", "a part of a row is left over");
    failsWith(["cursor-row"], /place: .*ends 28 px above the box/, under(8 - 4 * 17 + 20));
    // Scrolled back, and while no box has the line, there is nothing to ask.
    for (const change of [(l: Loose) => (l.state.viewportY = -1), (l: Loose) => (l.box.shown = false)]) {
      const { reasons } = verdictAfter(["audit-end"], (r) => (at(8)(r), eachLook(r, change)));
      assert.deepEqual(reasons.filter((reason) => reason.startsWith("place: ")), []);
    }
  });

  test("headers-match: a finished command without its own header, text and state", () => {
    failsWith(["headers-match"], /headers on screen are \["pwd"\], the commands on screen are \["ls"\]/, (r) => {
      eachLook(r, (l) => (l.headers[0].label = "pwd"));
    });
    failsWith(["headers-match"], /the header of "ls" is on rows 1-1, its prompt and command are on rows 0-0/, (r) => {
      eachLook(r, (l) => (l.headers[0].rows = [1, 1]));
    });
    failsWith(["headers-match"], /the header of "ls" shows failed, the command succeeded/, (r) => {
      eachLook(r, (l) => (l.headers[0].state = "failed"));
    });
    failsWith(["headers-match"], /finished blocks with rows in the terminal are \["ls -l"\], expected \["ls"\]/, (r) => {
      eachLook(r, (l) => (l.state.blocks[0].commandText = "ls -l"));
    });
    failsWith(["headers-match"], /the scenario lists 2 commands, the recording ran 1/, (_r, s) => s.expect.commands.push("pwd"));
  });

  test("headers-match: a label may be cut where a command is long, and has to say so", () => {
    const long = `echo ${Array.from({ length: 40 }, (_, index) => `w${index}`).join(" ")}`;
    const ran = (label: string) => (r: Loose, s: Loose) => {
      s.expect.commands = [long];
      eachLook(r, (l) => {
        l.state.blocks[0].commandText = long;
        l.headers[0].label = label;
      });
    };
    for (const label of [long, `${long.slice(0, 120)}\u2026`]) {
      assert.deepEqual(verdictAfter(["headers-match"], ran(label)), { verdict: "PASS", reasons: [] });
    }
    // Cut without a word, cut where there was room, or the start of another text.
    for (const label of [long.slice(0, 120), `${long.slice(0, 40)}\u2026`, `sudo ${long.slice(0, 120)}\u2026`, "\u2026", ""]) {
      failsWith(["headers-match"], /headers on screen are \[/, ran(label));
    }
    failsWith(["headers-match"], /headers on screen are \["l\u2026"\], the commands on screen are \["ls"\]/, (r) => eachLook(r, (l) => (l.headers[0].label = "l\u2026")));
  });

  test("tui-owns-screen: chrome or the input box over a full-screen program", () => {
    const fullScreen = (l: Loose): void => {
      l.state.alternate = true;
      l.headers = [];
      l.blanks = [];
      l.box = { present: false };
    };
    assert.equal(verdictAfter(["tui-owns-screen"], (r) => fullScreen(r.snaps[0])).verdict, "PASS");
    failsWith(["tui-owns-screen"], /block chrome over a full-screen program: \{"headers":1,"blanks":0,"groups":0\}/, (r) => {
      fullScreen(r.snaps[0]);
      r.snaps[0].headers = [{ shown: true, rows: [0, 0], alpha: 1, state: "active", label: null }];
    });
    failsWith(["tui-owns-screen"], /the input box is shown over a full-screen program/, (r) => {
      fullScreen(r.snaps[0]);
      r.snaps[0].box = { present: true, shown: true, value: "", readOnly: false };
    });
    failsWith(["tui-owns-screen"], /no look was taken while a full-screen program owned the screen/, () => {});
  });

  test("audit: the block model disagrees with the recording", () => {
    failsWith(["audit-end"], /end: 2 block phases were still queued/, (r) => (r.snaps[1].state.model.pending = 2));
    failsWith(["audit-end"], /block "ls" starts on line 1, where the recording has no prompt/, (r) => {
      r.snaps[1].state.blocks[0].promptLine = 1;
    });
    failsWith(["audit-end"], /the command on line 0 ended in the recording and has no finished block/, (r) => {
      r.snaps[1].state.blocks.shift();
    });
    failsWith(["audit-end"], /the block model says a command is running, the recording says it is not/, (r) => {
      r.snaps[1].state.running = true;
    });
    // A page that saw no mark, and a model without a block, agree on nothing.
    for (const check of ["audit-mid", "audit-end"]) {
      failsWith([check], /no look shows a prompt of the recording or a block of the model/, (r) =>
        eachLook(r, (l) => {
          l.prompts = [];
          l.state.blocks = [];
        }),
      );
    }
    // audit-mid looks at the looks before the end, audit-end at the last one.
    failsWith(["audit-mid"], /after ls: 1 block phases were still queued/, (r) => (r.snaps[0].state.model.pending = 1));
    assert.equal(verdictAfter(["audit-end"], (r) => (r.snaps[0].state.model.pending = 1)).verdict, "PASS");
  });

  test("screen-text: a named row, a text that must be there, a text that must not", () => {
    const wants = (items: Loose[]) => (_r: Loose, s: Loose) => (s.expect.screen = items);
    assert.equal(
      verdictAfter(["screen-text"], wants([{ snap: "after ls", row: 1, text: "file" }, { snap: "end", includes: "% ls" }, { snap: "end", excludes: "secret" }])).verdict,
      "PASS",
    );
    failsWith(["screen-text"], /after ls: row 1 is "file", expected "files"/, wants([{ snap: "after ls", row: 1, text: "files" }]));
    failsWith(["screen-text"], /end: no row holds "total 0"/, wants([{ snap: "end", includes: "total 0" }]));
    failsWith(["screen-text"], /end: row 1 holds "file": "file"/, wants([{ snap: "end", excludes: "file" }]));
    failsWith(["screen-text"], /no look named "after pwd"/, wants([{ snap: "after pwd", row: 0, text: "" }]));
    failsWith(["screen-text"], /names no "expect.screen" rows/, () => {});
    // An item that asks nothing the check knows must not read as fulfilled.
    failsWith(["screen-text"], /unknown field "contains"/, wants([{ snap: "end", contains: "nothing like this" }]));
    failsWith(["screen-text"], /"row" must be a whole number and "text" a string/, wants([{ snap: "end", row: "1", text: "wrong" }]));
    failsWith(["screen-text"], /"row" and "text" belong together/, wants([{ snap: "end", row: 1 }]));
    failsWith(["screen-text"], /"includes" must be a text/, wants([{ snap: "end", includes: "" }]));
    failsWith(["screen-text"], /asks nothing of the screen/, wants([{ snap: "end" }]));
  });

  test("screen-text: rows of the whole terminal, also above the screen", () => {
    const wants = (item: Loose, all?: string[]) => (r: Loose, s: Loose) => {
      s.expect.screen = [{ snap: "end", ...item }];
      r.snaps[1].all = all;
    };
    const rows = ["% seq 3", "row 1", "row 2", "row 3", "% ls", "file"];
    assert.equal(verdictAfter(["screen-text"], wants({ nowhere: "page" }, rows)).verdict, "PASS");
    failsWith(["screen-text"], /end: 3 rows of the whole terminal hold "row": "row 1"/, wants({ nowhere: "row" }, rows));
    failsWith(["screen-text"], /end: nothing is known of the rows above the screen/, wants({ nowhere: "page" }));
    assert.equal(verdictAfter(["screen-text"], wants({ counts: [1, 3, "row #"] }, rows)).verdict, "PASS");
    failsWith(["screen-text"], /end: "% ls" stands where "row 4" has to/, wants({ counts: [1, 4, "row #"] }, rows));
    failsWith(["screen-text"], /end: the row "row 2" is not there once/, wants({ counts: [1, 3, "row #"] }, [...rows, "row 2"]));
    failsWith(["screen-text"], /"counts" must be \[first number, last number, a row with # for the number\]/, wants({ counts: [1, 3, "row"] }, rows));
  });

  test("screen-text: the finished commands, each with the rows from its own down to the end of its output", () => {
    const rows = ["% seq 2", "row 1", "row 2", "% true", "% ls", "file", "% "];
    const blocks = () => [
      { kind: "ok", commandText: "seq 2", promptLine: 0, endLine: 2 },
      { kind: "ok", commandText: "true", promptLine: 3, endLine: 3 },
      { kind: "ok", commandText: "gone", promptLine: -100000, endLine: -100000 },
      { kind: "failed", commandText: "ls", promptLine: 4, endLine: 5 },
      { kind: "active", commandText: "", promptLine: 6, endLine: 6 },
    ];
    const wants = (commands: unknown, change?: (all: Loose[]) => void) => (r: Loose, s: Loose) => {
      s.expect.screen = [{ snap: "end", commands }];
      r.snaps[1].all = rows;
      r.snaps[1].state.blocks = blocks();
      change?.(r.snaps[1].state.blocks);
    };
    const right = [["seq 2", "row 2"], ["true", null], ["ls", "file"]];
    assert.equal(verdictAfter(["screen-text"], wants(right)).verdict, "PASS");
    failsWith(["screen-text"], /the commands are .*\["ls",null\]/, wants(right, (all) => (all[3].endLine = 4)));
    failsWith(["screen-text"], /\["true","it stands on \\"row 2\\""\]/, wants(right, (all) => (all[1].promptLine = 2)));
    failsWith(["screen-text"], /the commands are .* expected \[\["ls","file"\]\]/, wants([["ls", "file"]]));
    for (const wrong of ["ls", [["ls"]], [["", null]], [["ls", 1]]]) {
      failsWith(["screen-text"], /"commands" must list \[command, the last row of its output or null\]/, wants(wrong));
    }
  });

  test("screen-text: the headers of a look are the commands it names, on their rows, and no others", () => {
    const wants =
      (headers: unknown, change?: (header: Loose) => void) =>
      (r: Loose, s: Loose): void => {
        s.expect.screen = [{ snap: "end", headers }];
        if (change) change(r.snaps[1].headers[0]);
      };
    assert.equal(verdictAfter(["screen-text"], wants([[0, 0, "ls"]])).verdict, "PASS");
    failsWith(["screen-text"], /end: the headers are \[\[0,0,"ls"\]\], expected \[\]/, wants([]));
    failsWith(["screen-text"], /the headers are .* expected \[\[1,1,"ls"\]\]/, wants([[1, 1, "ls"]]));
    failsWith(["screen-text"], /the headers are .* expected \[\[0,0,"pwd"\]\]/, wants([[0, 0, "pwd"]]));
    // One that is not shown, or that the row shows through, is none.
    failsWith(["screen-text"], /the headers are \[\]/, wants([[0, 0, "ls"]], (header) => (header.shown = false)));
    failsWith(["screen-text"], /the headers are \[\]/, wants([[0, 0, "ls"]], (header) => (header.alpha = 0.5)));
    for (const wrong of ["ls", [[0, "ls"]], [["0", 0, "ls"]], [[0, 0, ""]]]) {
      failsWith(["screen-text"], /"headers" must list \[first row, last row, command\]/, wants(wrong));
    }
  });
});

test("box-mirror: at a named look the box has come to rest on the line, and so has what it reads", () => {
  const typed = (value: string, mirror: string | null) => (r: Loose, s: Loose) => {
    s.steps[3].box = "ls";
    r.steps[3].box = "ls";
    eachLook(r, (l) => {
      l.box.value = value;
      l.state.mirror = mirror;
    });
  };
  assert.equal(verdictAfter(["box-mirror"], typed("ls", "ls")).verdict, "PASS");
  assert.equal(verdictAfter(["box-mirror"], typed("ls", null)).verdict, "PASS", "nothing is read from this terminal");
  failsWith(["box-mirror"], /after ls: the input box came to rest on "s", typed "ls"/, typed("s", null));
  failsWith(["box-mirror"], /after ls: the line read from the terminal is "s", typed "ls"/, typed("ls", "s"));
});

describe("what a page is asked besides its keys", () => {
  const pasted = (record: Loose, asks = true) => (r: Loose, s: Loose) => {
    s.steps[3] = { label: "paste", key: null, paste: "one\ntwo", asks, sent: b64("one\rtwo"), box: null };
    r.steps[3] = { step: 3, label: "paste", sent: b64("one\rtwo"), sentUnasked: "", ...record };
  };
  const question = { asked: true, question: "Paste 2 lines? 1 one 2 two" };

  test("paste-asks", () => {
    assert.equal(verdictAfter(["paste-asks"], pasted(question)).verdict, "PASS");
    assert.equal(verdictAfter(["paste-asks"], pasted({ asked: false }, false)).verdict, "PASS");
    failsWith(["paste-asks"], /did not ask before it pasted, it has to/, pasted({ asked: false }));
    failsWith(["paste-asks"], /the app asked "Paste 2 lines\? 1 one 2 two" before it pasted, it need not/, pasted(question, false));
    failsWith(["paste-asks"], /"one" went to the shell before the question was answered/, pasted({ ...question, sentUnasked: b64("one") }));
    failsWith(["paste-asks"], /the question does not show the line "two"/, pasted({ asked: true, question: "Paste one?" }));
    failsWith(["paste-asks"], /the scenario pastes nothing/, () => {});
    failsWith(["keys-sent"], /the UI sent "one" to the shell/, pasted({ ...question, sent: b64("one") }));
  });

  test("answers-keys", () => {
    const flooded = (answers: Loose[]) => (r: Loose, s: Loose) => {
      s.steps[3].flood = 10;
      r.steps[3].answers = answers;
    };
    const prompt = { ms: 12, sent: b64("\x03") };
    assert.equal(verdictAfter(["answers-keys"], flooded([prompt, prompt])).verdict, "PASS");
    failsWith(["answers-keys"], /a key took 400 ms to reach the shell, 250 ms is the limit/, flooded([prompt, { ...prompt, ms: 400 }]));
    failsWith(["answers-keys"], /1 of 2 presses of Ctrl\+C sent ""/, flooded([prompt, { ms: 1, sent: "" }]));
    failsWith(["answers-keys"], /no key was pressed during a flood/, flooded([]));
  });

  test("a replay at another width than the recording's is an ERROR", () => {
    const narrow = verdictAfter(EVERYDAY, (r, s) => {
      s.cols = 100;
      s.steps[2].resize = [60, 20];
      eachLook(r, (l) => (l.state.cols = 100));
    });
    assert.equal(narrow.verdict, "ERROR");
    assert.match(narrow.reasons[0], /the terminal had 100 columns at "after ls", the recording 60/);
  });
});

test("headers-match: the directory and the branch beside a command are the ones its shell reported", () => {
  const says = (meta: string) => (r: Loose) => eachLook(r, (l) => (l.headers[0].meta = meta));
  failsWith(["headers-match"], /says "~ \u00b7 main", the command ran in \/home\/rig\/proj/, says("~ \u00b7 main"));
  failsWith(["headers-match"], /says "~\/proj \u00b7 0s", the command ran on the branch main/, says("~/proj \u00b7 0s"));
  failsWith(["headers-match"], /does not say in which directory "ls" ran/, (_r, s) => s.events.shift());
  failsWith(["headers-match"], /the command ran outside a repository/, (_r, s) => {
    // The repository was made by the command: its header may not name a branch.
    s.events = [...place("/home/rig/proj", null), s.events[2], ...place("/home/rig/proj", "main")];
  });
  // A long path shows its end.
  const long = "/home/rig/a-directory-with-a-long-name/inside/another-one";
  const deep = (meta: string) =>
    verdictAfter(["headers-match"], (r, s) => {
      s.events[0].event.path = long;
      says(meta)(r);
    }).verdict;
  assert.equal(deep("\u2026/inside/another-one \u00b7 main"), "PASS");
  assert.equal(deep("\u2026/inside \u00b7 main"), "FAIL");
  // tmux names the directory of a tab that has come back, and no branch.
  const back = (meta: string) => (r: Loose) =>
    eachLook(r, (l) => {
      l.headers[0].meta = meta;
      l.prompts[0].startless = true;
    });
  assert.equal(verdictAfter(["headers-match"], back("~/proj \u00b7 0s")).verdict, "PASS");
  failsWith(["headers-match"], /the command ran in \/home\/rig\/proj/, back("0s"));
});

describe("a recording whose marks are not signed", () => {
  /** The same session, as the shell of an older version marks it and as the UI
   * has to show it: nothing replaced, nothing named, how the command ended. */
  const unsigned = (r: Loose, s: Loose): void => {
    s.steps[0].out = b64("\x1b]133;A\x07");
    eachLook(r, (l) => {
      l.state.cols = 40;
      l.state.blocks[0].commandText = "";
      l.headers = [];
      l.blanks = [];
      l.rails = [{ shown: true, rows: [0, 1], alpha: 0, state: "ok" }];
      l.tags = [];
    });
  };
  const changed = (change: (r: Loose, s: Loose) => void) => (r: Loose, s: Loose) => {
    unsigned(r, s);
    change(r, s);
  };

  test("passes every everyday check with its rows as the shell drew them", () => {
    assert.deepEqual(verdictAfter(EVERYDAY, unsigned), { verdict: "PASS", reasons: [] });
    // A key that the recording does not carry is no signature.
    assert.equal(verdictAfter(EVERYDAY, changed((_r, s) => (s.steps[0].out = b64("\x1b]133;A;k=0001\x07")))).verdict, "PASS");
    assert.equal(verdictAfter(EVERYDAY, changed((_r, s) => delete s.steps[0].out)).verdict, "PASS");
  });

  test("a header, a blank or a group over any of its rows fails", () => {
    for (const check of ["no-raw-prompt", "no-output-cover", "cursor-row"]) {
      for (const kind of ["headers", "blanks", "groups"]) {
        failsWith([check], /rows 0-0 are replaced on the word of marks that are not signed/, changed((r) => {
          eachLook(r, (l) => (l[kind] = [{ shown: true, rows: [0, 0], alpha: 1, state: "ok", label: "ls" }]));
        }));
      }
      failsWith([check], /no look was taken at the normal screen/, changed((r) => eachLook(r, (l) => (l.state.alternate = true))));
    }
  });

  test("a command that is offered to run again fails", () => {
    failsWith(["headers-match"], /1 commands can be run again/, changed((r) => eachLook(r, (l) => (l.state.blocks[0].rerun = true))));
  });

  test("a block that names a command fails", () => {
    failsWith(["headers-match"], /finished blocks with rows in the terminal are \["ls"\], expected \[""\]/, changed((r) => {
      eachLook(r, (l) => (l.state.blocks[0].commandText = "ls"));
    }));
  });

  test("a rail that is missing, misplaced or in the wrong state fails", () => {
    const rail = (change: (rail: Loose) => void) => changed((r) => eachLook(r, (l) => change(l.rails[0])));
    failsWith(["headers-match"], /0 rails are on screen, \["ls"\] ran there/, changed((r) => eachLook(r, (l) => (l.rails = []))));
    failsWith(["headers-match"], /0 rails are on screen/, rail((it) => (it.shown = false)));
    failsWith(["headers-match"], /the rail of "ls" is on rows 1-1, its prompt and command are on rows 0-0, the next prompt on row 2/, rail((it) => (it.rows = [1, 1])));
    failsWith(["headers-match"], /the rail of "ls" is on rows 0-2, .* the next prompt on row 2/, rail((it) => (it.rows = [0, 2])));
    failsWith(["headers-match"], /the rail of "ls" shows failed, the command succeeded/, rail((it) => (it.state = "failed")));
  });

  test("a failed command says its exit status where its row has room", () => {
    const failed = (tags: Loose[]) => changed((r) => {
      eachLook(r, (l) => {
        l.prompts[0].exit = 3;
        l.state.blocks[0].exitCode = 3;
        l.rails[0].state = "failed";
        l.tags = tags;
      });
    });
    const tag = (label: string, row = 0) => ({ shown: true, rows: [row, row], alpha: 0, label });
    assert.deepEqual(verdictAfter(EVERYDAY, failed([tag("exit 3")])), { verdict: "PASS", reasons: [] });
    failsWith(["headers-match"], /the exit status beside "ls" reads null, the command ended with 3/, failed([]));
    failsWith(["headers-match"], /the exit status beside "ls" reads "exit 1", the command ended with 3/, failed([tag("exit 1")]));
    failsWith(["headers-match"], /the exit status beside "ls" reads null/, failed([tag("exit 3", 1)]));
    // A command that fills its row has no room for it; its rail says it failed.
    assert.equal(verdictAfter(EVERYDAY, changed((r, s) => {
      failed([])(r, s);
      eachLook(r, (l) => (l.state.cols = 20));
    })).verdict, "PASS");
  });

  test("a rail beside a full-screen program fails", () => {
    failsWith(["tui-owns-screen"], /1 rails beside a full-screen program/, changed((r) => {
      r.snaps[0].state.alternate = true;
      r.snaps[0].box = { present: false };
    }));
  });
});

describe("where the prompts are", () => {
  test("a block whose rows were erased is not counted, and \"expect.blocks\" names what is left", () => {
    const cleared = (r: Loose, s: Loose): void => {
      s.expect.commands = ["clear", "ls"];
      s.events.push(s.events[2]);
      s.expect.blocks = ["ls"];
      eachLook(r, (l) => {
        l.state.blocks.unshift({ kind: "ok", commandText: "clear", promptLine: -100000, endLine: -100000, exitCode: 0 });
        l.prompts.unshift({ a: null, b: null, col: null, c: null, d: 0, ran: true, ended: true, exit: 0 });
      });
    };
    assert.deepEqual(verdictAfter(EVERYDAY, cleared), { verdict: "PASS", reasons: [] });
    failsWith(["headers-match"], /finished blocks with rows in the terminal are \["ls"\], expected \["clear","ls"\]/, (r, s) => {
      cleared(r, s);
      delete s.expect.blocks;
    });
  });

  test("a prompt whose row a later prompt has taken (a multiplexer repainting in place) is gone", () => {
    const repainted = (r: Loose, s: Loose): void => {
      s.expect.commands = ["echo one", "ls"];
      s.events.push(s.events[2]);
      s.expect.blocks = ["ls"];
      eachLook(r, (l) => l.prompts.unshift({ a: 0, b: 0, col: 0, c: 1, d: null, ran: true, ended: true, exit: 0 }));
    };
    assert.deepEqual(verdictAfter(EVERYDAY, repainted), { verdict: "PASS", reasons: [] });
  });

  test("a prompt of two rows: its header may sit on either, and on the command's row once the shell marks it", () => {
    const twoRows = (r: Loose): void => {
      eachLook(r, (l) => {
        l.state.screen = ["~/proj", "% ls", "file", "~/proj", "% ", ""];
        l.state.cursorY = 4;
        l.state.blocks = [
          { kind: "ok", commandText: "ls", promptLine: 1, endLine: 3, exitCode: 0 },
          { kind: "active", commandText: "", promptLine: 4, endLine: 4, exitCode: null },
        ];
        l.headers = [
          { shown: true, rows: [1, 1], alpha: 1, state: "ok", label: "ls", meta: "~/proj \u00b7 main" },
        ];
        l.blanks = [{ shown: true, rows: [0, 0], alpha: 1 }, { shown: true, rows: [3, 4], alpha: 1 }];
        l.prompts = [
          { a: 0, b: 0, col: 0, c: 2, d: 3, ran: true, ended: true, exit: 0 },
          { a: 3, b: 3, col: 0, c: null, d: null, ran: false, ended: false, exit: null },
        ];
      });
    };
    assert.deepEqual(verdictAfter(EVERYDAY, twoRows), { verdict: "PASS", reasons: [] });
    // The first row of the prompt is a prompt row too: left bare, it is raw prompt text.
    failsWith(["no-raw-prompt"], /prompt row 0 is not covered: "~\/proj"/, (r) => {
      twoRows(r);
      eachLook(r, (l) => l.blanks.shift());
    });
    // With its end marked on the second row, the first row is the prompt's own:
    // it stays readable over a command, whose header then leaves out the place,
    // and is quiet while the box has the line.
    const twoRowsMarked = (r: Loose): void => {
      twoRows(r);
      eachLook(r, (l) => {
        for (const prompt of l.prompts) {
          prompt.b = (prompt.a ?? 0) + 1;
          prompt.col = 2;
        }
        l.headers[0].meta = "0s";
        l.blanks.shift();
      });
    };
    assert.deepEqual(verdictAfter(EVERYDAY, twoRowsMarked), { verdict: "PASS", reasons: [] });
    failsWith(["no-output-cover"], /row 0 belongs to the prompt, above its command, but is covered: "~\/proj"/, (r) => {
      twoRowsMarked(r);
      eachLook(r, (l) => l.blanks.push({ shown: true, rows: [0, 0], alpha: 1 }));
    });
    failsWith(["headers-match"], /and the prompt above it says where the command ran/, (r) => {
      twoRowsMarked(r);
      eachLook(r, (l) => (l.headers[0].meta = "~/proj \u00b7 main"));
    });
    failsWith(["no-raw-prompt"], /prompt row 1 is not covered: "% ls"/, (r) => {
      twoRowsMarked(r);
      eachLook(r, (l) => (l.headers = l.headers.slice(1)));
    });
    // With the end of the prompt marked on the second row, a header on the first is on the wrong row.
    failsWith(["headers-match"], /the header of "ls" is on rows 0-0, its command starts on row 1/, (r) => {
      twoRows(r);
      eachLook(r, (l) => {
        l.prompts[0].b = 1;
        l.prompts[0].col = 2;
        l.headers[0].rows = [0, 0];
        l.blanks = [];
      });
    });
  });
});
