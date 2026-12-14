/**
 * What is open in a window: tabs, the panes in them, and what each pane's
 * connection is doing.
 *
 * Everything that changes a tab goes through `tabsReducer`. It is pure: no
 * clock, no timer, no id of its own making and no call to the backend. Times
 * and ids come in on the action, and what has to be done about a change is
 * worked out afterwards from the state before and the state after
 * (`planEffects`). So nothing here can act on what was true a moment ago.
 *
 * A pane is one place on the screen and keeps its id for as long as it is
 * there. The session behind it (`sessionId`, given out by the backend) is
 * another matter: a connection that is made anew has a new one. The leaves of
 * a tab's layout hold pane ids.
 */
import type { TerminalEnd } from "../lib/generated/TerminalEnd";
import {
  type LayoutNode,
  type SplitOrientation,
  collectSessionIds,
  leaf,
  removeSession,
  setSplitRatio,
} from "../terminal/layout";

/** The wait before each automatic attempt to connect again. */
export const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000] as const;
export const MAX_AUTO_ATTEMPTS = BACKOFF_MS.length;
/** A session that ends sooner than this after it opened has not really started. */
export const MIN_LIFETIME_MS = 3_000;
/** Earlier attempts are forgotten once a connection has lasted this long. */
export const STABLE_MS = 30_000;

export type PaneKind = "terminal" | "local" | "sftp";

export type PaneStatus =
  /** `attempt` 0: somebody asked for it. From 1 on it is an automatic attempt. */
  | { s: "connecting"; attempt: number }
  /** `attempts`: how many automatic attempts it took to get here. */
  | { s: "connected"; since: number; attempts: number }
  /** The connection was lost; the next attempt is at `retryAt`. */
  | { s: "waiting"; attempt: number; retryAt: number; why: string }
  /** It needs a host, or is not there yet, and the vault is locked. It goes on when that is over. */
  | { s: "paused" }
  /** The session goes on at the host, and nobody looks at it here. */
  | { s: "detached" }
  /** The shell is gone. `status` and `signal` only when they are the shell's own. */
  | { s: "ended"; status: number | null; signal: string | null }
  | {
      s: "failed";
      /**
       * `connect`: it never came up. `lost`: it was up and does not come back.
       * `start`: the session ended as soon as it had begun.
       */
      what: "connect" | "lost" | "start";
      /** Why, in the words of whoever reported it. May be empty. */
      error: string;
      /** True: another attempt only when the user asks for one. */
      permanent: boolean;
      attempts: number;
      /** The vault was locked, and this window had not heard of it yet. */
      behindLock?: true;
    };

export interface Pane {
  readonly id: string;
  readonly kind: PaneKind;
  readonly hostId: string;
  readonly title: string;
  readonly color?: string | null;
  /** Named tmux session on the host; a connection made anew finds the shell by it. */
  readonly muxName?: string;
  /** Vault project this pane was opened for. */
  readonly projectId?: string;
  /** File browser: where it starts. */
  readonly remotePath?: string;
  readonly localPath?: string;
  /** A shell on this computer: the directory it begins in, if that is still one. */
  readonly startIn?: string;

  /** The backend's id of the session shown, also after that session has ended. */
  readonly sessionId?: string;
  readonly status: PaneStatus;
  /** Counts the attempts to open a session. What an older one reports is ignored. */
  readonly gen: number;
  readonly everConnected: boolean;
  /** The tmux session was there before this pane: it attaches, it does not begin. */
  readonly restored?: boolean;
  /** A session without a `muxName` that the host keeps all the same, such as an agent's. */
  readonly keepsSession?: boolean;

  /** What the program in the session last said about itself. Show it through displaySafe. */
  readonly cwd?: string;
  readonly gitBranch?: string;
  /** The client that this pane has at its tmux session, in the backend's words. */
  readonly client?: string;
  /** `off`, `active` or `unavailable`: SSH agent forwarding for this session. */
  readonly agentForward?: string;
  readonly agentForwardHint?: string;
}

export interface TabState {
  readonly id: string;
  readonly layout: LayoutNode;
  /** The pane that has the keys when the tab is in front. */
  readonly focus: string;
  /** The pane that fills the tab, if one does. */
  readonly zoomed?: string;
}

/**
 * What becomes of the shell of a pane that the user closes.
 *
 * - `goes`: nothing that the host could keep, or a shell that somebody else
 *   looks after, as a project's.
 * - `end`: it waits at its prompt, so it ends once the tab cannot come back.
 * - `endAsked`: it ends then because the user said so, whatever runs in it.
 * - `keep`: something runs, and it goes on at the host.
 * - `keepUnseen`: nobody knows what runs, so it goes on as well.
 */
