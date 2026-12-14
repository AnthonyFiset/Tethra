import * as RadixDialog from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import {
  AppWindow,
  CircleStop,
  Columns2,
  DownloadCloud,
  FolderKanban,
  FolderOpen,
  LayoutGrid,
  Lock,
  Maximize2,
  PanelsTopLeft,
  Plus,
  Radio,
  RefreshCw,
  Rows2,
  Settings,
  Sparkles,
  SquareSplitHorizontal,
  TerminalSquare,
  Undo2,
  Search as SearchIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type {
  HostSummaryDto,
  ProjectSummaryDto,
  RunningSessionSummaryDto,
} from "../lib/ipc";
import {
  SETTINGS_PALETTE_ENTRIES,
  type SettingsSectionId,
} from "./SettingsModal";
import { SURFACE_LABELS, type SurfaceId } from "../surfaces/SurfaceShell";
import { HostAvatar } from "./HostAvatar";
import { useChrome } from "../lib/ChromeContext";
import { paneModLabel, splitKeyLabels } from "../lib/chrome";
import type { PaneDirection } from "../terminal/pure/keyTable";

const PANE_WAYS: ReadonlyArray<readonly [PaneDirection, string, string]> = [
  ["left", "on the left", "←"],
  ["right", "on the right", "→"],
  ["up", "above", "↑"],
  ["down", "below", "↓"],
];

interface CommandPaletteProps {
  open: boolean;
  hosts: HostSummaryDto[];
  projects: ProjectSummaryDto[];
  runningSessions: RunningSessionSummaryDto[];
  canSplit: boolean;
  zoomed: boolean;
  inWorkspace: boolean;
  hasWorkspaceTabs: boolean;
  onOpenChange: (open: boolean) => void;
  onConnect: (host: HostSummaryDto) => void;
  onFiles: (host: HostSummaryDto) => void;
  onOpenProject: (project: ProjectSummaryDto) => void;
  onReattach: (session: RunningSessionSummaryDto) => void;
  onSessions: (host: HostSummaryDto) => void;
  /** The pane in use is in view. */
  canClose: boolean;
  /** Its host can go on with its session. */
  canKeep: boolean;
  canReopen: boolean;
  onCloseTab: (wish: "close" | "detach" | "end") => void;
  onReopenTab: () => void;
  onLocal: () => void;
  onGoLauncher: () => void;
  onGoWorkspace: () => void;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onToggleZoom: () => void;
  /** The tab in front has more than one pane. */
  onGoToPane?: (direction: PaneDirection) => void;
  onNewWindow: () => void;
  onMoveToNewWindow: () => void;
  onAddHost: () => void;
  onAddProject: () => void;
  onImport: () => void;
  onSync: () => void;
  onSettings: (section?: SettingsSectionId) => void;
  onAssistSettings: () => void;
  onOpenSurface: (surface: SurfaceId) => void;
  onLock: () => void;
  agentLabel?: (agentId: string | null | undefined) => string;
}

export function CommandPalette({
  open,
  hosts,
  projects,
  runningSessions,
  canSplit,
  zoomed,
  inWorkspace,
  hasWorkspaceTabs,
  onOpenChange,
  onConnect,
  onFiles,
  onOpenProject,
  onReattach,
  onSessions,
  canClose,
  canKeep,
  canReopen,
  onCloseTab,
  onReopenTab,
  onLocal,
  onGoLauncher,
  onGoWorkspace,
  onSplitRight,
  onSplitDown,
  onToggleZoom,
  onGoToPane,
  onNewWindow,
  onMoveToNewWindow,
  onAddHost,
  onAddProject,
  onImport,
  onSync,
  onSettings,
  onAssistSettings,
  onOpenSurface,
  onLock,
  agentLabel = (id) => id ?? "agent",
}: CommandPaletteProps): React.JSX.Element {
  const chrome = useChrome();
  const split = splitKeyLabels(chrome);
  function run(action: () => void) {
    onOpenChange(false);
    action();
  }

  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px]" />
        <RadixDialog.Content
          aria-label="Command palette"
          className="fixed top-[14%] left-1/2 z-50 flex max-h-[70vh] w-[calc(100vw-32px)] max-w-[640px] -translate-x-1/2 flex-col overflow-hidden rounded-[14px] border border-line-strong bg-elevated shadow-2xl shadow-shade"
        >
          <RadixDialog.Title className="sr-only">
            Command palette
          </RadixDialog.Title>
          <Command
            loop
            className="flex min-h-0 flex-1 flex-col"
            filter={(value, search) => {
              if (!search) return 1;
              return value.toLowerCase().includes(search.toLowerCase()) ? 1 : 0;
            }}
          >
            <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-4">
              <SearchIcon size={16} className="shrink-0 text-fg-subtle" />
              <Command.Input
                autoFocus
                placeholder="Search hosts, projects, and commands…"
                className="h-full min-w-0 flex-1 bg-transparent text-[14.5px] text-ellipsis text-fg outline-none placeholder:text-fg-subtle"
              />
              <kbd className="max-[400px]:hidden rounded-md border border-line px-1.5 py-0.5 font-sans text-[10px] text-fg-subtle">
                esc
              </kbd>
            </div>
            <Command.List className="min-h-0 flex-1 overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-8 text-center text-ui text-fg-subtle">
                No matching command
              </Command.Empty>

              <Group heading="Navigate">
                {inWorkspace && (
                  <Item
                    value="launcher dashboard home escape"
                    icon={<LayoutGrid size={15} />}
                    detail="⌘Esc"
                    onSelect={() => run(onGoLauncher)}
                  >
                    Back to Launcher
                  </Item>
                )}
                {!inWorkspace && hasWorkspaceTabs && (
                  <Item
                    value="workspace tabs panels escape"
                    icon={<PanelsTopLeft size={15} />}
                    detail="⌘Esc"
                    onSelect={() => run(onGoWorkspace)}
                  >
                    Back to Workspace
                  </Item>
                )}
                <Item
                  value="new local terminal shell"
                  icon={<TerminalSquare size={15} />}
                  detail="Open your default shell"
                  onSelect={() => run(onLocal)}
                >
                  New local terminal
                </Item>
                {inWorkspace && (
                  <>
                    <Item
                      value="split right pane vertical"
                      icon={<Columns2 size={15} />}
                      detail={split.right}
                      onSelect={() => run(onSplitRight)}
                    >
                      Split right
                    </Item>
                    <Item
                      value="split down pane horizontal"
                      icon={<Rows2 size={15} />}
                      detail={split.down}
                      onSelect={() => run(onSplitDown)}
                    >
                      Split down
                    </Item>
                    <Item
                      value="zoom pane maximize"
                      icon={<Maximize2 size={15} />}
                      detail={zoomed ? "Exit zoom" : "Zoom focused pane"}
                      onSelect={() => run(onToggleZoom)}
                    >
                      {zoomed ? "Exit zoom" : "Zoom pane"}
                    </Item>
                    {onGoToPane &&
                      PANE_WAYS.map(([direction, label, arrow]) => (
                        <Item
                          key={direction}
                          value={`go to pane ${label} focus ${direction}`}
                          icon={<SquareSplitHorizontal size={15} />}
                          detail={`${paneModLabel(chrome)}${arrow}`}
                          onSelect={() => run(() => onGoToPane(direction))}
                        >
                          Go to the pane {label}
                        </Item>
                      ))}
                    <Item
                      value="move tab to new window"
                      icon={<AppWindow size={15} />}
                      detail={canSplit ? "Detach focused tab" : "No tab selected"}
                      onSelect={() => run(onMoveToNewWindow)}
                    >
                      Move tab to new window
                    </Item>
                  </>
                )}
                {canReopen && (
                  <Item
                    value="reopen closed tab undo close"
                    icon={<Undo2 size={15} />}
                    detail="⇧⌘T"
                    onSelect={() => run(onReopenTab)}
                  >
                    Reopen closed tab
                  </Item>
                )}
                {canClose && canKeep && (
                  <>
                    <Item
                      value="close tab keep session running detach"
                      icon={<Radio size={15} />}
                      detail="It goes on at its host"
                      onSelect={() => run(() => onCloseTab("detach"))}
                    >
                      Close tab, keep session running
                    </Item>
                    <Item
                      value="end session and close tab kill"
                      icon={<CircleStop size={15} />}
                      detail="Whatever runs in it ends"
                      onSelect={() => run(() => onCloseTab("end"))}
                    >
                      End session and close tab
                    </Item>
                  </>
                )}
                <Item
                  value="new window workspace"
                  icon={<AppWindow size={15} />}
                  detail="Empty workspace window"
                  onSelect={() => run(onNewWindow)}
                >
                  New window
                </Item>
              </Group>

              {runningSessions.length > 0 && (
                <Group heading="Resume">
                  {runningSessions.map((session) => (
                    <Item
                      key={session.id}
                      value={`resume reattach running ${session.projectName} ${session.hostLabel} ${session.agentId ?? ""}`}
                      icon={<Radio size={15} />}
                      detail={`${agentLabel(session.agentId)} · ${session.hostLabel}`}
                      onSelect={() => run(() => onReattach(session))}
                    >
                      Resume {session.projectName}
                    </Item>
                  ))}
                </Group>
              )}

              {projects.length > 0 && (
                <Group heading="Projects">
                  {projects.map((project) => (
                    <Item
                      key={project.id}
                      value={`open project ${project.name} ${project.defaultAgent ?? ""}`}
                      icon={<FolderKanban size={15} />}
                      detail={agentLabel(project.defaultAgent ?? "shell")}
                      onSelect={() => run(() => onOpenProject(project))}
                    >
                      Open {project.name}
                    </Item>
                  ))}
                </Group>
              )}

              {hosts.length > 0 && (
                <Group heading="Hosts">
                  {hosts.map((host) => (
                    <Item
                      key={`connect-${host.id}`}
                      value={`connect ssh terminal ${host.label} ${host.hostname} ${host.username} ${host.tags.join(" ")}`}
                      icon={
                        <HostAvatar
                          label={host.label}
                          color={host.color}
                          size="sm"
                        />
                      }
                      detail={`${host.username}@${host.hostname}:${host.port}`}
                      onSelect={() => run(() => onConnect(host))}
                    >
                      Connect to {host.label}
                    </Item>
                  ))}
                  {hosts.map((host) => (
                    <Item
                      key={`files-${host.id}`}
                      value={`browse sftp files ${host.label} ${host.hostname}`}
                      icon={<FolderOpen size={15} />}
                      detail="Open SFTP browser"
                      onSelect={() => run(() => onFiles(host))}
                    >
                      Browse {host.label}
                    </Item>
                  ))}
                  {hosts.map((host) => (
                    <Item
                      key={`sessions-${host.id}`}
                      value={`sessions running reattach tmux ${host.label} ${host.hostname}`}
                      icon={<Radio size={15} />}
                      detail="Reattach or end"
                      onSelect={() => run(() => onSessions(host))}
                    >
                      Sessions on {host.label}
                    </Item>
                  ))}
                </Group>
              )}

              <Group heading="Manage">
                <Item
                  value="add host new server"
                  icon={<Plus size={15} />}
                  detail="Create an encrypted host record"
                  onSelect={() => run(onAddHost)}
                >
                  Add host
                </Item>
                <Item
                  value="add new project workspace"
                  icon={<FolderKanban size={15} />}
                  detail="Host · path · default agent"
                  onSelect={() => run(onAddProject)}
                >
                  New project
                </Item>
                <Item
                  value="import ssh config"
                  icon={<DownloadCloud size={15} />}
                  detail="Read ~/.ssh/config"
                  onSelect={() => run(onImport)}
                >
                  Import SSH config
                </Item>
                {(Object.keys(SURFACE_LABELS) as SurfaceId[]).map((id) => (
                  <Item
                    key={`goto-${id}`}
                    value={`go to ${SURFACE_LABELS[id]} surface ${id}`}
                    icon={
                      id === "assist" ? (
                        <Sparkles size={15} />
                      ) : id === "vault" ? (
                        <RefreshCw size={15} />
                      ) : (
                        <Settings size={15} />
                      )
                    }
                    detail="Open surface"
                    onSelect={() => run(() => onOpenSurface(id))}
                  >
                    Go to: {SURFACE_LABELS[id]}
                  </Item>
                ))}
                <Item
                  value="vault sync folder http sync server"
                  icon={<RefreshCw size={15} />}
                  detail="Share hosts across devices"
                  onSelect={() => run(onSync)}
                >
                  Vault sync
                </Item>
                <Item
                  value="assist providers api keys openrouter ollama anthropic openai models"
                  icon={<Sparkles size={15} />}
                  detail="Paste key · Test · pick model"
                  onSelect={() => run(onAssistSettings)}
                >
                  Assist providers
                </Item>
                <Item
                  value="settings preferences options"
                  icon={<Settings size={15} />}
                  detail="⌘,"
                  onSelect={() => run(() => onSettings("general"))}
                >
                  Settings
                </Item>
                <Item
                  value="lock vault security"
                  icon={<Lock size={15} />}
                  detail="Close remote sessions"
                  onSelect={() => run(onLock)}
                >
                  Lock vault
                </Item>
              </Group>

              <Group heading="Settings">
                {SETTINGS_PALETTE_ENTRIES.map((entry) => (
                  <Item
                    key={entry.id}
                    value={entry.value}
                    icon={<Settings size={15} />}
                    detail="Open section"
                    onSelect={() =>
                      run(() => onSettings(entry.id as SettingsSectionId))
                    }
                  >
                    {entry.label}
                  </Item>
                ))}
              </Group>
            </Command.List>
            <div className="flex shrink-0 items-center gap-4 border-t border-line px-4 py-2 text-[10.5px] text-fg-subtle">
              <span className="flex items-center gap-1.5">
                <kbd className="rounded border border-line px-1 py-px">↑↓</kbd>
                navigate
              </span>
              <span className="flex items-center gap-1.5">
                <kbd className="rounded border border-line px-1 py-px">↵</kbd>
                run
              </span>
              <span className="ml-auto font-mono">Tethra</span>
            </div>
          </Command>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

function Group({
  heading,
  children,
}: {
  heading: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <Command.Group
      heading={heading}
      className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.1em] [&_[cmdk-group-heading]]:text-fg-subtle [&_[cmdk-group-heading]]:uppercase"
    >
      {children}
    </Command.Group>
  );
}

function Item({
  value,
  icon,
  detail,
  onSelect,
  children,
}: {
  value: string;
  icon: ReactNode;
  detail: string;
  onSelect: () => void;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-ui text-fg-muted select-none data-[selected=true]:bg-active data-[selected=true]:text-fg [&_svg]:text-fg-subtle data-[selected=true]:[&_svg]:text-accent"
    >
      <span className="grid w-5 shrink-0 place-items-center">{icon}</span>
      <span className="truncate">{children}</span>
      <span className="ml-auto truncate pl-3 text-micro text-fg-subtle group-data-[selected=true]:text-fg-muted">
        {detail}
      </span>
    </Command.Item>
  );
}
