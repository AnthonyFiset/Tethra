// How the app component uses the store of its tabs. It cannot be run here, so
// its text is read: each of these has been a way to lose tabs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { worksWhileLocked } from "../../vault/lockedCommands";

const app = readFileSync(path.join("apps", "ui", "src", "App.tsx"), "utf8");

/** The text of a function of the component, its name and its end included. */
function body(name: string): string {
  const start = app.search(new RegExp(`\\n  (async )?function ${name}\\(`));
  assert.notEqual(start, -1, `${name}() not found: point this check at its new place`);
  return app.slice(start, app.indexOf("\n  }\n", start));
}

test("the tabs, the layout and the active pane are kept in the store and nowhere else", () => {
  // Two copies got out of step: a tab whose session ended was dropped from a
  // list that was some renders old, and every later tab went with it.
  assert.equal(app.match(/new WorkspaceStore/g)?.length, 1);
  assert.doesNotMatch(app, /\[(tabs|activeId|layout|zoomedId), set\w+\] = useState/);
  assert.doesNotMatch(app, /\b(tabsRef|activeIdRef|layoutRef|zoomedIdRef)\b/);
});

test("the shortcuts ask the handler of the last render, and do what the menu does", () => {
  const listener = app.slice(app.indexOf("const onKeyDown = (event: KeyboardEvent) => {"));
  assert.match(listener.slice(0, listener.indexOf("};")), /keyHandlerRef\.current\(event\);/);
  assert.match(app, /\n  keyHandlerRef\.current = handleAppKey;\n/);
  const keys = body("handleAppKey");
  for (const command of ["file.close_tab", "file.reopen_tab", "file.new_terminal", "file.new_local", "view.zoom_pane"]) {
    assert.match(keys, new RegExp(`runMenuShortcut\\([^)]*"${command.replace(".", "\\.")}"`));
  }
  assert.doesNotMatch(keys, /closePane\(|splitPane\(|toggleZoom\(/);
  assert.match(body("runMenuShortcut"), /commandEcho[\s\S]*menuHandlerRef\.current\(commandId\)/);
});

test("the end of a session is told to the store, with its reason, and decided there", () => {
  const handler = body("attachOutput");
  const closed = handler.slice(handler.indexOf('event.kind === "closed"'));
  assert.match(closed, /t: "ended",\s*sessionId,[\s\S]*end: event\.end,[\s\S]*closeOnExit: getPref\("closeTabOnExit"\)/);
  // Not one for the other: the app types as well, and nobody has left then.
  assert.match(closed, /left: shellWasLeft\(sessionId\),\s*typed: wasTypedIn\(sessionId\),/);
  assert.doesNotMatch(closed, /setTimeout|openTerminal\(|connect\(/);
});

test("an exit status is read from the field the backend sends", () => {
  assert.doesNotMatch(app, /\bevent\.exitCode\b|exitRaw/);
  assert.match(body("attachOutput"), /const exitCode = event\.exit_code;/);
});

test("nothing is sent to a session that is gone", () => {
  const wire = body("wireTerminal");
  for (const callback of ["onInput", "onResize"]) {
    const text = wire.slice(wire.indexOf(`${callback}:`));
    assert.match(text, /^[^]*?if \(!isLive\(sessionId\)\) return;/);
    assert.ok(
      text.indexOf("isLive(sessionId)") < text.search(/sendTerminalInput|tellSize/),
      `${callback} asks first`,
    );
  }
  for (const name of ["pasteIntoTerminal", "insertToolCommand"]) {
    assert.match(body(name), /^[^]*?\{\n    if \(!isLive\(sessionId\)\) return;/);
  }
  assert.equal(app.match(/\binjectShellText\(/g)?.length, 1, "only insertToolCommand types a command");
});

test("a new tab is like what is in front, and connects to no host that nobody named", () => {
  const menu = body("handleMenuCommand");
  assert.match(menu, /case "file\.new_terminal":\s*openTabLikeActive\(\);\s*break;/);
  assert.match(body("openTabLikeActive"), /openTab\(shellLike\(paneInFront\(\)\)\);/);
  assert.match(body("paneInFront"), /return panesVisible \? currentPane\(\) : undefined;/);
  assert.match(body("splitPane"), /pane: \{ \.\.\.shellLike\(beside\), id: crypto\.randomUUID\(\) \}/);
  // No agent: the tab belongs to no project.
  assert.doesNotMatch(body("shellLike"), /projectId/);
  assert.doesNotMatch(app, /\bhosts\[0\]/);
});

test("the folder of another pane is used on that pane's machine only, and by the code that asks for it", () => {
  // A name that a host has chosen gets to a shell of that host and no other.
  assert.equal(app.match(/\bsiblingCwd\(/g)?.length, 1);
  assert.match(body("folderOf"), /getPref\("newTabFolder"\) === "home"\) return undefined;/);
  assert.match(body("folderOf"), /siblingCwd\(pane\.sessionId\) \?\? pane\.startIn/);
  const like = body("shellLike");
  assert.match(like, /const startIn = pane && folderOf\(pane\);/);
  assert.match(like, /hostId: pane\.hostId,/);
  // Local after a host: the tab on this computer starts at home.
  assert.match(body("openLocal"), /shellLike\(front\?\.kind === "local" \? front : undefined\)/);
});

test("the keys of the panes do nothing where no terminal is in view", () => {
  const menu = body("handleMenuCommand");
  assert.match(menu, /if \(beside\) \{\s*if \(terminal\) goToPaneBeside\(beside\);\s*return;/);
  for (const way of ["horizontal", "vertical"]) {
    assert.match(menu, new RegExp(`if \\(terminal\\) splitPane\\("${way}"\\);`));
  }
  const keys = body("handlePaneKey");
  assert.match(keys, /\|\| !terminalInView\(false\)\) return;/);
  assert.match(keys, /runMenuShortcut\(step \? `view\.pane_\$\{step\}` : `view\.split_\$\{split\}`\);/);
  assert.doesNotMatch(keys, /splitPane\(|goToPaneBeside\(/);
  // Nothing of it behind the lock screen, also from the menu bar.
  for (const command of ["view.pane_left", "view.split_right", "file.new_terminal"]) {
    assert.equal(worksWhileLocked(command), false, command);
  }
});

test("Close Tab ends no shell that a dialog or another page hides", () => {
  const menu = body("handleMenuCommand");
  const close = menu.slice(menu.indexOf('case "file.close_tab"'), menu.indexOf('case "edit.copy"'));
  assert.match(close, /if \(active && panesVisible && !dialogOpen\) closePane\(active\.id\);/);
});

test("a command or a key reaches no terminal that a page, a dialog or the drawer hides", () => {
  const inView = body("terminalInView");
  assert.match(inView, /status\.unlocked \? currentPane\(\) : undefined/);
  assert.match(inView, /!panesVisible \|\| pageDialogOpen \|\| \(drawerOpen && staysOpen\)/);
  const menu = body("handleMenuCommand");
  assert.match(menu, /const terminal = terminalInView\(staysInDrawer\(commandId\)\);/);
  const keys = body("handleAppKey");
  assert.match(keys, /const terminal = terminalInView\(false\);\n\s*const inView = terminalInView\(true\);/);
  assert.doesNotMatch(keys, /currentPane\(/);
  // Everything that writes into a terminal, changes it or runs something there.
  const acts =
    /\b(pasteIntoTerminal|selectAllInTerminal|clearTerminal|resetTerminal|rerunLastBlock|showFind)\(([\w.]+)/g;
  const told = (text: string): string[] => [...text.matchAll(acts)].map(([, does, id]) => `${does} ${id}`);
  assert.deepEqual(told(menu), [
    "pasteIntoTerminal terminal.sessionId",
    "selectAllInTerminal terminal.sessionId",
    "clearTerminal terminal.sessionId",
    "showFind terminal.sessionId",
    "resetTerminal terminal.sessionId",
    "rerunLastBlock terminal.sessionId",
  ]);
  assert.deepEqual(told(keys), [
    "showFind terminal.sessionId",
    "pasteIntoTerminal inView.sessionId",
    "clearTerminal inView.sessionId",
  ]);
});

test("every tab of another window comes with a terminal, and one from before a lock waits", () => {
  const adopting = body("adoptTransfer");
  assert.match(adopting, /const panes = heldByLock\(transfer\);/);
  assert.doesNotMatch(adopting, /transfer\.panes|\.filter\(/, "nothing goes by the list as it came, and none is left out");
  // It may get its session back here, and that comes to the terminal there is.
  assert.match(
    adopting,
    /wireTerminal\([^]*beginHere\([^]*if \(pane\.status\.s !== "connected"\) \{\s*neverDrawn\.current\.add\(sessionId\);/,
  );
  // What it showed before comes first, and its program hears of no size until
  // then: it would draw for this window in the terminal of the other one.
  assert.match(adopting, /store\.events\.hold\(sessionId\);\s*onTheirWay\.current\.set\(sessionId, undefined\);\s*\}\s*store\.dispatch\(/);
  assert.match(body("wireTerminal"), /if \(onTheirWay\.current\.has\(sessionId\)\) onTheirWay\.current\.set\([^;]*;\s*else tellSize\(/);
  const shows = body("showTransferred");
  assert.ok(shows.indexOf("tellSize(") < shows.indexOf("store.events.handOver(sessionId)"));
  assert.match(app, /void hearsTerminals\.current\?\.then\([^]*receiveTransfers\(\{\s*take: adoptTransfer,/);
  assert.match(body("showSession"), /const blank = neverDrawn\.current\.delete\(sessionId\);/);
  // The window is there before its workspace, which needs the unlock.
  const component = app.slice(app.indexOf("export default function App("));
  assert.match(component.slice(0, component.indexOf("\n}\n")), /openTransferInbox\(\);/);
});

test("the tabs hear of a lock before the ends of the connections that it closes", () => {
  // With the next render they came too late: a tab whose connection the lock
  // had closed said that its session had ended, and did not come back.
  assert.match(app, /store\.dispatch\(\{ t: locked \? "lock" : "unlock" \}\);/);
  assert.match(app, /onVaultLocked\(\(\) => tell\(true\)\)/);
  assert.match(app, /onVaultStatus\(\(\{ unlocked \}\) => tell\(!unlocked\)\)/);
});

test("a shell behind the lock screen is told of its size after the unlock", () => {
  const wire = body("tellSize");
  assert.match(wire, /if \(lockedRef\.current\) sizesAtLock\.current\.set\(sessionId, \{ cols, rows \}\);\s*else void resizeTerminal\(/);
  const unlocked = app.slice(app.indexOf('store.dispatch({ t: "unlock" });'));
  assert.match(unlocked.slice(0, 400), /of sizesAtLock\.current\)[^]*resizeTerminal\(sessionId, cols, rows\)/);
});

test("the agent of a project is gone back to without a word typed, and started only for who asks", () => {
  const open = body("openSession");
  assert.ok(open.indexOf("reattachProject(") < open.indexOf("openProjectSession("));
  const back = body("reattachProject");
  assert.match(back, /attachTerminal\(last, pane\.hostId, size, muxSessionName\(projectId\)/);
  assert.match(back, /pane\.status\.attempt === 0;\s*if \(asked && sessionIsGone\(reason\)\) return undefined;\s*throw reason;/);
  assert.doesNotMatch(back, /launch|sendTerminalInput/);
});

test("what a program says is not read out in front of the lock screen", () => {
  // With a body of the app's own the message is not shown (../../lib/agentNotify.ts).
  assert.match(body("attachOutput"), /body: locked \? "Activity in a terminal" : undefined,\s*message: merged\.message,/);
});

test("a lock in the middle of a reconnect ends it, and the old screen stays", () => {
  // Its terminal stays now, so nothing else would: the new screen came over the
  // old one without the line that says so.
  const over = app.slice(app.indexOf("\n    over: ({ sessionId, status: { s } }) => {"));
  // Where it showed its newest rows it shows them again.
  assert.match(over, /if \(s === "paused" && view && view\.viewportY === view\.baseY\) atBottomAtLock\.current\.add\(sessionId\);/);
  assert.match(body("showSession"), /atBottom: atBottomAtLock\.current\.delete\(sessionId\),/);
  assert.match(over.slice(0, over.indexOf("\n    },")), /reconnects\.current\.get\(sessionId\)\?\.cancel\(\);/);
});

test("what comes after a reconnect still goes through it", () => {
  // It knows the second drawing of tmux, and what a cancelled connection goes
  // on with. Both come when it has nothing to hold any more, and it was thrown
  // away at that moment.
  assert.doesNotMatch(body("showSession"), /reconnects\.current\.delete/);
  const attach = body("attachOutput");
  assert.match(attach, /if \(reconnecting\) reconnecting\.take\(event\);\s*else handle\(event\);/);
  assert.match(attach, /if \(inPlace\) reconnects\.current\.set\([^;]*;\s*else reconnects\.current\.delete\(sessionId\);/);
  assert.match(body("forgetSession"), /\?\.cancel\(\);\s*reconnects\.current\.delete\(sessionId\);/);
});

test("a file browser is there for as long as its tab", () => {
  assert.doesNotMatch(app, /<SftpBrowser/);
  assert.match(app, /<FilesPane\s+key=\{tab\.id\}/, "also when its connection is another one");
  assert.match(body("openSession"), /if \(pane\.kind === "sftp"\) \{\s*const \{ sessionId \} = await openSftp\(pane\.hostId\);/);
});

test("a terminal has the size its session was opened with before anything is written to it", () => {
  // Behind a zoomed pane it is not measured, and what tmux drew for another
  // size stayed scrambled: the size that came later was no news to tmux.
  const show = body("showSession");
  const sized = show.indexOf("getTerminalInstance(sessionId)?.resize(size.cols, size.rows);");
  assert.ok(sized > show.indexOf("wireTerminal("), "once it is there");
  assert.equal(show.lastIndexOf("getTerminalInstance("), show.indexOf("getTerminalInstance("));
  assert.ok(sized < show.indexOf("attachOutput("), "and before its output");
  assert.match(show, /paneSizes\.current\.set\(pane\.id, size\);/);
});

test("the tunnels of a session that has ended by itself give their ports back at once", () => {
  // Their connection is their own and outlives the terminal's. The session
  // that followed found the ports taken, and after `exit` they stayed open.
  // Which of them have to stop is known where all windows meet.
  const rust = (file: string): string => readFileSync(`apps/tauri/src-tauri/src/${file}`, "utf8");
  const bodies = [
    ["lib.rs", "async fn open_terminal("],
    ["session_cmds.rs", "async fn serve_with_history("],
  ].map(([file, name]) => {
    const source = rust(file);
    assert.ok(source.includes(name), name);
    const from = source.slice(source.indexOf(name));
    return from.slice(0, from.indexOf("\n}\n"));
  });
  const [open, serve] = bodies;
  const stops = /pump\.await;[\s\S]*tunnel::stop_session_tunnels\([^;]*session_id\)\.await;/;
  assert.match(serve, stops);
  // A terminal is served there, whichever way it was opened.
  assert.ok(open.includes("session_cmds::serve_terminal(") || stops.test(open));
  // And this window counts them no longer.
  assert.match(app, /\n    over: \(\{ sessionId, status: \{ s \} \}\) => \{[^}]*\n      forgetTunnels\(sessionId\);/);
});

test("every way to close a tab looks first what runs in it", () => {
  assert.match(body("closePane"), /void closer\.close\(\[paneId\], wish\);/);
  // What goes at once, without that look, has lost its host or its project, or
  // was ended by the user in so many words.
  const atOnce = [...app.matchAll(/t: "closePanes"/g)].length;
  const places = ["killRunningSession", "noticeAction", "confirmDelete", "confirmDeleteProject"];
  for (const name of places) assert.match(body(name), /t: "closePanes"/, name);
  assert.equal(atOnce, places.length + 1, "and a vault that was replaced");
  assert.match(app, /onCloseOtherTabs=\{[^]*?void closer\.close\(/);
});

test("a session is ended on a host in two places, and both forget it only when that worked", () => {
  assert.equal(app.match(/\bkillMuxSession\(/g)?.length, 2);
  assert.match(body("endHostSession"), /await killMuxSession\(hostId, name\);\s*forgetKnown\(name\);/);
  assert.match(body("killRunningSession"), /killMuxSession\(/);
});

test("a session that the user was not asked about ends only if its host sees nothing in it", () => {
  assert.match(app, /endShell: \(pane, onlyIdle\) => ports\.current!\.endShell\(pane, onlyIdle\),/);
  const end = app.slice(app.indexOf("    endShell: (pane, onlyIdle) => {"));
  const text = end.slice(0, end.indexOf("\n    },\n"));
  assert.match(text, /onlyIdle\s*\? endIdleMuxSession\([\s\S]*: endHostSession\(/);
  assert.match(text, /if \(ended\) forgetKnown\(muxName\);\s*else \{[\s\S]*Session kept on/, "and it says so");
});

test("what is opened again within the ten seconds is the tab that was closed", () => {
  // A second terminal on the same project showed the scrollback of the time
  // before, and reopening the tab then put two of them side by side.
  const opens = body("openProject");
  const held = opens.indexOf("if (returnToClosed((pane) => pane.projectId === project.id)) return;");
  assert.ok(held > 0 && held < opens.indexOf("openTab({"));
  assert.match(body("reattachHostSession"), /if \(returnToClosed\(\(pane\) => pane\.muxName === name\)\) return;/);
  assert.match(body("returnToClosed"), /t: "reopen", pane: held\.id/, "and none that was closed with it");
  // The app may be quit before the ten seconds are over.
  assert.match(app, /\n    hidden: \(\{ kind, projectId, sessionId \}\) => \{\s*if \(kind === "local" && projectId && sessionId\) void persistProjectScrollback\(sessionId, projectId\);/);
});

test("an unlock leads back to the tab that the lock came down on, if that is still there", () => {
  const effect = app.slice(app.indexOf("const tabAtLock = useRef"));
  const [locked, unlocked] = effect.split("} else {");
  assert.match(locked, /tabAtLock\.current = appMode === "workspace" \? store\.getState\(\)\.active : undefined;[^]*store\.dispatch\(\{ t: "lock" \}\);/);
  assert.match(unlocked, /active !== undefined && active === tabAtLock\.current;\s*if \(back \|\| [^)]*\(\) === "workspace"\) setAppMode\("workspace"\);/);
});

test("a shell starts with the size its pane has, where that can be told", () => {
  const open = app.slice(app.indexOf("async function openSession("));
  assert.match(
    open,
    /paneSizes\.current\.get\(pane\.id\) \?\?\s*sizeForPane\(pane\.id, native\) \?\?\s*notedSizes\.current\.get\(pane\.id\) \?\?\s*readLastPtySize\(\)/,
  );
});

test("a question about a tab goes away with a lock and with its window, unanswered", () => {
  const lock = app.slice(app.indexOf('store.dispatch({ t: "lock" })'));
  assert.match(lock.slice(0, lock.indexOf("} else {")), /closer\.cancel\(\);\s*setSessionsHost\(undefined\);/);
  const closing = app.slice(app.indexOf("onCurrentWebviewCloseRequested(async"));
  assert.match(closing.slice(0, closing.indexOf("await destroy()")), /closer\.cancel\(\);\s*for \(const \{ id \} of store\.getState\(\)\.closed \?\? \[\]\) store\.dispatch\(\{ t: "letGo", id \}\);/);
  assert.match(app, /const pageDialogOpen =[^;]*Boolean\(closeAsked\)/);
});

test("a host is asked for its sessions only by the dialog the user opens", () => {
  assert.doesNotMatch(app, /listMuxSessions/);
  const dialog = readFileSync(path.join("apps", "ui", "src", "sessions", "HostSessionsDialog.tsx"), "utf8");
  assert.equal(dialog.match(/listMuxSessions\(/g)?.length, 1);
  assert.doesNotMatch(dialog, /setInterval|setTimeout|addEventListener/);
});

test("a pane that gets its session back keeps its terminal, and nothing is typed into it", () => {
  const open = body("openSession");
  assert.match(open, /const last = pane\.everConnected \? pane\.sessionId : undefined;/);
  assert.match(open, /const control = getTmuxControl\(\) && Boolean\(pane\.muxName\);/);
  assert.match(open, /pane\.muxName && \(last \|\| pane\.restored\)\s*\? await reopenTerminal\(last, pane\.hostId, size, pane\.muxName, \{\s*\.\.\.nativeOpts,\s*tmuxControl: control,\s*historyRows: control \? 0 : historyWanted\(last\),\s*former: pane\.client,/);
  assert.match(body("historyWanted"), /Math\.min\(getPref\("scrollback"\), getPref\("restoreHistoryRows"\), KEPT_ROWS_MAX\)/);
  assert.match(body("historyWanted"), /if \(last !== undefined && !neverDrawn\.current\.has\(last\)\) return 0;/);
  assert.match(open, /native = isNativeMetalSession\(last\);/, "with the engine it has");
  const show = body("showSession");
  assert.match(show, /const kept = sessionId === pane\.sessionId;/);
  assert.match(show, /if \(!kept\) \{\s*wireTerminal\(/);
  // "Waiting for you" would stay for a program that has ended meanwhile. It is
  // taken away when the screen has changed, or when nobody can tell.
  assert.match(show, /const noLongerWaits = \(\): void => setPtyAttention\(\(current\) => without\(current, sessionId\)\);/);
  assert.match(show, /onChanged: noLongerWaits,/);
  assert.match(show, /if \(kept\) noLongerWaits\(\);/);
  // The native engine draws by itself: its output never comes here to be held.
  assert.match(show, /if \(kept && !opened\.native && !blank\) \{\s*void attachOutput\(sessionId, undefined, \(deliver\) =>/);
  assert.match(show, /onMissed: \(missed\) => offerMissedOutput\(sessionId, missed\)/);
  const reconnect = readFileSync(path.join("apps", "ui", "src", "sessions", "reconnect.ts"), "utf8");
  for (const text of [show, reconnect]) {
    assert.doesNotMatch(text, /sendTerminalInput|terminalInput|\.input\(|\.paste\(|onData/);
  }
});

test("a connection that is being caught up with ends with its pane, and hears of its size", () => {
  assert.match(body("forgetSession"), /reconnects\.current\.get\(sessionId\)\?\.cancel\(\);/);
  const resize = body("tellSize");
  const told = resize.indexOf("reconnects.current.get(sessionId)?.resized({ cols, rows });");
  assert.ok(told > 0 && told < resize.indexOf("resizeTerminal("), "before tmux draws for it");
  const lock = app.slice(app.indexOf('store.dispatch({ t: "lock" })'));
  assert.match(lock.slice(0, lock.indexOf("} else {")), /setMissedOutput\(undefined\);/);
});

test("missed output is asked for by the dialog alone, and is never written to a terminal", () => {
  assert.doesNotMatch(app, /muxKeptOutput/);
  const dialog = readFileSync(path.join("apps", "ui", "src", "sessions", "MissedOutputDialog.tsx"), "utf8");
  assert.equal(dialog.match(/muxKeptOutput\(/g)?.length, 1);
  assert.match(dialog, /lines\.map\(\(line\) => displaySafe\(line, LINE_MAX\)\)/);
  assert.doesNotMatch(dialog, /writeTerminal|dangerouslySetInnerHTML|getTerminalInstance/);
  // The user asks for it: it is not fetched with the notice.
  assert.match(body("offerMissedOutput"), /run: \(\) => setMissedOutput\(/);
});

test("a window notes its tabs only while the vault is open, and says whose sessions it shows", () => {
  assert.match(app, /if \(!status\.unlocked \|\| !note\) return;\s*writeRecord\(currentWindowLabel\(\), note\);\s*dropRecords\(/);
  // Before its tabs are back it has none, and must not say so.
  assert.match(app, /const note =\s*run !== undefined &&/);
  assert.match(app, /const shownHere =\s*run !== undefined &&/);
  assert.match(app, /directoryOf: actionCwd,/);
  const begin = body("beginTabs");
  assert.ok(begin.indexOf('t: "adopt"') < begin.indexOf("setRun(open.run)"));
  assert.match(begin, /for \(const \{ id, kind \} of leftOver\(unclaimed, store\.getState\(\)\)\) ports\.current\?\.close\(kind, id\);/);
  assert.doesNotMatch(begin, /sendTerminalInput|insertToolCommand|endShell/);
});

test("hosts and projects that could not be read are not taken for none", () => {
  // Every tab of a host would be dropped, and the note of them written anew.
  for (const list of ["Hosts", "Projects"]) {
    const loaded = [...app.matchAll(new RegExp(`set${list}Loaded\\(true\\)`, "g"))];
    assert.equal(loaded.length, 1);
    assert.match(app, new RegExp(`list${list}\\(\\)\\.then\\(\\(list\\) => \\{\\s*set${list}\\(list\\);\\s*set${list}Loaded\\(true\\);`));
  }
  assert.match(body("beginTabs"), /if \(lockedRef\.current \|\| refusedByLock\(reason\)\) \{[^}]*tabsBegin\.current = "not yet";\s*return;/);
});

test("the note says which client each terminal is from the beginning", () => {
  assert.match(body("sessionShown"), /if \(pane\.kind === "terminal"\) void noteClient\(opened\.sessionId\);/);
  assert.match(body("noteClient"), /terminalClient\(sessionId\)[^]*t: "noteSession", sessionId, facts: \{ client \}/);
});

test("what a host has printed is never stored by the app", () => {
  for (const [at] of app.matchAll(/^.*persistProjectScrollback\(.*$/gm)) {
    const before = app.slice(0, app.indexOf(at) + at.length).split("\n").slice(-3).join("\n");
    assert.match(before, /kind === "local"/, at.trim());
  }
  assert.match(body("showSession"), /attachOutput\(sessionId, pane\.kind === "local" \? pane\.projectId : undefined\);/);
});

test("a tab that moves takes the directory of its shell with it", () => {
  assert.match(body("tabsToGive"), /startIn: startsIn\(panes\[id\], actionCwd\)/);
});

test("a tab leaves its window only when the other one has it", () => {
  const move = body("moveActiveToNewWindow");
  const refused = move.indexOf("if (!moved) {");
  assert.ok(refused > 0 && refused < move.indexOf('t: "handOver"'));
  const closing = app.slice(app.indexOf("onCurrentWebviewCloseRequested("));
  assert.match(closing, /^[^]*?if \(closing\) return;\s*closing = true;[^]*?await sendTabs\(/);
  assert.ok(closing.indexOf("await sendTabs(") < closing.indexOf("disposeTerminal("));
  assert.ok(closing.indexOf("disposeTerminal(") < closing.indexOf("await destroy()"));
  // What has connected while the tabs were on their way is nobody's.
  const late = closing.slice(closing.indexOf("await sendTabs("), closing.indexOf("disposeTerminal("));
  assert.match(late, /for \(const pane of Object\.values\(store\.getState\(\)\.panes\)\)[^]*if \(!given \|\| late\) ports\.current\?\.close\(/);
});

test("the directory and the branch come the way of the output", () => {
  // A shell says them before its first prompt. Two tabs that opened at once had
  // no directory: what said it found no terminal, and nobody had kept it.
  assert.match(
    body("attachOutput"),
    /event\.kind === "cwd" \|\| event\.kind === "branch"\) \{\s+deliverPlace\(sessionId, event\);/,
  );
  const registry = readFileSync(path.join("apps", "ui", "src", "terminal", "registry.ts"), "utf8");
  assert.doesNotMatch(registry, /onTerminalEvent/, "and not past it");
});

test("a page that loads anew asks the hosts again whether they have tmux", () => {
  // The status row said "tmux" for a shell that ends with its tab.
  const begins = body("beginTabs");
  const asks = begins.indexOf("askTools(hostId, [])");
  assert.ok(asks > begins.indexOf('t: "adopt"'), "once the tabs are there");
  assert.match(body("askTools"), /noteTmux\(hostId, probe\.hasTmux\)/);
});