export type CloseVerdict = "goes" | "end" | "endAsked" | "keep" | "keepUnseen";

/**
 * A tab that the user closed, or a pane out of one, for as long as it can be
 * brought back. Its sessions are still open and its terminals still drawn:
 * nobody sees them.
 */
export interface ClosedTab {
  /** What was closed in one go has one id, and comes back in one go. */
  readonly id: string;
  readonly until: number;
  /** The tab as it was, and its place. */
  readonly tab: TabState;
  readonly index: number;
  /** It was the tab in front. */
  readonly front: boolean;
  /** The panes that were closed, and what becomes of their shells. */
  readonly panes: readonly Pane[];
  readonly verdicts: Readonly<Record<string, CloseVerdict>>;
}

/** Plain data throughout: it survives JSON unchanged. */
export interface WorkspaceState {
  readonly panes: Readonly<Record<string, Pane>>;
  readonly tabs: readonly TabState[];
  /** The tab in front. Unset only when there is no tab. */
  readonly active?: string;
  /** Closed a moment ago, the latest last. Unset when there is none. */
  readonly closed?: readonly ClosedTab[];
  /** The vault is locked. Nothing is connected to a host, and nothing connects. */
  readonly locked?: true;
}

export const emptyWorkspace: WorkspaceState = { panes: {}, tabs: [] };

export type NewPane = Pick<Pane, "id" | "kind" | "hostId" | "title"> &
  Partial<
    Pick<
      Pane,
      | "color"
      | "muxName"
      | "projectId"
      | "remotePath"
      | "localPath"
      | "restored"
      | "keepsSession"
      | "startIn"
      /** Set: the session is open already and nothing has to be connected. */
      | "sessionId"
    >
  >;

/** When a tab closes by itself because its shell ended. */
export type CloseOnExit = "clean" | "always" | "never";

export type WorkspaceAction =
  | { t: "openTab"; tabId: string; pane: NewPane; at: number }
  | {
      t: "splitPane";
      besideId: string;
      orientation: SplitOrientation;
      splitId: string;
      pane: NewPane;
      at: number;
    }
  | {
      t: "opened";
      id: string;
      gen: number;
      at: number;
      sessionId: string;
      facts?: Pick<Pane, "agentForward" | "agentForwardHint" | "keepsSession">;
    }
  | {
      t: "openFailed";
      id: string;
      gen: number;
      at: number;
      error: string;
      /** Asking again the same way cannot help. */
      permanent?: boolean;
      /** The vault is locked: nobody has asked the host. */
      behindLock?: boolean;
    }
  /** The output of a session ended. No `end`: whoever reports it cannot say why. */
  | {
      t: "ended";
      sessionId: string;
      at: number;
      end?: TerminalEnd | null;
      closeOnExit?: CloseOnExit;
      /** The user left the shell, whatever status it ended with. */
      left?: boolean;
      /** Something was typed in it, also by the app. */
      typed?: boolean;
    }
  /** The wait that was to end at `retryAt` is over. */
  | { t: "retryDue"; id: string; retryAt: number }
  | { t: "retryNow"; id: string }
  | { t: "networkBack" }
  /**
   * The vault is locked, and the connections to hosts are closed with it. Every
   * tab stays where it is. What was closed a moment ago goes: a lock brings
   * nothing back that its user has put away.
   */
  | { t: "lock" }
  | { t: "unlock" }
  | { t: "focusPane"; id: string }
  | { t: "selectTab"; tabId: string }
  | { t: "toggleZoom" }
  | { t: "unzoom" }
  | { t: "resizeSplit"; splitId: string; ratio: number }
  /**
   * These panes go, and a tab goes with its last pane. With `undo` they can be
   * brought back until then, and what becomes of their shells is decided then;
   * a pane without a verdict keeps its shell. Without `undo` they are gone at
   * once, and no shell on a host ends with them.
   */
  | {
      t: "closePanes";
      ids: readonly string[];
      undo?: { id: string; until: number; verdicts: Readonly<Record<string, CloseVerdict>> };
    }
  /**
   * The latest of what was closed comes back, or what `id` names, or of
   * several tabs closed in one go the only one that has the pane `pane`.
   */
  | { t: "reopen"; id?: string; pane?: string }
  /**
   * What was closed cannot come back any more. `shells`: as decided when it was
   * closed, unless this says that they all end, or that they all go on.
   */
  | { t: "letGo"; id: string; shells?: "end" | "keep" }
  /** Another window takes the tab over, its sessions included. */
  | { t: "handOver"; tabId: string }
  | {
      t: "adopt";
      tabs: readonly TabState[];
      panes: readonly Pane[];
      active?: string;
    }
  | {
      t: "noteSession";
      sessionId: string;
      facts: Partial<Pick<Pane, "cwd" | "gitBranch" | "client">>;
    };

