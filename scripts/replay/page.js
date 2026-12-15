// Replays one scenario into the mock UI and reports what the page showed.
//
// This file is the body of an async function with one parameter, `arg`: a JSON
// string {"scenario": {...}, "options": {...}}. A browser engine driver
// (scripts/replay/run.mjs) evaluates it inside the page and reads the JSON
// string it returns. It only collects facts; scripts/replay/checks.mjs judges
// them, so a check never depends on which engine ran it.
//
// What it does: opens a session on the first host card, then for each step
// presses the step's key in the input box and feeds the bytes the real shell
// wrote at that point. It never sleeps for a fixed time: every wait is for a
// condition and has a limit.

const input = JSON.parse(arg);
const scenario = input.scenario;
// `still` has to outlast the calm after which the terminal fills rows it does
// not have (missingRows.ts, CALM_MS 300). A look taken while tmux may still be
// handing a pager's screen back waits longer (`snapStill`). That hand-back asks
// whose screen it is (LOOK_MS 100), may wait out the gap between questions
// (PAUSE_MS 1000), and the block chrome waits a second before it treats a
// full-screen program as gone (TAKES_MS). 420 ms, and even 1.5 s, ends inside
// that gap: on the CI Mac, pager-tmux-bash in WebKit and pager-tmux-zsh in
// Chrome were both judged while "sheet 1" was still on screen. The checks are
// the same. The look is taken after the rows have been put back.
const limits = {
  ready: 20000,
  parse: 4000,
  box: 1500,
  quiet: 3000,
  still: 420,
  // CALM + LOOK + PAUSE + TAKES, and a margin for a busy runner.
  snapStill: 4000,
  snapQuiet: 15000,
  flood: 60000,
  ...(input.options || {}),
};

const report = {
  name: scenario.name,
  userAgent: navigator.userAgent,
  env: {},
  term: null,
  steps: [],
  snaps: [],
  // What the UI sent to the shell with no key pressed, and what it wrote into
  // the terminal by itself.
  stray: [],
  drawn: [],
  error: null,
  // Set with `error` when the replay broke off because the page was not painted.
  starved: false,
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
// A page that is not being painted gets no frames; never wait on a frame alone.
const beat = () => Promise.race([frame(), pause(60)]);

async function framesIn(ms) {
  let frames = 0;
  let counting = true;
  const count = () => {
    if (!counting) return;
    frames += 1;
    requestAnimationFrame(count);
  };
  requestAnimationFrame(count);
  await pause(ms);
  counting = false;
  return frames;
}

async function until(what, read, limit) {
  const start = performance.now();
  for (;;) {
    const value = read();
    if (value) return value;
    if (performance.now() - start > limit) {
      throw new Error(`waited ${limit} ms for ${what}`);
    }
    await beat();
  }
}

const bytesOf = (data) => {
  if (typeof data === "string") return unescape(encodeURIComponent(data));
  let text = "";
  for (let i = 0; i < data.length; i += 1) text += String.fromCharCode(data[i]);
  return text;
};

/**
 * What the UI sends to the shell, from the mock backend's own record of it.
 *
 * The mock backend has no shell: left to itself it writes typed bytes back to
 * the terminal as if echoed, and a prompt of its own after a line end. A
 * replay brings the real shell's echo with it, so the mock keeps the record
 * and stays silent.
 *
 * The record is read from its beginning: a tab that nobody has typed in yet
 * has sent nothing.
 */
function watchShellInput(sessionId) {
  const writes = window.__tethraPtyWrites;
  const answerInput = window.__tethraAnswerInput;
  if (typeof writes !== "function" || typeof answerInput !== "function") {
    throw new Error("the page keeps no record of what is sent to the shell: not a mock UI");
  }
  answerInput(false);
  let seen = 0;
  /** What was sent since the last call, one string of bytes per write. */
  return () => {
    const all = writes();
    const fresh = all.slice(seen);
    seen = all.length;
    return fresh.filter((sent) => sent.sessionId === sessionId && sent.data !== "").map((sent) => atob(sent.data));
  };
}

/**
 * Writes the shell's bytes to the terminal, and notes everything else that is
 * written there: with the mock backend silent, that is the UI's own doing.
 */
function watchTerminalWrites(term, feed) {
  const write = term.write.bind(term);
  let feeding = false;
  term.write = (data, done) => {
    const text = bytesOf(data);
    if (!feeding && text.length > 0) report.drawn.push(text.slice(0, 160));
    return write(data, done);
  };
  return (bytes) => {
    feeding = true;
    try {
      feed(bytes);
    } finally {
      feeding = false;
    }
  };
}

/** Where the shell's marks landed, read by this script's own handler: the
 * reference the block chrome is compared with. */
function watchMarks(term, prompts) {
  // What runs in a tab that has come back ends in its new terminal.
  let current = prompts[prompts.length - 1] ?? null;
  const here = () => term.registerMarker(0) || null;
  term.parser.registerOscHandler(133, (data) => {
    const kind = data.charAt(0);
    if (kind === "A") {
      current = { a: here(), b: null, col: null, c: null, d: null, ran: false, ended: false, exit: null };
      prompts.push(current);
    } else if (kind === "B" && current) {
      // Where a tab has come back the prompt is drawn again without its start:
      // it begins on the row it ends on.
      if (!current.a || current.startless) {
        current.startless = true;
        current.a = here();
      }
      current.b = here();
      current.col = term.buffer.active.cursorX;
    } else if (kind === "C" && current) {
      current.c = here();
      current.ran = true;
    } else if (kind === "D" && current && current.ran && !current.ended) {
      current.d = here();
      current.ended = true;
      const code = Number.parseInt(data.slice(2), 10);
      current.exit = Number.isNaN(code) ? null : code;
    }
    return false;
  });
}

const lineOf = (marker) => (marker && !marker.isDisposed ? marker.line : null);

function alphaOf(color) {
  if (!color || color === "transparent") return 0;
  const slash = color.match(/\/\s*([0-9.]+)(%?)\s*\)/);
  if (slash) return slash[2] ? Number(slash[1]) / 100 : Number(slash[1]);
  const rgba = color.match(/^rgba\(([^)]*)\)/);
  if (rgba) {
    const parts = rgba[1].split(",");
    return parts.length === 4 ? Number(parts[3]) : 1;
  }
  return 1;
}

