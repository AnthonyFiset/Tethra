/**
 * What a window notes of its tabs, and the tabs that come out of that note:
 * after a relaunch, and after the page was loaded anew while the sessions went
 * on in the backend.
 *
 * Each window has a note of its own. It names hosts, projects and tmux
 * sessions by their ids and holds nothing that a terminal has shown: no
 * output, no title, no command line. The one path in it is a directory on this
 * computer that the pane's own shell has vouched for. What a tab is called
 * comes from the vault when it is read.
 *
 * Reading is strict about each part and lenient about the whole: a pane that
 * makes no sense is left out, and the others come as they were.
 */
import type { HostSummaryDto, OpenSessionsDto, ProjectSummaryDto } from "../lib/ipc";
import { type LayoutNode, collectSessionIds, leaf, removeSession } from "../terminal/layout";
import { type Pane, type PaneKind, type TabState, type WorkspaceState, closedPanes } from "./tabState";

const KEY = "tethra.workspace.v2.";
/** What versions before this one wrote: a flat list, for all windows. */
const KEY_V1 = "tethra.openTabs";

type Size = { cols: number; rows: number };

export interface PaneRecord {
  id: string;
  kind: PaneKind;
  hostId: string;
  muxName?: string;
  projectId?: string;
  /** The host keeps its session, although it has no name here. */
  keepsSession?: true;
  /** Good for as long as the app runs. */
  sessionId?: string;
  /** Its client at the tmux session, see `Pane.client`. */
  client?: string;
  size?: Size;
  /** Where its shell on this computer was. */
  startIn?: string;
}