// --- Reading the state ------------------------------------------------------

export function tabPaneIds(tab: TabState): string[] {
  return collectSessionIds(tab.layout);
}

export function tabOfPane(ws: WorkspaceState, paneId: string): TabState | undefined {
  return ws.tabs.find((tab) => tabPaneIds(tab).includes(paneId));
}

export function activeTabOf(ws: WorkspaceState): TabState | undefined {
  return ws.tabs.find((tab) => tab.id === ws.active);
}

/** The pane the user works in. */
export function focusedPane(ws: WorkspaceState): Pane | undefined {
  const tab = activeTabOf(ws);
  return tab ? ws.panes[tab.focus] : undefined;
}

/** Every pane, tab by tab and in each tab from left to right and top to bottom. */
export function panesInOrder(ws: WorkspaceState): Pane[] {
  return ws.tabs.flatMap((tab) => tabPaneIds(tab).map((id) => ws.panes[id]));
}

/** The panes that were closed a moment ago. */
export function closedPanes(ws: WorkspaceState): Pane[] {
  return (ws.closed ?? []).flatMap((entry) => entry.panes);
}

export function paneOfSession(ws: WorkspaceState, sessionId: string): Pane | undefined {
  return Object.values(ws.panes).find((pane) => pane.sessionId === sessionId);
}

/** True when a new connection finds the session as it was, not a new one. */
export function survivesLoss(pane: Pane): boolean {
  return pane.kind === "terminal" && Boolean(pane.muxName || pane.keepsSession);
}

/**
 * True when an exit status the backend reports is the shell's. In tmux it is
 * that of tmux's own client, which is 0 also after `exit 3`.
 */
function statusIsTheShells(pane: Pane): boolean {
  return !pane.muxName && !pane.keepsSession;
}

// --- Changing it ------------------------------------------------------------

function withPane(ws: WorkspaceState, pane: Pane): WorkspaceState {
  return { ...ws, panes: { ...ws.panes, [pane.id]: pane } };
}

function withStatus(ws: WorkspaceState, pane: Pane, status: PaneStatus): WorkspaceState {
  return withPane(ws, { ...pane, status });
}

function withTab(ws: WorkspaceState, tab: TabState): WorkspaceState {
  return { ...ws, tabs: ws.tabs.map((entry) => (entry.id === tab.id ? tab : entry)) };
}

/** Without the fields that are there but hold nothing, which JSON would drop. */
function filled<T extends object>(facts: T): T {
  return Object.fromEntries(
    Object.entries(facts).filter(([, value]) => value !== undefined),
  ) as T;
}

function newPane(input: NewPane, at: number): Pane {
  const open = input.sessionId !== undefined;
  return {
    ...filled(input),
    status: open
      ? { s: "connected", since: at, attempts: 0 }
      : { s: "connecting", attempt: 0 },
    gen: 1,
    everConnected: open,
  };
}

function connectAgain(ws: WorkspaceState, pane: Pane, attempt: number): WorkspaceState {
  return withPane(ws, {
    ...pane,
    gen: pane.gen + 1,
    status: { s: "connecting", attempt },
  });
}

/** While the vault is locked: every pane that has a connection or wants one waits. */
function paused(ws: WorkspaceState): WorkspaceState {
  let next = ws;
  for (const pane of Object.values(ws.panes)) {
    const { s } = pane.status;
    const waits =
      s === "connecting" ||
      s === "waiting" ||
      (s === "connected" && pane.kind !== "local") ||
      // Its attempt was what the lock met first, and is answered before the
      // window is told.
      (pane.status.s === "failed" && pane.status.behindLock);
    if (waits) next = withStatus(next, pane, { s: "paused" });
  }
  return next;
}

/**
 * The vault is unlocked: what had a connection before gets it back as after a
 * loss, and what had none yet asks for its first.
 */