/** How much of what lies under an element its background hides, from 0 to 1:
 * the background's own alpha, thinned by the opacity of everything it is in. */
function coverOf(element) {
  let cover = alphaOf(getComputedStyle(element).backgroundColor);
  for (let at = element; at && cover > 0; at = at.parentElement) cover *= Number(getComputedStyle(at).opacity);
  return cover;
}

function keyCode(key) {
  if (key.length === 1) {
    if (/[a-z]/i.test(key)) return `Key${key.toUpperCase()}`;
    if (/[0-9]/.test(key)) return `Digit${key}`;
    if (key === " ") return "Space";
    return "";
  }
  return key;
}

try {
  window.__tethraSkipFixture = true;
  report.env.visibleAtStart = document.visibilityState;
  // A new window, WebKit's in particular, delivers a few frames and then the
  // usual rate. A first second of two or three frames is that start, not a
  // page that has stopped. The count is a full second once the clock is
  // actually running (8 frames, the same floor the judge uses). A clock that
  // never gets there is counted as it is.
  const clock = performance.now();
  let counted = 0;
  while (performance.now() - clock < 5000) {
    counted = await framesIn(1000);
    if (counted >= 8) break;
  }
  report.env.framesAtStart = counted;

  const hooks = await until("the replay hooks of the page", () => window.__tethraReplay, limits.ready);
  const sel = window.__tethraSelectors;
  const feed = window.__tethraFeedB64;
  if (!sel || typeof feed !== "function") throw new Error("the page offers no selectors or no feed hook: not a mock UI");

  // A shell of this Mac is recorded for a local tab, any other for a tab on a
  // host: the app treats what is pasted into them differently.
  const local = scenario.via === "direct";
  const card = await until("a host card", () => document.querySelector(sel.hostCard), limits.ready);
  if (local) (await until("the button for a local terminal", () => document.querySelector(sel.localTerminal), limits.ready)).click();
  else card.click();
  let sessionId = await until("a session", () => hooks.sessions()[0], limits.ready);
  let term = await until("the terminal of the session", () => hooks.terminal(sessionId), limits.ready);
  hooks.atHome(sessionId, scenario.home);
  await until("the terminal on screen", () => document.querySelector(sel.xtermScreen), limits.ready);
  await until("the input box", () => document.querySelector(sel.promptInput), limits.ready);
  if (local) {
    // The mock backend greets in a local tab; the recording has its own start.
    await until("the mock backend's greeting", () => term.buffer.active.cursorX > 0, limits.ready);
    term.reset();
    window.__tethraFeedInto(sessionId);
  }
  await until("the mock backend's session", () => window.__tethraLastSession && window.__tethraLastSession() === sessionId, limits.ready);

  // The terminal is fitted to its place more than once while the session
  // view settles; its size counts once it has stopped changing.
  let size = "";
  let sizeSince = performance.now();
  await until(
    "the terminal to keep one size",
    () => {
      const now = `${term.cols}x${term.rows}`;
      if (now !== size) {
        size = now;
        sizeSince = performance.now();
      }
      return performance.now() - sizeSince >= limits.still;
    },
    limits.ready,
  );
  const natural = { cols: term.cols, rows: term.rows };
  // The app fits the terminal to its pane, and fits it again when the pane
  // changes: a full-screen program hides the input box and gets its rows for a
  // time. A recording made at another size than the pane has is replayed at its
  // own: whatever the app sets is moved by the difference, so the terminal
  // grows and shrinks as it does in the app and comes back to the size the
  // bytes were drawn for. The end of the replay checks that it did.
  // tmux draws the whole screen again for every size it is told, and a
  // recording holds only what it drew for one: there the rows stay as many.
  const recorded = { cols: scenario.cols, rows: scenario.rows };
  const holdSize = (terminal) => {
    const setSize = terminal.resize.bind(terminal);
    terminal.resize = (cols, asked) => {
      const rows = scenario.via === "tmux" ? natural.rows : asked;
      setSize(Math.max(2, cols - natural.cols + recorded.cols), Math.max(1, rows - natural.rows + recorded.rows));
      // Who fits the terminal clears the picture first and counts on the new size
      // to draw it again; moved, the size may be the one the terminal has.
      terminal.refresh(0, terminal.rows - 1);
    };
    terminal.resize(natural.cols, natural.rows);
  };
  holdSize(term);
  report.term = { natural, cols: term.cols, rows: term.rows };

  let sentToShell = watchShellInput(sessionId);
  let feedShellOutput = watchTerminalWrites(term, feed);
  // The prompts of the whole recording. Those of a terminal that is gone have
  // no place any more.
  const prompts = [];
  watchMarks(term, prompts);

  /** The connection is lost; the app opens the tab again, with a session and a
   * terminal of their own, and asks the host what its tmux pane is doing. */
  async function comeBack(step) {
    const lost = sessionId;
    const last = prompts[prompts.length - 1];
    const runs = Boolean(last && last.ran && !last.ended);
    report.stray.push(...sentToShell());
    window.__tethraEndSession(lost, { kind: "lost" });
    sessionId = await until(
      "the tab to come back",
      () => hooks.sessions().find((id) => id !== lost && hooks.terminal(id) && window.__tethraLastSession() === id),
      limits.ready,
    );
    window.__tethraSetPaneState(sessionId, {
      state: runs ? "running" : "prompt",
      command: scenario.shell,
      cwd: step.cwd,
      shellMarks: true,
      size: [recorded.cols, recorded.rows],
    });
    for (const prompt of prompts) prompt.a = prompt.b = prompt.c = prompt.d = null;
    term = hooks.terminal(sessionId);
    hooks.atHome(sessionId, scenario.home);
    holdSize(term);
    sentToShell = watchShellInput(sessionId);
    feedShellOutput = watchTerminalWrites(term, feed);
    watchMarks(term, prompts);
  }
  /** The app has the shell draw its prompt again, for one row less. The
   * recorded answer is what the shell said then. */
  const promptIsAskedFor = () =>
    until(
      "the app to ask where the prompt ends",
      () => window.__tethraSizesSent(sessionId).some(([cols, rows]) => cols === recorded.cols && rows === recorded.rows - 1),
      limits.ready,
    );
  // Resolves when xterm has parsed everything written before this call.
  const parsed = (what, limit = limits.parse) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${what}: the terminal did not finish parsing within ${limit} ms`)),
        limit,
      );
      term.write("", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  const box = () => document.querySelector(sel.promptInput);

  const describe = (element, screen, cell) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const shown = style.display !== "none" && style.visibility !== "hidden" && rect.height > 0 && rect.width > 0;
    // The rows whose middle the element covers.
    const first = Math.ceil((rect.top - screen.top) / cell - 0.5 - 0.02);
    const last = Math.ceil((rect.bottom - screen.top) / cell - 0.5 - 0.02) - 1;
    return { shown, rows: [first, last], alpha: coverOf(element) };
  };

  function snapshot(label, step, kind) {
    const state = hooks.state(sessionId);
    const screenElement = document.querySelector(sel.xtermScreen);
    const screen = screenElement.getBoundingClientRect();
    const cell = screen.height / term.rows;
    const headers = [...document.querySelectorAll(sel.blockHeader)].map((element) => {
      const mark = element.querySelector(sel.blockHeaderMark);
      const command = element.querySelector(sel.blockHeaderCommand);
      const meta = element.querySelector(sel.blockHeaderMeta);
      let stateName = null;
      if (mark) {
        if (mark.classList.contains(sel.markActiveClass)) stateName = "active";
        else if (mark.classList.contains(sel.markFailedClass)) stateName = "failed";
        else if (mark.classList.contains(sel.markOkClass)) stateName = "ok";
      }
      return {
        ...describe(element, screen, cell),
        state: stateName,
        label: command ? command.textContent : null,
        // Directory, branch, time: each stands in a column of its own.
        meta: meta
          ? [...meta.querySelectorAll("*")]
              .filter((part) => part.childElementCount === 0 && part.textContent !== "")
              .map((part) => part.textContent)
              .join(" ")
          : null,
      };
    });
    const blanks = [...document.querySelectorAll(sel.blockBlank)].map((element) => describe(element, screen, cell));
    const groups = [...document.querySelectorAll(sel.blockGroup)].map((element) => describe(element, screen, cell));
    const rails = [...document.querySelectorAll(sel.blockRail)].map((element) => {
      let stateName = null;
      if (element.classList.contains(sel.markFailedClass)) stateName = "failed";
      else if (element.classList.contains(sel.markOkClass)) stateName = "ok";
      return { ...describe(element, screen, cell), state: stateName };
    });
    const tags = [...document.querySelectorAll(sel.blockStatusTag)].map((element) => ({
      ...describe(element, screen, cell),
      label: element.textContent,
    }));
    // What the terminal's rows have to stand in: from its top to where the
    // prompt box begins, or to its own foot.
    const around = screenElement.closest(".xterm").getBoundingClientRect();
    const promptBody = box()?.closest(".tin-body")?.getBoundingClientRect();
    const foot = promptBody && promptBody.height > 0 ? Math.min(around.bottom, promptBody.top) : around.bottom;
    const stays = document.querySelector(".tethra-block-sticky")?.getBoundingClientRect();
    const input = box();
    let inputState = { present: false };
    if (input) {
      const rect = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      inputState = {
        present: true,
        shown: style.display !== "none" && style.visibility !== "hidden" && rect.height > 0,
        value: input.value,
        readOnly: input.readOnly,
      };
    }
    return {
      label,
      step,
      kind,
      state,
      cell: Math.round(cell * 100) / 100,
      /** Pixels from the first row up to the top of the window, and from below
       * the last one down to its foot. `pinned`: a header stands at that top. */
      place: {
        above: screen.top - around.top,
        below: foot - screen.bottom,
        pinned: stays !== undefined && stays.height > 0 && stays.top - around.top < 1,
      },
      headers,
      blanks,
      groups,
      rails,
      tags,
      box: inputState,
      prompts: prompts.map((p) => ({
        a: lineOf(p.a),
        b: lineOf(p.b),
        col: p.col,
        c: lineOf(p.c),
        d: lineOf(p.d),
        ran: p.ran,
        ended: p.ended,
        exit: p.exit,
        startless: Boolean(p.startless),
      })),
    };
  }

  // Everything the overlay and the input box show, as one string: equal
  // strings on consecutive looks mean nothing is still moving.
  const look = () => {
    const state = hooks.state(sessionId);
    const pending = state && state.model ? state.model.pending : 0;
    const root = document.querySelector(sel.overlayRoot);
    const input = box();
    // The overlay can sit still while the terminal is still taking the output
    // just fed to it. A look then shows the previous screen.
    const buffer = term.buffer.active;
    // The checks read the normal buffer's rows. Those can change after the
    // active buffer has sat still: a fill of rows the terminal did not have
    // lands there, and a look that ignores them is the previous screen.
    const rows = hooks.rows(sessionId);
    let rowsHash = rows.length;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      rowsHash = Math.imul(rowsHash, 33) + row.length;
      for (let c = 0; c < row.length; c += 1) rowsHash = Math.imul(rowsHash, 33) + row.charCodeAt(c);
      rowsHash |= 0;
    }
    return JSON.stringify([
      pending,
      root ? root.innerHTML.length : -1,
      root ? root.childElementCount : -1,
      input ? input.value : null,
      state ? state.blocks.length : -1,
      buffer.length,
      buffer.baseY,
      buffer.viewportY,
      buffer.cursorX,
      buffer.cursorY,
      rowsHash,
    ]);
  };

  /** Waits until queued block phases are applied and the page has stopped
   * changing for `still` ms and over two frames. The overlay follows the
   * terminal in an animation frame: time alone says nothing on a machine that
   * is too busy to give the page one. Reports whether the page came to rest
   * within the limit; breaks the replay off when the page was not painted in
   * all that time, because it shows an old picture from here on. */
  async function quiet(still, budget = limits.quiet) {
    const start = performance.now();
    let last = look();
    let since = performance.now();
    let frames = 0;
    let painted = 0;
    let waiting = true;
    const count = () => {
      frames += 1;
      painted += 1;
      if (waiting) requestAnimationFrame(count);
    };
    requestAnimationFrame(count);
    try {
      for (;;) {
        await beat();
        const now = performance.now();
        const current = look();
        if (current !== last) {
          last = current;
          since = now;
          frames = 0;
        }
        const state = hooks.state(sessionId);
        const pending = state && state.model && typeof state.model.pending === "number" ? state.model.pending : 0;
        if (pending === 0 && now - since >= still && frames >= 2) return true;
        if (now - start > budget) {
          if (painted >= 2) return false;
          report.starved = true;
          throw new Error(`the page was not being painted: ${painted} frames in ${budget} ms`);
        }
      }
    } finally {
      waiting = false;
    }
  }

  /**
   * Waits until the input box takes keys. While a command runs the box is
   * read-only and keys are the terminal's; it is given back a moment after the
   * command has ended, and on a busy machine that moment is long. Whoever
   * types into the box waits for it, and so does the replay. A box that stays
   * read-only although the shell is at its prompt is waited for once; what the
   * keys then do is for the checks to judge.
   */
  let readyLimit = limits.box;
  async function boxReady() {
    const prompt = prompts[prompts.length - 1];
    if (!prompt || prompt.ran) return;
    const deadline = performance.now() + readyLimit;
    while (box() && box().readOnly) {
      if (performance.now() >= deadline) {
        readyLimit = Math.min(readyLimit, 100);
        return;
      }
      await beat();
    }
  }

  /** Pastes as the system does, where the keyboard is, and says yes when the
   * app asks. Nothing may be sent before that. */
  async function paste(step, record) {
    await boxReady();
    const data = new DataTransfer();
    data.setData("text/plain", step.paste);
    const focused = document.activeElement;
    const target = focused && focused !== document.body ? focused : box();
    report.stray.push(...sentToShell());
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    let sent = "";
    const deadline = performance.now() + limits.quiet;
    const asks = () => document.querySelector(sel.dialog);
    while (sent === "" && !asks() && performance.now() < deadline) {
      await beat();
      sent += sentToShell().join("");
    }
    record.asked = Boolean(asks());
    if (record.asked) {
      record.question = asks().textContent.slice(0, 400);
      const yes = () => {
        const buttons = [...(asks()?.querySelectorAll("button") ?? [])];
        return buttons.find((button) => /^Paste/.test(button.textContent.trim()));
      };
      // A yes only counts once the question has been on show for a moment.
      await pause(600);
      record.sentUnasked = btoa(sent + sentToShell().join(""));
      if (yes()) yes().click();
      await until("the question to go", () => !asks(), limits.quiet);
    }
    // A long text goes out in pieces.
    for (let still = 0; still < 3; still += 1) {
      await pause(30);
      const more = sentToShell().join("");
      if (more !== "") still = -1;
      sent += more;
    }
    record.sent = btoa(sent);
  }

  /** Feeds a program's output over and over, as fast as the page takes it, and
   * presses a key all the while. Notes how long each press took to reach the
   * shell, from the moment it was due. */
  async function flood(step, record) {
    record.answers = [];
    let feeding = true;
    const presses = (async () => {
      do {
        const due = performance.now() + 100;
        await pause(100);
        const focused = document.activeElement;
        const target = focused && focused !== document.body ? focused : box();
        sentToShell();
        const key = { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true, bubbles: true, cancelable: true };
        target.dispatchEvent(new KeyboardEvent("keydown", key));
        await pause(0);
        const sent = sentToShell().join("");
        record.answers.push({ ms: Math.round(performance.now() - due), sent: btoa(sent) });
      } while (feeding);
    })();
    // One piece per task, as the events of the app arrive.
    for (let turn = 1; turn < step.flood; turn += 1) {
      feedShellOutput(step.out);
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = resolve;
        channel.port2.postMessage(0);
      });
    }
    feedShellOutput(step.out);
    await parsed(`step ${record.step} (${step.label})`, limits.flood);
    feeding = false;
    await presses;
  }

  let boxLimit = limits.box;
  for (let index = 0; index < scenario.steps.length; index += 1) {
    const step = scenario.steps[index];
    const started = performance.now();
    const record = { step: index, label: step.label };

    if (step.key) {
      await boxReady();
      const target = box();
      if (!target) {
        record.noBox = true;
      } else {
        const init = {
          key: step.key.key,
          code: keyCode(step.key.key),
          bubbles: true,
          cancelable: true,
          ctrlKey: Boolean(step.key.ctrlKey),
          altKey: Boolean(step.key.altKey),
          shiftKey: Boolean(step.key.shiftKey),
          metaKey: Boolean(step.key.metaKey),
        };
        report.stray.push(...sentToShell());
        target.dispatchEvent(new KeyboardEvent("keydown", init));
        target.dispatchEvent(new KeyboardEvent("keyup", init));
        // Anything the key handler deferred by a task still belongs to the key.
        await Promise.resolve();
        await pause(0);
        record.sent = btoa(sentToShell().join(""));
      }
    }

    if (step.paste) await paste(step, record);
    if (step.resize) {
      [recorded.cols, recorded.rows] = step.resize;
      term.resize(natural.cols, natural.rows);
    }
    if (step.reattach) await comeBack(step);
    if (step.asked) await promptIsAskedFor();
    if (step.kept) window.__tethraKeptRows(step.kept);
    if (step.flood) await flood(step, record);
    else if (step.out) feedShellOutput(step.out);
    await parsed(`step ${index} (${step.label})`);
    if (step.kept) await hooks.rowsSettled(sessionId);
    // The app asks a moment later whose screen it is, once.
    for (let waited = 0; step.kept?.fullScreen && !window.__tethraKeptRowsAsked() && waited < 2000; waited += 20) {
      await pause(20);
    }

    if ((step.key || step.paste) && typeof step.box === "string" && !record.noBox) {
      const deadline = performance.now() + boxLimit;
      let value = box() ? box().value : null;
      while (value !== step.box && performance.now() < deadline) {
        await beat();
        value = box() ? box().value : null;
      }
      record.box = value;
      record.boxOk = value === step.box;
      // The first wrong value has had the whole wait; later ones only add
      // detail to a failure that is already certain.
      if (!record.boxOk) boxLimit = Math.min(boxLimit, 150);
    }

    if (step.snap) {
      // A pager's look asks again for the rows tmux kept: the ask made when
      // the bytes were parsed can return before the calm timer has armed the
      // fill. If that second ask changes the rows, the look waits out the
      // fill instead of photographing the page that was there.
      const kept = Boolean(step.kept);
      let settled = await quiet(kept ? limits.snapStill : limits.still, kept ? limits.snapQuiet : limits.quiet);
      if (kept) {
        const before = look();
        await hooks.rowsSettled(sessionId);
        if (look() !== before) {
          settled = (await quiet(limits.snapStill, limits.snapQuiet)) && settled;
        }
      }
      report.snaps.push({ ...snapshot(step.snap, index, "snap"), all: hooks.rows(sessionId), settled });
    } else if (index > 0 && index % 5 === 0) {
      // A look in the middle of things. It is not a named look, so it does not
      // wait out a pager handing its screen back. A shorter rest than this
      // snapped the previous screen.
      const settled = await quiet(limits.still);
      report.snaps.push({ ...snapshot(`step ${index}`, index, "mid"), settled });
    }
    record.ms = Math.round(performance.now() - started);
    report.steps.push(record);
  }

  const settled = await quiet(limits.still);
  report.snaps.push({ ...snapshot("end", scenario.steps.length - 1, "end"), settled });
  report.stray.push(...sentToShell());

  if (term.cols !== recorded.cols || term.rows !== recorded.rows) {
    // The usual reason: there is no input box beside a full-screen program, and
    // the terminal has its rows.
    const why = term.buffer.active.type === "alternate" ? ", and it is still in the alternate screen" : "";
    throw new Error(`the terminal changed size during the replay: ${term.cols}x${term.rows}, recorded at ${recorded.cols}x${recorded.rows}${why}`);
  }
} catch (error) {
  report.error = String(error && error.message ? error.message : error);
}

report.env.visibleAtEnd = document.visibilityState;
report.env.framesAtEnd = await framesIn(1000);
return JSON.stringify(report);