export interface WindowRecord {
  /** The run of the app that wrote it. */
  run: string;
  tabs: TabState[];
  panes: PaneRecord[];
  active?: string;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

// --- Writing -----------------------------------------------------------------

/** The note of a window, as text. The same tabs give the same text. */
export function workspaceRecord(
  ws: WorkspaceState,
  run: string,
  facts: {
    /** The directory that the session's own shell on this computer is in. */
    directoryOf: (sessionId: string) => string | undefined;
    sizeOf: (paneId: string) => Size | undefined;
  },
): string {
  const tabs: TabState[] = [];
  const panes: PaneRecord[] = [];
  for (const tab of ws.tabs) {
    // A shell that is gone has nothing to come back to.
    const stays = (id: string): boolean => ws.panes[id].status.s !== "ended";
    const kept = reduced(tab, stays);
    if (!kept) continue;
    tabs.push(kept);
    for (const id of collectSessionIds(kept.layout)) {
      const pane = ws.panes[id];
      const { kind, hostId, muxName, projectId, sessionId, client } = pane;
      panes.push({
        id,
        kind,
        hostId,
        muxName,
        projectId,
        keepsSession: pane.keepsSession || undefined,
        sessionId,
        client,
        size: facts.sizeOf(id),
        startIn: startsIn(pane, facts.directoryOf),
      });
    }
  }
  return JSON.stringify({ run, tabs, panes, active: ws.active } satisfies WindowRecord);
}

/**
 * Where a pane begins when it is opened again: the directory that its own shell
 * on this computer has vouched for, or what is known of that from before.
 */
export function startsIn(
  { kind, projectId, sessionId, startIn }: Pane,
  directoryOf: (sessionId: string) => string | undefined,
): string | undefined {
  if (kind !== "local" || projectId) return undefined;
  return (sessionId && directoryOf(sessionId)) || startIn;
}

export function writeRecord(label: string, text: string, store: Store = localStorage): void {
  store.setItem(KEY + label, text);
  store.removeItem(KEY_V1);
}

export function dropRecords(labels: readonly string[], store: Store = localStorage): void {
  for (const label of labels) store.removeItem(KEY + label);
}

/** A tab without the panes that `stays` is false for, or nothing if none is left. */
function reduced(tab: TabState, stays: (id: string) => boolean): TabState | undefined {
  let layout: LayoutNode | null = tab.layout;
  const all = collectSessionIds(tab.layout);
  for (const id of all) if (!stays(id)) layout = layout && removeSession(layout, id);
  if (!layout) return undefined;
  const left = collectSessionIds(layout);
  const place = all.indexOf(tab.focus);
  const beside = all.slice(0, Math.max(0, place)).reverse().find((id) => left.includes(id));
  return {
    id: tab.id,
    layout,
    focus: left.includes(tab.focus) ? tab.focus : (beside ?? left[0]),
    ...(tab.zoomed && left.length > 1 && left.includes(tab.zoomed) ? { zoomed: tab.zoomed } : {}),
  };
}

// --- Reading -----------------------------------------------------------------

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

const text = (value: unknown, max = 200): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

/** The depth of a layout that nobody has made by hand. */
const DEEPEST = 32;

function readLayout(value: unknown, isPane: (id: string) => boolean, depth = 0): LayoutNode | null {
  const node = fieldsOf(value);
  if (node.type === "leaf") {
    const id = text(node.sessionId);
    return id && isPane(id) ? leaf(id) : null;
  }
  if (node.type !== "split" || depth > DEEPEST) return null;
  const first = readLayout(node.first, isPane, depth + 1);
  const second = readLayout(node.second, isPane, depth + 1);
  if (!first || !second) return first ?? second;
  const ratio = typeof node.ratio === "number" && Number.isFinite(node.ratio) ? node.ratio : 0.5;
  return {
    type: "split",
    id: text(node.id) ?? crypto.randomUUID(),
    orientation: node.orientation === "vertical" ? "vertical" : "horizontal",
    ratio: Math.min(0.85, Math.max(0.15, ratio)),
    first,
    second,
  };
}

function readPane(value: unknown): PaneRecord | undefined {
  const { kind, size, startIn, ...fields } = fieldsOf(value);
  const id = text(fields.id);
  const hostId = text(fields.hostId);
  if (!id || !hostId) return undefined;
  if (kind !== "terminal" && kind !== "local" && kind !== "sftp") return undefined;
  const { cols, rows } = fieldsOf(size) as Partial<Size>;
  const counts = (count: unknown): boolean =>
    Number.isInteger(count) && (count as number) > 0 && (count as number) <= 10_000;
  const directory = kind === "local" ? text(startIn, 4096) : undefined;
  return {
    id,
    kind,
    hostId,
    // The backend takes no other name, and would refuse the whole pane.
    muxName: text(fields.muxName, 64)?.match(/^[\w.-]+$/)?.[0],
    projectId: text(fields.projectId),
    keepsSession: fields.keepsSession === true || undefined,
    sessionId: text(fields.sessionId),
    client: text(fields.client),
    size: counts(cols) && counts(rows) ? { cols: cols!, rows: rows! } : undefined,
    startIn: directory?.startsWith("/") && !/\p{Cc}/u.test(directory) ? directory : undefined,
  };
}

/** The tabs in a note, as far as they make sense. */
export function parseRecord(raw: string | null): WindowRecord | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (Array.isArray(value)) return fromVersion1(value);
  const fields = fieldsOf(value);
  if (!Array.isArray(fields.tabs) || !Array.isArray(fields.panes)) return undefined;
  const known = new Map<string, PaneRecord>();
  for (const entry of fields.panes) {
    const pane = readPane(entry);
    if (pane && !known.has(pane.id)) known.set(pane.id, pane);
  }
  const tabs: TabState[] = [];
  const placed = new Set<string>();
  for (const entry of fields.tabs) {
    const { id: tabId, layout: nodes, focus, zoomed } = fieldsOf(entry);
    const id = text(tabId) ?? crypto.randomUUID();
    const layout = readLayout(nodes, (pane) => {
      if (!known.has(pane) || placed.has(pane)) return false;
      placed.add(pane);
      return true;
    });
    if (!layout || tabs.some((tab) => tab.id === id)) continue;
    const ids = collectSessionIds(layout);
    const tab = { id, layout, focus: text(focus) ?? ids[0], zoomed: text(zoomed) };
    tabs.push(reduced({ ...tab, focus: ids.includes(tab.focus) ? tab.focus : ids[0] }, () => true)!);
  }
  const inTabs = new Set(tabs.flatMap((tab) => collectSessionIds(tab.layout)));
  return {
    run: text(fields.run) ?? "",
    tabs,
    panes: [...known.values()].filter((pane) => inTabs.has(pane.id)),
    active: text(fields.active),
  };
}

function fromVersion1(list: unknown[]): WindowRecord {
  const record: WindowRecord = { run: "", tabs: [], panes: [] };
  for (const entry of list) {
    const fields = fieldsOf(entry);
    const kind = fields.hostId === "local" ? "local" : "terminal";
    const id = crypto.randomUUID();
    const pane = readPane({ ...fields, id, kind });
    if (!pane) continue;
    record.panes.push(pane);
    record.tabs.push({ id: crypto.randomUUID(), layout: leaf(id), focus: id });
  }
  // The last one opened was the one in front.
  record.active = record.tabs.at(-1)?.id;
  return record;
}

/**
 * The notes that the window `label` goes by: its own, and for the main window
 * also those of windows that are no longer there. Only the main window is
 * opened again by itself.
 */
export function readRecords(
  label: string,
  windows: readonly string[],
  store: Store = localStorage,
): { records: WindowRecord[]; gone: string[] } {
  const own = parseRecord(store.getItem(KEY + label));
  if (label !== "main") return { records: own ? [own] : [], gone: [] };
  const keys = Array.from({ length: store.length }, (_, at) => store.key(at) ?? "");
  const gone = keys
    .filter((key) => key.startsWith(KEY))
    .map((key) => key.slice(KEY.length))
    .filter((other) => other !== label && !windows.includes(other))
    .sort();
  const first = own ?? parseRecord(store.getItem(KEY_V1));
  const others = gone.map((other) => parseRecord(store.getItem(KEY + other)));
  return { records: [first, ...others].filter((record) => record !== undefined), gone };
}