function resumed(ws: WorkspaceState): WorkspaceState {
  let next = ws;
  for (const pane of Object.values(ws.panes)) {
    if (pane.status.s !== "paused") continue;
    if (pane.kind === "terminal" && pane.projectId && pane.everConnected && !survivesLoss(pane)) {
      // What ran in it has ended with the connection. To start it again means
      // to type into a shell, and nobody has asked for that.
      const status: PaneStatus = { s: "failed", what: "lost", error: "", permanent: true, attempts: 0 };
      next = withStatus(next, pane, status);
    } else {
      const again = pane.kind !== "local" && (pane.everConnected || pane.restored);
      next = connectAgain(next, pane, again ? 1 : 0);
    }
  }
  return next;
}

function waitOrGiveUp(
  ws: WorkspaceState,
  pane: Pane,
  attemptsSoFar: number,
  at: number,
  why: string,
): WorkspaceState {
  const delay = BACKOFF_MS[attemptsSoFar];
  if (delay === undefined) {
    return withStatus(ws, pane, {
      s: "failed",
      what: "lost",
      error: why,
      permanent: false,
      attempts: attemptsSoFar,
    });
  }
  return withStatus(ws, pane, {
    s: "waiting",
    attempt: attemptsSoFar + 1,
    retryAt: at + delay,
    why,
  });
}

/** Takes panes out of the tabs, and tabs that have none left out of the window. */
function withoutPanes(ws: WorkspaceState, ids: readonly string[]): WorkspaceState {
  const gone = ids.filter((id) => ws.panes[id]);
  if (gone.length === 0) return ws;
  const panes = { ...ws.panes };
  for (const id of gone) delete panes[id];

  const tabs: TabState[] = [];
  /** The tab in front, or the closest one before it that is still there. */
  let active: string | undefined;
  let reached = false;
  for (const tab of ws.tabs) {
    const before = tabPaneIds(tab);
    let layout: LayoutNode | null = tab.layout;
    for (const id of gone) layout = layout && removeSession(layout, id);
    if (layout) {
      const left = collectSessionIds(layout);
      const { zoomed, ...rest } = tab;
      const place = before.indexOf(tab.focus);
      const neighbour = before.slice(0, place).reverse().find((id) => left.includes(id));
      const next: TabState =
        left.length === before.length
          ? tab
          : {
              ...rest,
              layout,
              focus: left.includes(tab.focus) ? tab.focus : (neighbour ?? left[0]),
              ...(zoomed && left.includes(zoomed) && left.length > 1 ? { zoomed } : {}),
            };
      tabs.push(next);
      if (!reached) active = next.id;
    }
    if (tab.id === ws.active) reached = true;
  }
  return arranged(ws, ws.closed, panes, tabs, active ?? tabs[0]?.id);
}

function arranged(
  { locked }: WorkspaceState,
  closed: WorkspaceState["closed"],
  panes: WorkspaceState["panes"],
  tabs: readonly TabState[],
  active: string | undefined,
): WorkspaceState {
  return {
    panes,
    tabs,
    ...(active === undefined ? {} : { active }),
    ...(closed && closed.length > 0 ? { closed } : {}),
    ...(locked ? { locked } : {}),
  };
}

function withClosed(ws: WorkspaceState, closed: readonly ClosedTab[]): WorkspaceState {
  return arranged(ws, closed, ws.panes, ws.tabs, ws.active);
}

/** Changes the closed panes, or forgets those that `change` gives nothing for. */
function mapClosed(ws: WorkspaceState, change: (pane: Pane) => Pane | null): WorkspaceState {
  if (!ws.closed) return ws;
  let changed = false;
  const closed = ws.closed.flatMap((entry) => {
    const panes = entry.panes.flatMap((pane) => change(pane) ?? []);
    if (panes.length === entry.panes.length && panes.every((pane, at) => pane === entry.panes[at])) {
      return [entry];
    }
    changed = true;
    return panes.length > 0 ? [{ ...entry, panes }] : [];
  });
  return changed ? withClosed(ws, closed) : ws;
}

function closePanes(
  ws: WorkspaceState,
  ids: readonly string[],
  undo: Extract<WorkspaceAction, { t: "closePanes" }>["undo"],
): WorkspaceState {
  const next = withoutPanes(ws, ids);
  if (!undo || next === ws) return next;
  const closed = ws.tabs.flatMap((tab, index): ClosedTab[] => {
    const panes = tabPaneIds(tab)
      .filter((id) => ids.includes(id))
      .map((id) => ws.panes[id])
      // One that never had a session has nothing to come back to.
      .filter((pane) => pane.everConnected || pane.restored);
    if (panes.length === 0) return [];
    const verdicts = Object.fromEntries(
      panes.map(({ id }) => [id, undo.verdicts[id] ?? ("keepUnseen" as const)]),
    );
    const { id, until } = undo;
    return [{ id, until, tab, index, front: ws.active === tab.id, panes, verdicts }];
  });
  return closed.length > 0 ? withClosed(next, [...(next.closed ?? []), ...closed]) : next;
}

/** A closed pane as it comes back: one without a connection asks for one. */
function comesBack(pane: Pane): Pane {
  return ["connecting", "waiting", "paused"].includes(pane.status.s)
    ? { ...pane, gen: pane.gen + 1, status: { s: "connecting", attempt: 0 } }
    : pane;
}

function reopen(ws: WorkspaceState, wanted: string | undefined, pane?: string): WorkspaceState {
  const id = wanted ?? ws.closed?.at(-1)?.id;
  const comes = (entry: ClosedTab): boolean =>
    pane === undefined ? entry.id === id : entry.panes.some((held) => held.id === pane);
  const back = ws.closed?.filter(comes) ?? [];
  if (back.length === 0) return ws;
  let next = withClosed(
    ws,
    (ws.closed ?? []).filter((entry) => !comes(entry)),
  );
  // From left to right, so that each finds its place as it was.
  for (const entry of back) {
    const panes = entry.panes.map(comesBack);
    const own = new Set(panes.map((pane) => pane.id));
    const there = next.tabs.find((tab) => tab.id === entry.tab.id);
    let tab: TabState;
    if (there) {
      const left = tabPaneIds(there);
      const before = tabPaneIds(entry.tab);
      const same =
        before.length === left.length + own.size &&
        before.every((paneId) => own.has(paneId) || left.includes(paneId));
      let { layout } = same ? entry.tab : there;
      if (!same) {
        for (const pane of panes) {
          layout = splitAt(layout, there.focus, pane.id, "horizontal", `${pane.id}/${entry.id}`);
        }
      }
      tab = { id: there.id, layout, focus: own.has(entry.tab.focus) ? entry.tab.focus : there.focus };
    } else {
      // Another pane of it may have been closed for good since, or ended.
      let layout: LayoutNode | null = entry.tab.layout;
      for (const paneId of tabPaneIds(entry.tab)) {
        if (!own.has(paneId)) layout = layout && removeSession(layout, paneId);
      }
      if (!layout) continue;
      const { zoomed, ...rest } = entry.tab;
      tab = {
        ...rest,
        layout,
        focus: own.has(entry.tab.focus) ? entry.tab.focus : panes[0].id,
        ...(zoomed && own.has(zoomed) && own.size > 1 ? { zoomed } : {}),
      };
    }
    // Those closed with it that stay closed leave no place free.
    const missing = (next.closed ?? []).filter(
      (other) =>
        other.id === entry.id &&
        other.index < entry.index &&
        !next.tabs.some((open) => open.id === other.tab.id),
    ).length;
    const index = entry.index - missing;
    const tabs = there
      ? next.tabs.map((other) => (other.id === tab.id ? tab : other))
      : [...next.tabs.slice(0, index), tab, ...next.tabs.slice(index)];
    next = arranged(
      next,
      next.closed,
      { ...next.panes, ...Object.fromEntries(panes.map((pane) => [pane.id, pane])) },
      tabs,
      entry.front || next.active === undefined ? tab.id : next.active,
    );
  }
  // Somebody who brings one tab back wants to see it.
  return back.length === 1 ? { ...next, active: back[0].tab.id } : next;
}

/** A closed pane whose session ends by itself. */
function endedClosed(
  ws: WorkspaceState,
  sessionId: string,
  at: number,
  end: TerminalEnd | null | undefined,
): WorkspaceState {
  return mapClosed(ws, (pane) => {
    if (pane.sessionId !== sessionId) return pane;
    const goesOn =
      survivesLoss(pane) && (!end || end.kind === "lost" || (end.kind === "exited" && end.mux_alive === true));
    // It connects again when it comes back. Until then nobody sees its shell.
    return goesOn ? { ...pane, status: { s: "waiting", attempt: 1, retryAt: at, why: "" } } : null;
  });
}

function splitAt(
  node: LayoutNode,
  paneId: string,
  added: string,
  orientation: SplitOrientation,
  splitId: string,
): LayoutNode {
  if (node.type === "split") {
    return {
      ...node,
      first: splitAt(node.first, paneId, added, orientation, splitId),
      second: splitAt(node.second, paneId, added, orientation, splitId),
    };
  }
  if (node.sessionId !== paneId) return node;
  return { type: "split", id: splitId, orientation, ratio: 0.5, first: node, second: leaf(added) };
}