// --- The tabs that come out of it ----------------------------------------------

export interface RevivalFacts {
  open: OpenSessionsDto;
  hosts: readonly Pick<HostSummaryDto, "id" | "label" | "color">[];
  projects: readonly Pick<ProjectSummaryDto, "id" | "name" | "location">[];
  /** Whether the tabs of an earlier run are wanted. */
  restore: boolean;
  /** This account's home directory, once it is known. */
  home?: string;
  /** The colour of what runs on this computer. */
  localColor: string;
  now: number;
}

export interface Revival {
  tabs: TabState[];
  panes: Pane[];
  active?: string;
  /** The panes among them that go on with the session they had. */
  taken: { paneId: string; sessionId: string; native: boolean }[];
  /** The size that each pane's terminal had, by pane. */
  sizes: Record<string, Size>;
  /** Sessions that this window had and that no tab goes on with. */
  unclaimed: OpenSessionsDto["sessions"];
}

/**
 * What a window shows when its page begins. A pane takes back the session it
 * had if that is still open here. The client of a tmux session is the
 * exception: another one gets the history with it, which this one has shown to
 * a page that is gone.
 */
export function revive(records: readonly WindowRecord[], facts: RevivalFacts): Revival {
  const { open, home, now } = facts;
  const result: Revival = { tabs: [], panes: [], taken: [], sizes: {}, unclaimed: [] };
  const sessions = new Map(open.sessions.filter(({ ours }) => ours).map((one) => [one.id, one]));
  const seen = new Set<string>();
  for (const record of records) {
    const sameRun = record.run === open.run;
    if (!sameRun && !facts.restore) continue;
    const made = new Map<string, Pane>();
    for (const pane of record.panes) {
      const name = nameOf(pane, facts);
      // Moved from one window to the other just then: it is in both notes.
      if (!name || seen.has(pane.id)) continue;
      seen.add(pane.id);
      const session = sameRun && pane.sessionId ? sessions.get(pane.sessionId) : undefined;
      const takes = session && session.kind === pane.kind && (session.native || !session.inTmux);
      const { sessionId, size, ...noted } = pane;
      if (takes) {
        sessions.delete(session.id);
        result.taken.push({ paneId: pane.id, sessionId: session.id, native: session.native });
      }
      if (size) result.sizes[pane.id] = size;
      const keeps = pane.kind === "terminal" && Boolean(pane.muxName || pane.keepsSession);
      made.set(pane.id, {
        ...filled(noted),
        ...name,
        ...(pane.kind === "sftp" && home ? { localPath: home } : {}),
        ...(takes ? { sessionId } : {}),
        ...(keeps ? { restored: true } : {}),
        gen: 1,
        everConnected: Boolean(takes),
        status: takes
          ? { s: "connected", since: now, attempts: 0 }
          : { s: "connecting", attempt: 0 },
      });
    }
    for (const tab of record.tabs) {
      const kept = reduced(tab, (id) => made.has(id));
      if (!kept) continue;
      result.tabs.push(kept);
      if (tab.id === record.active) result.active ??= kept.id;
    }
    result.panes.push(...made.values());
  }
  result.active ??= result.tabs.at(-1)?.id;
  result.unclaimed = [...sessions.values()];
  return result;
}

/**
 * Which of the sessions that no tab has come back to are closed. The user may
 * have opened a tab before the notes were read: its session is open as well,
 * and while one is being opened nobody here can tell it from the others.
 */
export function leftOver(
  unclaimed: Revival["unclaimed"],
  ws: WorkspaceState,
): Revival["unclaimed"] {
  const panes = [...Object.values(ws.panes), ...closedPanes(ws)];
  if (panes.some(({ status }) => status.s === "connecting")) return [];
  return unclaimed.filter(({ id }) => !panes.some((pane) => pane.sessionId === id));
}

/** What the vault calls it. Without a name there, the pane has nothing to show. */
function nameOf(
  { kind, hostId, projectId }: PaneRecord,
  { hosts, projects, localColor }: RevivalFacts,
): Pick<Pane, "title" | "color"> | undefined {
  const host = hosts.find((entry) => entry.id === hostId);
  if (kind !== "local" && !host) return undefined;
  const color = host ? host.color : localColor;
  if (projectId) {
    const project = projects.find((entry) => entry.id === projectId);
    return project && { title: project.name, color };
  }
  if (!host) return { title: "Local", color };
  return { title: kind === "sftp" ? `${host.label} files` : host.label, color };
}

function filled<T extends object>(fields: T): T {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as T;
}