function ended(
  ws: WorkspaceState,
  pane: Pane,
  at: number,
  end: TerminalEnd | null | undefined,
  closeOnExit: CloseOnExit,
  left: boolean,
  typed: boolean,
): WorkspaceState {
  // A connection that is closed on this side takes its pane with it, so this
  // is the backend ending a session by itself. Nothing asked for a new one.
  if (pane.status.s !== "connected" || end?.kind === "closed") {
    return pane.status.s === "connected"
      ? withStatus(ws, pane, { s: "ended", status: null, signal: null })
      : ws;
  }
  const lived = at - pane.status.since;
  const { attempts } = pane.status;

  if (!end || end.kind === "lost") {
    if (pane.kind !== "terminal") {
      return withStatus(ws, pane, { s: "ended", status: null, signal: null });
    }
    if (!survivesLoss(pane)) {
      return withStatus(ws, pane, {
        s: "failed",
        what: "lost",
        error: "",
        permanent: true,
        attempts: 0,
      });
    }
    return waitOrGiveUp(ws, pane, lived >= STABLE_MS ? 0 : attempts, at, "");
  }

  if (end.mux_alive === true) return withStatus(ws, pane, { s: "detached" });

  const own = statusIsTheShells(pane);
  const status = own ? end.status : null;
  const signal = own ? end.signal : null;
  // tmux's client ends with 0 when the shell in it was left. Any other status
  // is its own: it has something to say.
  const meant = left && !end.signal && (own || end.status === 0);
  // What came back after a loss had begun long before, and ran on meanwhile.
  const cameBack = attempts > 0 && survivesLoss(pane);
  // A shell without hooks does not say that it was left, but it had started.
  const started = typed && end.status === 0 && !end.signal;
  // A clock that was set back says nothing about how long it lasted.
  if (!meant && !started && !cameBack && lived >= 0 && lived < MIN_LIFETIME_MS) {
    return withStatus(ws, pane, {
      s: "failed",
      what: "start",
      error: status === null ? "" : `exit ${status}`,
      permanent: true,
      attempts,
    });
  }
  // A project's program that came back after a loss ends here without a shell
  // behind it. Its last rows say how it went: they stay to be read.
  const unsaid = cameBack && pane.projectId !== undefined;
  const clean = meant || (end.status === 0 && !end.signal && !unsaid);
  if (closeOnExit === "always" || (closeOnExit === "clean" && clean)) {
    return withoutPanes(ws, [pane.id]);
  }
  return withStatus(ws, pane, { s: "ended", status, signal });
}

function adopt(
  ws: WorkspaceState,
  tabs: readonly TabState[],
  panes: readonly Pane[],
  active: string | undefined,
): WorkspaceState {
  const incoming = new Map(panes.map((pane) => [pane.id, pane]));
  let next = mapClosed(withoutPanes(ws, [...incoming.keys()]), (pane) =>
    incoming.has(pane.id) ? null : pane,
  );
  const placed = new Set<string>();
  for (const tab of tabs) {
    let layout: LayoutNode | null = tab.layout;
    for (const id of tabPaneIds(tab)) {
      if (!incoming.has(id) || placed.has(id)) layout = layout && removeSession(layout, id);
      else placed.add(id);
    }
    if (!layout) continue;
    const ids = collectSessionIds(layout);
    let id = tab.id;
    while (next.tabs.some((entry) => entry.id === id)) id = `${id}+`;
    const { zoomed, ...rest } = tab;
    next = arranged(
      next,
      next.closed,
      { ...next.panes, ...Object.fromEntries(ids.map((paneId) => [paneId, incoming.get(paneId)!])) },
      [
        ...next.tabs,
        {
          ...rest,
          id,
          layout,
          focus: ids.includes(tab.focus) ? tab.focus : ids[0],
          ...(zoomed && ids.includes(zoomed) && ids.length > 1 ? { zoomed } : {}),
        },
      ],
      tab.id === active || next.active === undefined ? id : next.active,
    );
  }
  return next;
}

/** The whole life of a window's tabs. Returns `ws` itself when nothing changes. */
export function tabsReducer(ws: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  if (ws.locked && CONNECTS.includes(action.t)) return ws;
  const next = changed(ws, action);
  if (next === ws) return ws;
  return next.locked ? paused(next) : resumed(next);
}

/** These mean nothing but a new connection. */
const CONNECTS: readonly WorkspaceAction["t"][] = ["retryDue", "retryNow", "networkBack"];

function changed(ws: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.t) {
    case "openTab": {
      if (ws.panes[action.pane.id] || ws.tabs.some((tab) => tab.id === action.tabId)) return ws;
      const tab: TabState = {
        id: action.tabId,
        layout: leaf(action.pane.id),
        focus: action.pane.id,
      };
      return {
        ...withPane(ws, newPane(action.pane, action.at)),
        tabs: [...ws.tabs, tab],
        active: tab.id,
      };
    }
    case "splitPane": {
      const tab = tabOfPane(ws, action.besideId);
      if (!tab || ws.panes[action.pane.id]) return ws;
      return withTab(
        { ...withPane(ws, newPane(action.pane, action.at)), active: tab.id },
        {
          id: tab.id,
          layout: splitAt(
            tab.layout,
            action.besideId,
            action.pane.id,
            action.orientation,
            action.splitId,
          ),
          focus: action.pane.id,
        },
      );
    }
    case "opened": {
      const pane = ws.panes[action.id];
      if (!pane || pane.gen !== action.gen || pane.status.s !== "connecting") return ws;
      return withPane(ws, {
        ...pane,
        ...filled(action.facts ?? {}),
        sessionId: action.sessionId,
        everConnected: true,
        status: { s: "connected", since: action.at, attempts: pane.status.attempt },
      });
    }
    case "openFailed": {
      const pane = ws.panes[action.id];
      if (!pane || pane.gen !== action.gen || pane.status.s !== "connecting") return ws;
      const { attempt } = pane.status;
      // Only an attempt made by itself is followed by another: somebody who
      // asked for a connection is told, and asks again.
      if (attempt === 0 || action.permanent) {
        return withStatus(ws, pane, {
          s: "failed",
          what: attempt === 0 ? "connect" : "lost",
          error: action.error,
          permanent: Boolean(action.permanent),
          attempts: attempt,
          ...(action.behindLock ? { behindLock: true } : {}),
        });
      }
      return waitOrGiveUp(ws, pane, attempt, action.at, action.error);
    }
    case "ended": {
      const pane = paneOfSession(ws, action.sessionId);
      return pane
        ? ended(ws, pane, action.at, action.end, action.closeOnExit ?? "clean", action.left ?? false, action.typed ?? false)
        : endedClosed(ws, action.sessionId, action.at, action.end);
    }
    case "retryDue": {
      const pane = ws.panes[action.id];
      if (pane?.status.s !== "waiting" || pane.status.retryAt !== action.retryAt) return ws;
      return connectAgain(ws, pane, pane.status.attempt);
    }
    case "retryNow": {
      const pane = ws.panes[action.id];
      if (!pane || pane.status.s === "connected" || pane.status.s === "connecting") {
        return ws;
      }
      // Not waiting any longer does not end the attempts that follow.
      return connectAgain(ws, pane, pane.status.s === "waiting" ? pane.status.attempt : 0);
    }
    case "networkBack": {
      let next = ws;
      for (const pane of Object.values(ws.panes)) {
        const { status } = pane;
        if (status.s === "waiting") next = connectAgain(next, pane, status.attempt);
        else if (
          status.s === "failed" &&
          !status.permanent &&
          survivesLoss(pane) &&
          (pane.everConnected || pane.restored)
        ) {
          // An attempt made by itself: one that fails waits again.
          next = connectAgain(next, pane, 1);
        }
      }
      return next;
    }
    case "lock":
      if (ws.locked) return ws;
      return { ...mapClosed(ws, (pane) => (pane.kind === "local" ? pane : null)), locked: true };
    case "unlock": {
      const { locked, ...rest } = ws;
      return locked ? rest : ws;
    }
    case "focusPane": {
      const tab = tabOfPane(ws, action.id);
      if (!tab) return ws;
      const { zoomed, ...rest } = tab;
      const next: TabState = {
        ...rest,
        focus: action.id,
        ...(zoomed === action.id ? { zoomed } : {}),
      };
      if (ws.active === tab.id && tab.focus === action.id && zoomed === next.zoomed) return ws;
      return { ...withTab(ws, next), active: tab.id };
    }
    case "selectTab":
      return ws.active !== action.tabId && ws.tabs.some((tab) => tab.id === action.tabId)
        ? { ...ws, active: action.tabId }
        : ws;
    case "toggleZoom":
    case "unzoom": {
      const tab = activeTabOf(ws);
      if (!tab) return ws;
      const { zoomed, ...rest } = tab;
      if (zoomed) return withTab(ws, rest);
      if (action.t === "unzoom" || tab.layout.type !== "split") return ws;
      return withTab(ws, { ...rest, zoomed: tab.focus });
    }
    case "resizeSplit": {
      const tab = ws.tabs.find((entry) => hasSplit(entry.layout, action.splitId));
      return tab
        ? withTab(ws, { ...tab, layout: setSplitRatio(tab.layout, action.splitId, action.ratio) })
        : ws;
    }
    case "closePanes":
      return closePanes(ws, action.ids, action.undo);
    case "reopen":
      return reopen(ws, action.id, action.pane);
    case "letGo": {
      const left = ws.closed?.filter((entry) => entry.id !== action.id);
      return left && left.length !== ws.closed?.length ? withClosed(ws, left) : ws;
    }
    case "handOver": {
      const tab = ws.tabs.find((entry) => entry.id === action.tabId);
      return tab ? withoutPanes(ws, tabPaneIds(tab)) : ws;
    }
    case "adopt":
      return adopt(ws, action.tabs, action.panes, action.active);
    case "noteSession": {
      const pane = paneOfSession(ws, action.sessionId);
      if (!pane) return ws;
      const isNew = Object.entries(action.facts).some(
        ([key, value]) => pane[key as keyof Pane] !== value,
      );
      return isNew ? withPane(ws, { ...pane, ...filled(action.facts) }) : ws;
    }
  }
}

function hasSplit(node: LayoutNode, splitId: string): boolean {
  return (
    node.type === "split" &&
    (node.id === splitId || hasSplit(node.first, splitId) || hasSplit(node.second, splitId))
  );
}

// --- What follows from a change ---------------------------------------------

export type Effect =
  /** Open a session for the pane and report back for this `gen`. */
  | { do: "connect"; id: string; gen: number }
  /** Report `retryDue` at `retryAt`. */
  | { do: "wait"; id: string; retryAt: number }
  /** The pane's session is over, and the pane is still there. */
  | { do: "over"; pane: Pane }
  /** The pane shows another session now; this is the pane as it was. */
  | { do: "replaced"; pane: Pane }
  /** The pane was closed and can come back. It stops trying to connect. */
  | { do: "hidden"; pane: Pane }
  /** Report `letGo` at `until`. */
  | { do: "hold"; id: string; until: number }
  /** The pane is gone; this is what it was, and what becomes of its shell. */
  | { do: "gone"; pane: Pane; verdict?: CloseVerdict };

/** Every pane, from the one that the user waits for on. */
function frontFirst(ws: WorkspaceState): Pane[] {
  const front = activeTabOf(ws);
  const rank = (pane: Pane): number =>
    pane.id === front?.focus ? 0 : front && tabPaneIds(front).includes(pane.id) ? 1 : 2;
  return panesInOrder(ws).sort((a, b) => rank(a) - rank(b));
}

/** What has to be done to get from `prev` to `next`, each thing exactly once. */
export function planEffects(prev: WorkspaceState, next: WorkspaceState): Effect[] {
  if (prev.panes === next.panes && prev.closed === next.closed) return [];
  const effects: Effect[] = [];
  const held = new Map(closedPanes(next).map((pane) => [pane.id, pane]));
  const verdicts = Object.assign({}, ...(prev.closed ?? []).map((entry) => entry.verdicts)) as Record<
    string,
    CloseVerdict
  >;
  for (const pane of [...Object.values(prev.panes), ...closedPanes(prev)]) {
    const after = next.panes[pane.id] ?? held.get(pane.id);
    if (!after) {
      const verdict = verdicts[pane.id];
      effects.push(verdict ? { do: "gone", pane, verdict } : { do: "gone", pane });
    } else if (after === pane) {
      if (held.has(pane.id) && prev.panes[pane.id]) effects.push({ do: "hidden", pane });
    } else if (pane.sessionId !== undefined && after.sessionId !== pane.sessionId) {
      effects.push({ do: "replaced", pane });
    } else if (pane.status.s === "connected" && after.status.s !== "connected") {
      effects.push({ do: "over", pane: after });
    }
  }
  for (const pane of frontFirst(next)) {
    const before = prev.panes[pane.id];
    if (before === pane) continue;
    const { status } = pane;
    if (status.s === "connecting" && before?.gen !== pane.gen) {
      effects.push({ do: "connect", id: pane.id, gen: pane.gen });
    } else if (
      status.s === "waiting" &&
      (before?.status.s !== "waiting" || before.status.retryAt !== status.retryAt)
    ) {
      effects.push({ do: "wait", id: pane.id, retryAt: status.retryAt });
    }
  }
  const known = new Set(prev.closed?.map((entry) => entry.id));
  for (const { id, until } of next.closed ?? []) {
    if (known.has(id)) continue;
    known.add(id);
    effects.push({ do: "hold", id, until });
  }
  return effects;
}
