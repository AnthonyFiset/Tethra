import { getVersion, setTheme } from "@tauri-apps/api/app";
import { Channel, invoke } from "@tauri-apps/api/core";
import { emit, listen as listenInPage, type UnlistenFn } from "@tauri-apps/api/event";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  WebviewWindow,
  getCurrentWebviewWindow,
} from "@tauri-apps/api/webviewWindow";
import {
  isPermissionGranted as notificationPermissionGranted,
  onAction as onNotificationAction,
  requestPermission as requestNotificationPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import type { AgentSpecDto } from "./generated/AgentSpecDto";
import type { ApiKeySummaryDto } from "./generated/ApiKeySummaryDto";
import type { AssistAskResultDto } from "./generated/AssistAskResultDto";
import type { AssistBuiltinStatusDto } from "./generated/AssistBuiltinStatusDto";
import type { AssistDeltaDto } from "./generated/AssistDeltaDto";
import type { AssistExplainResultDto } from "./generated/AssistExplainResultDto";
import type { AssistProposeResultDto } from "./generated/AssistProposeResultDto";
import type { FileEntryDto } from "./generated/FileEntryDto";
import type { HostKeyPrompt } from "./generated/HostKeyPrompt";
import type { HostSummaryDto } from "./generated/HostSummaryDto";
import type { IdentityDeleteResultDto } from "./generated/IdentityDeleteResultDto";
import type { IdentityProbeDto } from "./generated/IdentityProbeDto";
import type { IdentitySummaryDto } from "./generated/IdentitySummaryDto";
import type { MissingToolDto } from "./generated/MissingToolDto";
import type { NativeSearchResultDto } from "./generated/NativeSearchResultDto";
import type { ProjectLocationDto } from "./generated/ProjectLocationDto";
import type { ProjectSummaryDto } from "./generated/ProjectSummaryDto";
import type { ProviderPresetDto } from "./generated/ProviderPresetDto";
import type { RunningSessionSummaryDto } from "./generated/RunningSessionSummaryDto";
import type { SftpOpenResult } from "./generated/SftpOpenResult";
import type { SshConfigHostDto } from "./generated/SshConfigHostDto";
import type { SshConfigPreviewDto } from "./generated/SshConfigPreviewDto";
import type { SyncJoinResultDto } from "./generated/SyncJoinResultDto";
import type { SyncReportDto } from "./generated/SyncReportDto";
import type { SyncStatusDto } from "./generated/SyncStatusDto";
import type { TerminalEvent } from "./generated/TerminalEvent";
import type { TerminalEventEnvelope } from "./generated/TerminalEventEnvelope";
import type { TestProviderResultDto } from "./generated/TestProviderResultDto";
import type { ToolsProbeDto } from "./generated/ToolsProbeDto";
import { oneAfterAnother } from "./inOrder";
import { listenUntilStopped, stopForGood } from "./listening";
import { getDefaultShell, getLoginShell, getPromptRow } from "./prefs";
import type { UpdateInfoDto } from "./generated/UpdateInfoDto";
import type { TransferEvent } from "./generated/TransferEvent";
import type { TunnelDefinitionDto } from "./generated/TunnelDefinitionDto";
import type { TunnelStatusDto } from "./generated/TunnelStatusDto";
import type { OpenTerminalResultDto } from "./generated/OpenTerminalResultDto";
import type { VaultStatusDto } from "./generated/VaultStatusDto";

export type {
  AgentSpecDto,
  ApiKeySummaryDto,
  AssistExplainResultDto,
  AssistProposeResultDto,
  FileEntryDto,
  HostKeyPrompt,
  HostSummaryDto,
  IdentityDeleteResultDto,
  IdentityProbeDto,
  IdentitySummaryDto,
  MissingToolDto,
  NativeSearchResultDto,
  ProjectLocationDto,
  ProjectSummaryDto,
  ProviderPresetDto,
  RunningSessionSummaryDto,
  SftpOpenResult,
  SshConfigHostDto,
  SshConfigPreviewDto,
  SyncJoinResultDto,
  SyncReportDto,
  SyncStatusDto,
  TerminalEvent,
  TerminalEventEnvelope,
  TestProviderResultDto,
  ToolsProbeDto,
  UpdateInfoDto,
  TransferEvent,
  TunnelDefinitionDto,
  TunnelStatusDto,
  OpenTerminalResultDto,
  VaultStatusDto,
};

export interface HostMutation {
  label: string;
  hostname: string;
  port: number;
  username: string;
  password?: string;
  /** Attach an existing vault identity (password or SSH key). */
  identityId?: string;
  /** Opt-in: sync the encrypted password identity to other devices. */
  syncSecret?: boolean;
  color?: string;
  /** Inject OSC 133 / OSC 7 via connect wrapper. Default on. */
  shellIntegration?: boolean;
  /** Port-forward definitions (no secrets). Omit to leave unchanged on update. */
  tunnels?: TunnelDefinitionDto[];
  /** Opt-in SSH agent forwarding. Default off. */
  forwardAgent?: boolean;
  /** Connect with the machine's default SSH keys (~/.ssh/id_*). */
  useDefaultKeys?: boolean;
}

/** As Tauri's, and the listener can be taken away at any moment. */
function listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<UnlistenFn> {
  return listenUntilStopped<{ payload: T }>((each) => listenInPage<T>(event, each), handler);
}

export function vaultStatus(): Promise<VaultStatusDto> {
  return invoke<VaultStatusDto>("vault_status");
}

export function vaultCreate(
  password: string,
  enableRecovery: boolean,
): Promise<VaultStatusDto> {
  return invoke<VaultStatusDto>("vault_create", {
    password,
    enableRecovery,
  });
}

export function vaultUnlock(password: string): Promise<VaultStatusDto> {
  return invoke<VaultStatusDto>("vault_unlock", { password });
}

export function vaultRecover(newPassword: string): Promise<VaultStatusDto> {
  return invoke<VaultStatusDto>("vault_recover", { newPassword });
}

export function vaultChangePassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  return invoke("vault_change_password", {
    currentPassword,
    newPassword,
  });
}

export function vaultLock(): Promise<VaultStatusDto> {
  return invoke<VaultStatusDto>("vault_lock");
}

export function vaultSetIdleLockSecs(secs: number): Promise<number> {
  return invoke<number>("vault_set_idle_lock_secs", { secs });
}

export function listHosts(): Promise<HostSummaryDto[]> {
  return invoke<HostSummaryDto[]>("list_hosts");
}

export function previewSshConfig(): Promise<SshConfigPreviewDto> {
  return invoke<SshConfigPreviewDto>("preview_ssh_config");
}

export function importSshConfig(
  aliases: string[],
): Promise<HostSummaryDto[]> {
  return invoke<HostSummaryDto[]>("import_ssh_config", { aliases });
}

export function createHost(host: HostMutation): Promise<HostSummaryDto> {
  return invoke<HostSummaryDto>("create_host", { host });
}

export function updateHost(
  id: string,
  host: HostMutation,
): Promise<HostSummaryDto> {
  return invoke<HostSummaryDto>("update_host", { id, host });
}

export function deleteHost(id: string): Promise<void> {
  return invoke("delete_host", { id });
}

/** Replace a host's tags only — never touches auth or connection settings. */
export function setHostTags(
  id: string,
  tags: string[],
): Promise<HostSummaryDto> {
  return invoke<HostSummaryDto>("set_host_tags", { id, tags });
}

export function listIdentities(): Promise<IdentitySummaryDto[]> {
  return invoke<IdentitySummaryDto[]>("identity_list");
}

export function identityPickKeyFile(): Promise<string | null> {
  return invoke<string | null>("identity_pick_key_file");
}

export function identityProbe(path: string): Promise<IdentityProbeDto> {
  return invoke<IdentityProbeDto>("identity_probe", { path });
}

export function identityImport(args: {
  path: string;
  label?: string;
  passphrase?: string;
  rememberPassphrase?: boolean;
  syncSecret?: boolean;
}): Promise<IdentitySummaryDto> {
  return invoke<IdentitySummaryDto>("identity_import", {
    path: args.path,
    label: args.label ?? null,
    passphrase: args.passphrase ?? null,
    rememberPassphrase: args.rememberPassphrase ?? false,
    syncSecret: args.syncSecret ?? true,
  });
}

export function identityRename(
  id: string,
  label: string,
): Promise<IdentitySummaryDto> {
  return invoke<IdentitySummaryDto>("identity_rename", { id, label });
}

export function identitySetSyncSecret(
  id: string,
  syncSecret: boolean,
): Promise<IdentitySummaryDto> {
  return invoke<IdentitySummaryDto>("identity_set_sync_secret", {
    id,
    syncSecret,
  });
}

export function identityDelete(
  id: string,
  force: boolean,
): Promise<IdentityDeleteResultDto> {
  return invoke<IdentityDeleteResultDto>("identity_delete", { id, force });
}

export interface ProjectMutation {
  name: string;
  location: ProjectLocationDto;
  defaultAgent?: string;
  /** Vault Assist key id to inject via agent `byokEnv` (never the secret). */
  assistKeyId?: string | null;
}

export type ByokEnvHandleDto = import("./generated/ByokEnvHandleDto").ByokEnvHandleDto;

export function listProjects(): Promise<ProjectSummaryDto[]> {
  return invoke<ProjectSummaryDto[]>("list_projects");
}

export function listAgents(): Promise<AgentSpecDto[]> {
  return invoke<AgentSpecDto[]>("list_agents");
}

export function createProject(
  project: ProjectMutation,
): Promise<ProjectSummaryDto> {
  return invoke<ProjectSummaryDto>("create_project", { project });
}

export function updateProject(
  id: string,
  project: ProjectMutation,
): Promise<ProjectSummaryDto> {
  return invoke<ProjectSummaryDto>("update_project", { id, project });
}

export function deleteProject(id: string): Promise<void> {
  return invoke("delete_project", { id });
}

export function prepareProjectByok(
  projectId: string,
): Promise<ByokEnvHandleDto | null> {
  return invoke<ByokEnvHandleDto | null>("prepare_project_byok", { projectId });
}

export function touchProjectOpened(id: string): Promise<ProjectSummaryDto> {
  return invoke<ProjectSummaryDto>("touch_project_opened", { id });
}

export function listRunningSessions(): Promise<RunningSessionSummaryDto[]> {
  return invoke<RunningSessionSummaryDto[]>("list_running_sessions");
}

export function markProjectRunning(
  projectId: string,
  hostId: string,
  agentId?: string,
): Promise<RunningSessionSummaryDto> {
  return invoke<RunningSessionSummaryDto>("mark_project_running", {
    projectId,
    hostId,
    agentId,
  });
}

export function endRunningSession(id: string): Promise<void> {
  return invoke("end_running_session", { id });
}

export type AssistProviderId = "anthropic" | "openai" | "openaiCompat";

export interface ApiKeyMutation {
  label: string;
  provider: AssistProviderId;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  syncSecret?: boolean;
}

export interface AssistContextPayload {
  cwd?: string;
  hostLabel: string;
  isLocal: boolean;
  shell?: string;
  os?: string;
  transcriptTail: string;
  includeOutput?: boolean;
  lastCommand?: string;
  lastExitCode?: number;
  selection?: string;
}

export interface TestProviderRequest {
  provider: AssistProviderId;
  baseUrl?: string;
  apiKey?: string;
  presetId?: string;
}

export function listAssistPresets(): Promise<ProviderPresetDto[]> {
  return invoke<ProviderPresetDto[]>("list_assist_presets");
}

export function assistTestProvider(
  request: TestProviderRequest,
): Promise<TestProviderResultDto> {
  return invoke<TestProviderResultDto>("assist_test_provider", { request });
}

export function listApiKeys(): Promise<ApiKeySummaryDto[]> {
  return invoke<ApiKeySummaryDto[]>("list_api_keys");
}

export function createApiKey(key: ApiKeyMutation): Promise<ApiKeySummaryDto> {
  return invoke<ApiKeySummaryDto>("create_api_key", { key });
}

export function updateApiKey(
  id: string,
  key: ApiKeyMutation,
): Promise<ApiKeySummaryDto> {
  return invoke<ApiKeySummaryDto>("update_api_key", { id, key });
}

export function deleteApiKey(id: string): Promise<void> {
  return invoke("delete_api_key", { id });
}

export function assistPropose(
  apiKeyId: string,
  prompt: string,
  context: AssistContextPayload,
): Promise<AssistProposeResultDto> {
  return invoke<AssistProposeResultDto>("assist_propose", {
    apiKeyId,
    prompt,
    context,
  });
}

export function assistExplain(
  apiKeyId: string,
  prompt: string,
  context: AssistContextPayload,
): Promise<AssistExplainResultDto> {
  return invoke<AssistExplainResultDto>("assist_explain", {
    apiKeyId,
    prompt,
    context,
  });
}

export function assistAsk(args: {
  requestId: string;
  apiKeyId: string;
  mode: "command" | "explain" | "fix";
  prompt: string;
  context: AssistContextPayload;
}): Promise<AssistAskResultDto> {
  return invoke<AssistAskResultDto>("assist_ask", args);
}

export function assistBuiltinStatus(): Promise<AssistBuiltinStatusDto> {
  return invoke<AssistBuiltinStatusDto>("assist_builtin_status");
}

export function assistBuiltinAsk(args: {
  requestId: string;
  mode: "command" | "explain" | "fix";
  prompt: string;
  context: AssistContextPayload;
}): Promise<AssistAskResultDto> {
  return invoke<AssistAskResultDto>("assist_builtin_ask", args);
}

export function onAssistDelta(
  handler: (delta: AssistDeltaDto) => void,
): Promise<UnlistenFn> {
  return listenInPage<AssistDeltaDto>("assist-delta", (event) => {
    handler(event.payload);
  });
}

export function probeHostTools(
  hostId: string | undefined,
  commands: string[],
): Promise<ToolsProbeDto> {
  return invoke<ToolsProbeDto>("probe_host_tools", {
    hostId,
    commands,
  });
}

export function killMuxSession(
  hostId: string | undefined,
  muxSession: string,
): Promise<void> {
  return invoke("kill_mux_session", {
    hostId,
    muxSession,
  });
}

export function pruneStaleRunningSessions(): Promise<number> {
  return invoke<number>("prune_stale_running_sessions");
}

export function pollSessionWatches(
  hostId: string,
  muxSessions: string[],
): Promise<import("./generated/SessionWatchDto").SessionWatchDto[]> {
  return invoke("poll_session_watches", { hostId, muxSessions });
}

export function setDockBadge(count: number): Promise<void> {
  return invoke("set_dock_badge", { count });
}

export async function focusMainWindow(): Promise<void> {
  await getCurrentWindow().setFocus();
}

export function publishAgentAlert(options: {
  runningSessionId: string;
  stateName: string;
}): Promise<void> {
  return invoke("publish_agent_alert", options);
}

export function setAlertPrefs(prefs: {
  others: boolean;
  waiting: boolean;
  done: boolean;
  failed: boolean;
}): Promise<void> {
  return invoke("set_alert_prefs", { prefs });
}

export async function sendAgentNotification(options: {
  title: string;
  body: string;
  runningSessionId: string;
}): Promise<void> {
  let granted = await notificationPermissionGranted();
  if (!granted) {
    const permission = await requestNotificationPermission();
    granted = permission === "granted";
  }
  if (!granted) return;
  sendNotification({
    title: options.title,
    body: options.body,
    extra: { runningSessionId: options.runningSessionId },
  });
}

export async function onAgentNotificationAction(
  handler: (runningSessionId: string) => void,
): Promise<() => void> {
  const listener = await onNotificationAction((notification) => {
    const extra = notification.extra as
      | { runningSessionId?: string }
      | undefined;
    const id = extra?.runningSessionId;
    if (id) handler(id);
  });
  return () => {
    void listener.unregister();
  };
}

export interface NativeTerminalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeTerminalConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: string;
  cursorBlink: boolean;
  scrollback: number;
  copyOnSelect: boolean;
}

export type NativeTerminalAction =
  | { kind: "copy" }
  | { kind: "paste" }
  | { kind: "assist"; selection?: string | null }
  | { kind: "clear" }
  | { kind: "find" }
  | { kind: "splitRight" }
  | { kind: "splitDown" }
  | { kind: "closeTab" }
  | { kind: "zoomDelta"; delta: number }
  | { kind: "zoomReset" }
  | { kind: "switchTab"; index: number };

export type NativeTerminalUiEvent =
  | { kind: "focused"; sessionId: string }
  | { kind: "blurred"; sessionId: string }
  | { kind: "resized"; sessionId: string; cols: number; rows: number }
  | { kind: "cwd"; sessionId: string; cwd: string }
  | { kind: "gitBranch"; sessionId: string; branch: string }
  | { kind: "action"; sessionId: string; action: NativeTerminalAction }
  /** The session's view stopped drawing; its terminal state is intact. */
  | { kind: "renderFault"; sessionId: string }
  | NativeInputErrorEvent
  | NativeClipboardEvent;

export function openTerminal(
  hostId: string,
  cols: number,
  rows: number,
  muxSession?: string,
  opts?: { nativeEngine?: boolean; nativeConfig?: NativeTerminalConfig; tmuxControl?: boolean },
  /** The folder of the host that its shell starts in, if there is one. */
  cwd?: string,
): Promise<OpenTerminalResultDto> {
  return invoke<OpenTerminalResultDto>("open_terminal", {
    cwd: cwd ?? null,
    hostId,
    cols,
    rows,
    muxSession: muxSession ?? null,
    nativeEngine: opts?.nativeEngine ?? false,
    nativeConfig: opts?.nativeConfig ?? null,
    promptRow: getPromptRow(),
    tmuxControl: opts?.tmuxControl ?? false,
  });
}

export function tunnelList(sessionId: string): Promise<TunnelStatusDto[]> {
  return invoke<TunnelStatusDto[]>("tunnel_list", { sessionId });
}

export function tunnelStart(
  sessionId: string,
  tunnelId: string,
): Promise<TunnelStatusDto> {
  return invoke<TunnelStatusDto>("tunnel_start", { sessionId, tunnelId });
}

export function tunnelStop(
  sessionId: string,
  tunnelId: string,
): Promise<TunnelStatusDto> {
  return invoke<TunnelStatusDto>("tunnel_stop", { sessionId, tunnelId });
}

export function onTunnelChanged(
  handler: (status: TunnelStatusDto) => void,
): Promise<UnlistenFn> {
  return listen<TunnelStatusDto>("tunnel-changed", (event) => {
    handler(event.payload);
  });
}

export function openLocalTerminal(
  cols: number,
  rows: number,
  cwd?: string,
  opts?: { nativeEngine?: boolean; nativeConfig?: NativeTerminalConfig; tmuxControl?: boolean },
): Promise<string> {
  return invoke<string>("open_local_terminal", {
    cols,
    rows,
    cwd,
    shell: getDefaultShell() || null,
    loginShell: getLoginShell(),
    promptRow: getPromptRow(),
    nativeEngine: opts?.nativeEngine ?? false,
    nativeConfig: opts?.nativeConfig ?? null,
    tmuxControl: opts?.tmuxControl ?? false,
  });
}

export function nativeTerminalAvailable(): Promise<boolean> {
  return invoke<boolean>("native_terminal_available").catch(() => false);
}

export function nativeTerminalAttach(
  sessionId: string,
  rect: NativeTerminalRect,
  visible: boolean,
): Promise<[number, number]> {
  return invoke<[number, number]>("native_terminal_attach", {
    sessionId,
    rect,
    visible,
  });
}

export function nativeTerminalSetFrame(
  sessionId: string,
  rect: NativeTerminalRect,
  visible: boolean,
): Promise<[number, number]> {
  return invoke<[number, number]>("native_terminal_set_frame", {
    sessionId,
    rect,
    visible,
  });
}

export function nativeTerminalSetAllHidden(hidden: boolean): Promise<void> {
  return invoke<void>("native_terminal_set_all_hidden", { hidden });
}

export function nativeTerminalFocus(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_focus", { sessionId });
}

export function nativeTerminalUpdateConfig(
  config: NativeTerminalConfig,
): Promise<void> {
  return invoke<void>("native_terminal_update_config", { config });
}

export function nativeTerminalCopySelection(
  sessionId: string,
): Promise<boolean> {
  return invoke<boolean>("native_terminal_copy_selection", { sessionId });
}

export function nativeTerminalClear(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_clear", { sessionId });
}

export function nativeTerminalReset(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_reset", { sessionId });
}

export function nativeTerminalSearch(
  sessionId: string,
  query: string,
  caseSensitive: boolean,
  forward: boolean,
): Promise<NativeSearchResultDto> {
  return invoke<NativeSearchResultDto>("native_terminal_search", {
    sessionId,
    query,
    caseSensitive,
    forward,
  });
}

export function nativeTerminalClearSearch(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_clear_search", { sessionId });
}

export function nativeTerminalRecentText(
  sessionId: string,
  maxLines = 120,
): Promise<string> {
  return invoke<string>("native_terminal_recent_text", {
    sessionId,
    maxLines,
  });
}

export function nativeTerminalDispose(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_dispose", { sessionId });
}

export function onNativeTerminalEvent(
  handler: (event: NativeTerminalUiEvent) => void,
): Promise<UnlistenFn> {
  return listen<NativeTerminalUiEvent>("native-terminal-event", (event) => {
    handler(event.payload);
  });
}

/** Subscribe to PTY output for any session (all OS windows receive the bus). */
export function onTerminalEvent(
  handler: (sessionId: string, event: TerminalEvent) => void,
): Promise<UnlistenFn> {
  return listen<TerminalEventEnvelope>("terminal-event", (event) => {
    handler(event.payload.sessionId, event.payload.event);
  });
}

/** A local shell that started with no hook. The tab stays a plain terminal. */
export function onPlainShell(
  handler: (sessionId: string, shell: string) => void,
): Promise<UnlistenFn> {
  return listen<{ sessionId: string; shell: string }>("terminal-plain-shell", (event) => {
    handler(event.payload.sessionId, event.payload.shell);
  });
}

/**
 * Drop accidental xterm onData (dialog click-through / focus DA+OSC replies)
 * at the IPC boundary. Intentional inserts must pass `{ force: true }`.
 */
let ptyUserInputSuppressedUntil = 0;

export function suppressPtyUserInput(durationMs = 800): void {
  ptyUserInputSuppressedUntil = Math.max(
    ptyUserInputSuppressedUntil,
    Date.now() + durationMs,
  );
}

/**
 * `terminal_input` is an async Tauri command: every call is its own task racing
 * for the session lock, so two keystrokes in flight at once could reach the PTY
 * swapped (a burst of `qrstuvw` landed as `rusvtw` over SSH).
 */
const inOrder = oneAfterAnother();

export function sendTerminalInput(
  sessionId: string,
  data: Uint8Array,
  options?: { force?: boolean },
): Promise<void> {
  if (!options?.force && Date.now() < ptyUserInputSuppressedUntil) {
    return Promise.resolve();
  }
  const payload = Array.from(data);
  return inOrder(sessionId, () => invoke<void>("terminal_input", { sessionId, data: payload }));
}

/**
 * Asks the shell of a session to complete the line at its prompt as Tab does,
 * or, with `choice`, to put that candidate of its last answer on the line (1 is
 * the first). The answer comes as the event `lineReport`, `C;…`. False: the
 * shell cannot be asked, or not at this moment. Then nothing was typed, and Tab
 * is the key to send.
 */
export function completeLine(sessionId: string, choice?: number): Promise<boolean> {
  return invoke<boolean>("complete_line", { sessionId, choice: choice ?? null });
}

/**
 * Has the shell of a session delete from `start` up to `end` and put the cursor
 * there, if the line at its prompt has `length` characters. It says what its
 * line is then, in an event `lineReport`, `L;…`, and those carry `number` from
 * there on. Places are counted in characters. False: as for `completeLine`.
 */
export function editLine(
  sessionId: string,
  start: number,
  end: number,
  length: number,
  number: number,
): Promise<boolean> {
  return invoke<boolean>("edit_line", { sessionId, start, end, length, number });
}

/**
 * Asks the shell of a session for its history. With `text`: for the newest
 * commands that have it in them. They come in an event `lineReport`, `H;…`,
 * with this `number`. Without: for the newest that goes on from its line, also
 * where that takes a while, which comes as `S;…`. False: as for `completeLine`,
 * or `text` is none that can be asked for.
 */
export function askHistory(sessionId: string, number = 0, text?: string): Promise<boolean> {
  return invoke<boolean>("ask_history", { sessionId, number, text: text ?? null });
}

export function resizeTerminal(
  sessionId: string,
  cols: number,
  rows: number,
): Promise<void> {
  return invoke("resize_terminal", { sessionId, cols, rows });
}

export function closeTerminal(sessionId: string): Promise<void> {
  return invoke("close_terminal", { sessionId });
}

export function respondHostKey(
  promptId: string,
  accepted: boolean,
): Promise<void> {
  return invoke("respond_host_key", { promptId, accepted });
}

export function onHostKeyPrompt(
  handler: (prompt: HostKeyPrompt) => void,
): Promise<UnlistenFn> {
  return listen<HostKeyPrompt>("host-key-prompt", (event) =>
    handler(event.payload),
  );
}

export function onVaultStatus(
  handler: (status: VaultStatusDto) => void,
): Promise<UnlistenFn> {
  return listen<VaultStatusDto>("vault-status", (event) =>
    handler(event.payload),
  );
}

export function onVaultLocked(handler: () => void): Promise<UnlistenFn> {
  return listen("vault-locked", () => handler());
}

export function onSyncCompleted(
  handler: (report: SyncReportDto) => void,
): Promise<UnlistenFn> {
  return listen<SyncReportDto>("sync-completed", (event) =>
    handler(event.payload),
  );
}

export function onSyncStarted(handler: () => void): Promise<UnlistenFn> {
  return listen("sync-started", () => handler());
}

export function onSyncSettled(handler: () => void): Promise<UnlistenFn> {
  return listen("sync-settled", () => handler());
}

export function copyIdentitySecret(
  id: string,
  field: "password" | "privateKey" | "publicKey",
): Promise<void> {
  return invoke("copy_identity_secret", { id, field });
}

/** Native menu bar → UI (M12.5). Payload is a stable command id string. */
export function onMenuCommand(
  handler: (commandId: string) => void,
): Promise<UnlistenFn> {
  return listen<string>("menu-command", (event) => handler(event.payload));
}

export function openExternal(url: string): Promise<void> {
  return invoke("open_external", { url });
}

export function localHome(): Promise<string> {
  return invoke<string>("local_home");
}

export function localList(path: string): Promise<FileEntryDto[]> {
  return invoke<FileEntryDto[]>("local_list", { path });
}

export function localMkdir(path: string): Promise<void> {
  return invoke("local_mkdir", { path });
}

export function localRename(from: string, to: string): Promise<void> {
  return invoke("local_rename", { from, to });
}

export function localRemove(path: string, recursive: boolean): Promise<void> {
  return invoke("local_remove", { path, recursive });
}

export function openSftp(hostId: string): Promise<SftpOpenResult> {
  return invoke<SftpOpenResult>("sftp_open", { hostId });
}

export function closeSftp(sessionId: string): Promise<void> {
  return invoke("sftp_close", { sessionId });
}

export function sftpRemoteList(
  sessionId: string,
  path: string,
): Promise<FileEntryDto[]> {
  return invoke<FileEntryDto[]>("sftp_remote_list", { sessionId, path });
}

export function sftpRemoteCanonicalize(
  sessionId: string,
  path: string,
): Promise<string> {
  return invoke<string>("sftp_remote_canonicalize", { sessionId, path });
}

export function sftpRemoteCreateDirEntry(
  sessionId: string,
  parent: string,
  name: string,
): Promise<FileEntryDto> {
  return invoke<FileEntryDto>("sftp_remote_create_dir_entry", {
    sessionId,
    parent,
    name,
  });
}

export function sftpRemoteRename(
  sessionId: string,
  from: string,
  to: string,
): Promise<void> {
  return invoke("sftp_remote_rename", { sessionId, from, to });
}

export function sftpRemoteRemove(
  sessionId: string,
  path: string,
  fileType: string,
): Promise<void> {
  return invoke("sftp_remote_remove", { sessionId, path, fileType });
}

export function sftpTransfer(
  sessionId: string,
  transferId: string,
  direction: "upload" | "download",
  localPath: string,
  remotePath: string,
  offset: number,
  onProgress: (event: TransferEvent) => void,
): Promise<number> {
  const progress = new Channel<TransferEvent>();
  progress.onmessage = onProgress;
  return invoke<number>("sftp_transfer", {
    sessionId,
    transferId,
    direction,
    localPath,
    remotePath,
    offset,
    progress,
  });
}

export function cancelSftpTransfer(transferId: string): Promise<void> {
  return invoke("sftp_cancel_transfer", { transferId });
}

export function syncSetDeviceSync(enabled: boolean): Promise<SyncStatusDto> {
  return invoke("sync_set_device_sync", { enabled });
}

export function syncStatus(): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>("sync_status");
}

export function syncConfigureFile(path: string): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>("sync_configure_file", { path });
}

export function syncConfigureHttp(
  url: string,
  token?: string,
): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>("sync_configure_http", { url, token });
}

export function syncDisable(): Promise<SyncStatusDto> {
  return invoke<SyncStatusDto>("sync_disable");
}

export function syncPickFolder(): Promise<string | null> {
  return invoke<string | null>("sync_pick_folder");
}

export function syncNow(): Promise<SyncReportDto> {
  return invoke<SyncReportDto>("sync_now");
}

/// Marker returned by `sync_join_http` when joining would abandon a different
/// local vault; retry with `resetExisting` once the user confirms.
export const VAULT_MISMATCH_NEEDS_RESET = "VAULT_MISMATCH_NEEDS_RESET";

export function updateCheck(): Promise<UpdateInfoDto> {
  return invoke<UpdateInfoDto>("update_check");
}

/// Resolves only on failure — a successful install restarts the app.
export function updateInstall(): Promise<void> {
  return invoke<void>("update_install");
}

export function syncJoinHttp(
  url: string,
  token?: string,
  resetExisting = false,
  password?: string,
): Promise<SyncJoinResultDto> {
  return invoke<SyncJoinResultDto>("sync_join_http", {
    url,
    token,
    password,
    resetExisting,
  });
}

export function getAppVersion(): Promise<string> {
  return getVersion();
}

export function currentWebviewLabel(): string {
  return getCurrentWebviewWindow().label;
}

export function onCurrentWebviewCloseRequested(
  handler: (ctx: {
    preventDefault: () => void;
    destroy: () => Promise<void>;
  }) => void | Promise<void>,
): Promise<UnlistenFn> {
  const win = getCurrentWebviewWindow();
  return win
    .onCloseRequested(async (event) => {
      await handler({
        preventDefault: () => event.preventDefault(),
        destroy: () => win.destroy(),
      });
    })
    .then((stop) => () => void stopForGood(stop));
}

export type CreateWebviewWindowOptions = {
  url: string;
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  focus?: boolean;
  backgroundColor?: string;
  /** Prefer false so activateWindowChrome can show after overlay titlebar. */
  visible?: boolean;
  /** Required for opt-in materials (Track B); opaque CSS is the default look. */
  transparent?: boolean;
  /** Mac only: the page reaches up to the top of the window, behind its three buttons. */
  titleBarStyle?: "visible" | "transparent" | "overlay";
  hiddenTitle?: boolean;
  trafficLightPosition?: { x: number; y: number };
};

/** Create a secondary webview window and wait until it is ready. */
export async function createWebviewWindow(
  label: string,
  options: CreateWebviewWindowOptions,
): Promise<void> {
  const { trafficLightPosition: lights, ...rest } = options;
  const window = new WebviewWindow(label, {
    ...rest,
    ...(lights && { trafficLightPosition: new LogicalPosition(lights.x, lights.y) }),
    visible: options.visible ?? false,
  });
  await new Promise<void>((resolve, reject) => {
    window.once("tauri://created", () => resolve());
    window.once("tauri://error", (event) =>
      reject(new Error(String(event.payload))),
    );
  });
}

/** Activate overlay titlebar (tauri-plugin-decoration), then show the window. */
export async function activateWindowChrome(): Promise<void> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    return;
  }

  const win = getCurrentWebviewWindow();
  let activated = false;
  const FALLBACK_MS = 5_000;

  const fallback = window.setTimeout(() => {
    if (activated) return;
    void invoke("restore_native_titlebar")
      .catch(() => undefined)
      .finally(() => {
        void win.show().catch(() => undefined);
      });
  }, FALLBACK_MS);

  try {
    await invoke("activate_custom_titlebar");
    activated = true;
  } catch (error) {
    console.warn("activate_custom_titlebar failed", error);
    try {
      await invoke("restore_native_titlebar");
    } catch {
      // ignore
    }
  } finally {
    window.clearTimeout(fallback);
    try {
      await win.show();
    } catch {
      // already visible
    }
  }
}

export function platformSystemAccent(): Promise<string | null> {
  return invoke<string | null>("platform_system_accent");
}

export type MaterialCapabilities = {
  vibrancy: boolean;
  mica: boolean;
  acrylic: boolean;
  note: string;
};

export type MaterialApplyResult = {
  applied: string;
  message: string | null;
};

export function windowMaterialCapabilities(): Promise<MaterialCapabilities> {
  return invoke<MaterialCapabilities>("window_material_capabilities");
}

export function windowApplyMaterial(
  kind: string,
): Promise<MaterialApplyResult> {
  return invoke<MaterialApplyResult>("window_apply_material", { kind });
}

/** Native clipboard via Tauri plugin, with navigator fallback outside the WebView. */
export async function writeClipboardText(text: string): Promise<boolean> {
  try {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(text);
    return true;
  } catch (pluginError) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      console.error("clipboard write failed", pluginError);
      return false;
    }
  }
}

export async function readClipboardText(): Promise<string> {
  try {
    const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
    const text = await readText();
    return text ?? "";
  } catch (pluginError) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      console.error("clipboard read failed", pluginError);
      return "";
    }
  }
}

/**
 * Tell the output pump that this window has dealt with `bytes` more of a
 * session's output: what its data events held, decoded and before anything
 * was filtered out of it, once the terminal has parsed it.
 *
 * While more than 4 MiB are unacknowledged the pump takes nothing more from
 * the session, and it goes on below 1 MiB. The program that prints waits
 * meanwhile, so a flood slows it down instead of piling up here until output
 * is thrown away. That begins with a session's first acknowledgement, which
 * may be one of 0 bytes; a session that no window acknowledges is never held.
 *
 * One call for every 256 KiB, and one 50 ms after the last output, is often
 * enough. A session that has ended is no error.
 */
export function terminalAck(sessionId: string, bytes: number): Promise<void> {
  return invoke("terminal_ack", { sessionId, bytes });
}

/**
 * Everything a session has sent so far counts as dealt with. A window calls
 * it when it begins to show a session and when it stops: it will not
 * acknowledge what was sent before the one and after the other.
 */
export function terminalAckAll(sessionId: string): Promise<void> {
  return terminalAck(sessionId, Number.MAX_SAFE_INTEGER);
}

/**
 * Tell the vault that a person just used this window; it restarts the idle
 * lock timer. Only for key presses, clicks, scrolls and pastes the browser
 * marks as trusted. Never for terminal output or for bytes a terminal sends
 * on its own, or a program could keep the vault unlocked.
 */
export function vaultNoteActivity(): Promise<void> {
  return invoke("vault_note_activity");
}

export type PaneState = import("./generated/PaneState").PaneState;
export type PaneStateDto = import("./generated/PaneStateDto").PaneStateDto;

/**
 * What a terminal is doing, asked of its machine beside the terminal's PTY:
 * nothing is typed into it. For a host that is the tmux pane behind the
 * terminal. A tab that has just reattached asks, because tmux replays no shell
 * marks, and so does one that is about to close.
 *
 * `noTmux` when the host has none: the shell ends with its terminal.
 * `unknown` when the machine could not say (no second channel, a timeout),
 * and also when the shell is in the foreground
 * without reading a line: it is asking a question, and a key typed then would
 * answer it. The same when a program has taken the shell's place (`exec ssh
 * box`) or tmux's copy mode has the pane's keys. `prompt` means the shell is
 * reading a line with its editor. That is the host's best answer and not a
 * promise: a program waiting for a single key it does not show looks the same
 * from outside. `command` and `cwd` are chosen by programs on the host, so
 * show them only through the display filter.
 *
 * The answer is about the moment it was asked. Only with `shellMarks` will the
 * shell say what comes next; keep no answer without them, ask again instead.
 */
export function muxPaneState(sessionId: string): Promise<PaneStateDto> {
  return invoke("mux_pane_state", { sessionId });
}

/** How a terminal comes to a tmux session that may have been there before it. */
export interface KeptSessionOpts {
  nativeEngine?: boolean;
  nativeConfig?: NativeTerminalConfig;
  /** `tmux -CC` for this attach. Off, tmux draws the screen. */
  tmuxControl?: boolean;
  /**
   * For a terminal that has nothing yet: how many of the lines that the host
   * keeps above the screen come first in its output, as text and colours.
   */
  historyRows?: number;
  /** The client that this tab had there in an earlier run (`PaneStateDto.client`). It is ended. */
  former?: string;
}

/**
 * Connects a terminal to its tmux session again: after its connection was lost,
 * after a relaunch, or because a kept session was opened. It keeps the id it had
 * (`sessionId`), so everything that goes by the id stays as it is. An answer
 * with another id is possible as well: then nothing of the old session is taken
 * over, as with `openTerminal`.
 */
export function reopenTerminal(
  sessionId: string | undefined,
  hostId: string,
  size: { cols: number; rows: number },
  muxSession: string,
  opts?: KeptSessionOpts,
): Promise<OpenTerminalResultDto> {
  return invoke<OpenTerminalResultDto>("open_kept_terminal", {
    hostId,
    cols: size.cols,
    rows: size.rows,
    muxSession,
    nativeEngine: opts?.nativeEngine ?? false,
    nativeConfig: opts?.nativeConfig ?? null,
    promptRow: getPromptRow(),
    sessionId: sessionId ?? null,
    historyRows: opts?.historyRows ?? 0,
    former: opts?.former ?? null,
    tmuxControl: opts?.tmuxControl ?? false,
  });
}

export type OpenSessionDto = import("./generated/OpenSessionDto").OpenSessionDto;
export type OpenSessionsDto = import("./generated/OpenSessionsDto").OpenSessionsDto;

/**
 * The shells, connections and file browsers that are open in the backend. A
 * page that is loaded anew finds there what it had before.
 */
export function openSessions(): Promise<OpenSessionsDto> {
  return invoke<OpenSessionsDto>("open_sessions");
}

/** This window shows these sessions now, and no others. */
export function noteShownSessions(sessionIds: string[]): Promise<void> {
  return invoke("note_shown_sessions", { sessionIds });
}

/**
 * Has what runs in a terminal draw its screen again, by a change of size and
 * back. Nothing is typed into it.
 */
export function redrawTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
  return invoke("redraw_terminal", { sessionId, cols, rows });
}

/**
 * Puts a mark between the events of every terminal. All windows get it at the
 * same place: what comes before it is the same in each of them.
 */
export function markTerminalEvents(mark: string): Promise<void> {
  return emit("terminal-events-mark", mark);
}

export function onTerminalEventsMark(handler: (mark: string) => void): Promise<UnlistenFn> {
  return listen<string>("terminal-events-mark", (event) => handler(event.payload));
}

/** The client that a terminal is at its tmux session (`PaneStateDto.client`). Asks no host. */
export function terminalClient(sessionId: string): Promise<string | null> {
  return invoke("terminal_client", { sessionId });
}

/**
 * Ends the other clients of the tmux session behind a terminal, on other
 * computers and in other tabs. They say then that they are detached.
 */
export function endOtherClients(sessionId: string): Promise<void> {
  return invoke("end_other_clients", { sessionId });
}

/**
 * Attaches a terminal that has lost its connection to the tmux session
 * `muxSession` as it is, such as that of a project's agent: nothing is typed
 * and nothing is started. Fails with `E_GONE` when the host has no such
 * session. The answer names another session if the old id was not free yet.
 */
export function attachTerminal(
  sessionId: string | undefined,
  hostId: string,
  size: { cols: number; rows: number },
  muxSession: string,
  opts?: KeptSessionOpts,
): Promise<OpenTerminalResultDto> {
  return invoke<OpenTerminalResultDto>("attach_terminal", {
    hostId,
    cols: size.cols,
    rows: size.rows,
    muxSession,
    nativeEngine: opts?.nativeEngine ?? false,
    nativeConfig: opts?.nativeConfig ?? null,
    sessionId: sessionId ?? null,
    historyRows: opts?.historyRows ?? 0,
    former: opts?.former ?? null,
    tmuxControl: opts?.tmuxControl ?? false,
  });
}

/**
 * The newest lines that the tmux session behind a terminal has kept, down to
 * the bottom of its screen, oldest first. They are text: the backend lets no
 * control character through. Asked beside the PTY, and only for a user who
 * wants to see them. Rejects when the host has nothing to show.
 */
export function muxKeptOutput(sessionId: string): Promise<string[]> {
  return invoke<string[]>("mux_kept_output", { sessionId });
}

export type MuxSessionDto = import("./generated/MuxSessionDto").MuxSessionDto;

/**
 * The sessions a host goes on with, whoever has them open. Connects to the
 * host when there is no connection, so only ask when the user wants to know.
 * Rejects when the host gave no whole answer: that is not an empty list.
 */
export function listMuxSessions(hostId: string): Promise<MuxSessionDto[]> {
  return invoke("list_mux_sessions", { hostId });
}

/**
 * Ends the session of a tab that was closed at its prompt, unless the host
 * sees more in it than that prompt. Resolves to `false` when it goes on.
 */
export function endIdleMuxSession(hostId: string, muxSession: string): Promise<boolean> {
  return invoke("end_idle_mux_session", { hostId, muxSession });
}

export type SessionProbe = import("./generated/SessionProbe").SessionProbe;

/**
 * Find out whether the connection behind a terminal still works. One that
 * died while the computer slept, or with a change of network, looks open for
 * about another minute.
 *
 * `ended` means that the terminal has ended, and its `closed` event says so to
 * whoever shows it. `unknown` means that the host did not answer and cannot be
 * reached anew either, so nothing was done: ask again later. This can take
 * some 15 s, or 30 s for a shell that ends with its connection. Nothing is
 * typed into the terminal.
 */
export function probeSession(sessionId: string): Promise<SessionProbe> {
  return invoke("probe_session", { sessionId });
}

export type LaunchFileDto = import("./generated/LaunchFileDto").LaunchFileDto;

/**
 * Put the text that starts a project's agent into a private file on the
 * machine of the project. The file removes itself when a shell reads it. The
 * text must hold no secret.
 *
 * Fails while the vault is locked, and where the file cannot be made: on a
 * full disk, or on a host that runs no command beside the terminal.
 */
export function writeLaunchScript(projectId: string, script: string): Promise<LaunchFileDto> {
  // On this machine the shell of the tab is the one openLocalTerminal asks for.
  return invoke("write_launch_script", { projectId, script, shell: getDefaultShell() || null });
}

/**
 * Remove the files of a launch that does not happen: the one with the script
 * and the one with the keys. Works while the vault is locked, and leaves every
 * file alone that the app has not made.
 */
export function discardLaunchFiles(paths: string[]): Promise<void> {
  return invoke("discard_launch_files", { paths });
}

/**
 * A question about a host key is over: answered in this window or another, or
 * nobody waits for the answer any more. The handler gets its `promptId`.
 */
export function onHostKeyPromptOver(
  handler: (promptId: string) => void,
): Promise<UnlistenFn> {
  return listen<string>("host-key-prompt-over", (event) => handler(event.payload));
}

/** Files the user drags over the window, and where, in CSS pixels of the page. */
export type OsFileDragEvent =
  | { type: "over"; x: number; y: number }
  | { type: "drop"; x: number; y: number; paths: string[] }
  | { type: "leave" };

/** Follow files that are dragged over this window from outside the app. */
export async function onOsFileDrag(
  handler: (event: OsFileDragEvent) => void,
): Promise<UnlistenFn> {
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  // The position is typed as physical pixels. It is that on Windows alone: the
  // web views of macOS and Linux report it in the units of the page.
  const scale = navigator.platform.startsWith("Win") ? window.devicePixelRatio : 1;
  const view = getCurrentWebview();
  return listenUntilStopped(view.onDragDropEvent.bind(view), ({ payload }) => {
    if (payload.type === "leave") {
      handler({ type: "leave" });
      return;
    }
    const x = payload.position.x / scale;
    const y = payload.position.y / scale;
    if (payload.type === "drop") handler({ type: "drop", x, y, paths: payload.paths });
    else handler({ type: "over", x, y });
  });
}

/**
 * The newest rows of a terminal as the tmux session `muxSession` has kept them,
 * `rows` of them above the screen at the most, and the screen. Asked beside the
 * PTY. null: there is no such session. Rejects when nobody answers, and while
 * the vault is locked.
 */
export function muxKeptRows(
  sessionId: string,
  muxSession: string,
  rows: number,
): Promise<import("./generated/KeptRowsDto").KeptRowsDto | null> {
  return invoke("mux_kept_rows", { sessionId, muxSession, rows });
}

/**
 * Empties the tmux session that a terminal shows: the row that is `keep` rows
 * above the cursor becomes the first one, and what was above it is gone, in what
 * tmux has kept too. True: tmux draws that now. False: a program has the other
 * screen, and only the rows above it went. Rejects where nothing was done.
 */
export function muxClear(sessionId: string, muxSession: string, keep: number): Promise<boolean> {
  return invoke("mux_clear", { sessionId, muxSession, keep });
}

/** A fixed-width font family of this machine. */
export type FontFamily = import("./generated/FontFamilyDto").FontFamilyDto;

/**
 * The fixed-width fonts that are installed, by name. Empty where the system
 * cannot be asked.
 */
export function listFixedWidthFonts(): Promise<FontFamily[]> {
  return invoke<FontFamily[]>("list_fixed_width_fonts");
}

/**
 * The contents of a file that was just dropped on the window; no other file is
 * read. Past 256 KB they are cut.
 */
export function readDroppedFile(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_dropped_file", { path });
}

/** A file or a folder of this computer that a path in the output names. */
export type FoundFile = import("./generated/FoundFileDto").FoundFileDto;

/**
 * What files can be opened with here, as the preference `fileEditor` names it;
 * empty on a system where paths are no links.
 */
export function fileEditors(): Promise<string[]> {
  return invoke<string[]>("file_editors");
}

/**
 * Which of `paths` are there, in their order. A relative one is looked up in
 * `folder` and at the top of the repository around it.
 */
export function findFiles(paths: string[], folder?: string): Promise<Array<FoundFile | null>> {
  return invoke<Array<FoundFile | null>>("find_files", { paths, folder: folder ?? null });
}

/** Opens a file that `findFiles` gave as text in an editor, or shows it in the Finder. */
export function openFile(
  path: string,
  editor: string,
  line?: number,
  column?: number,
): Promise<void> {
  return invoke("open_file", { path, editor, line: line ?? null, column: column ?? null });
}

/**
 * Gives the frame, the buttons and the native menus of every window an
 * appearance of the app's own, or, with null, the system's.
 */
export async function setAppAppearance(appearance: "light" | "dark" | null): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  await setTheme(appearance);
}

/** The colour of this window behind the page, "#rrggbb". */
export async function setWindowBackground(colour: string): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  await getCurrentWindow().setBackgroundColor(colour);
}

/**
 * Shows or hides one session's native view and changes nothing else. A pane
 * that is leaving the page is hidden this way: it has no frame to report.
 */
export function nativeTerminalSetVisible(
  sessionId: string,
  visible: boolean,
): Promise<void> {
  return invoke<void>("native_terminal_set_visible", { sessionId, visible });
}

/** What became of a paste into a native terminal. */
export type NativePasteOutcome =
  import("./generated/NativePasteOutcomeDto").NativePasteOutcomeDto;
/** Why a paste is held until the user has agreed to it. */
export type NativePasteReason =
  import("./generated/NativePasteReasonDto").NativePasteReasonDto;

/**
 * Pastes `text` into a native terminal, or the clipboard when `text` is null.
 * The text is cleaned first. A paste the user has to agree to is not written:
 * the answer carries the cleaned text and the reasons. Ask, then call again
 * with that text and the reasons the user agreed to in `confirmed`.
 */
export function nativeTerminalPasteChecked(
  sessionId: string,
  text: string | null,
  confirmed: NativePasteReason[],
): Promise<NativePasteOutcome> {
  return invoke<NativePasteOutcome>("native_terminal_paste", {
    sessionId,
    text,
    confirmed,
  });
}

/**
 * Waits until the PTY has taken all that was sent to it from a native
 * terminal so far: keys, and pastes that were answered with `sent`. It
 * rejects with the reason when the PTY did not take the last of it.
 */
export function nativeTerminalInputWritten(sessionId: string): Promise<void> {
  return invoke<void>("native_terminal_input_written", { sessionId });
}

/**
 * The native terminal event that says why input did not reach the PTY. It
 * comes once, and again only when input has got through in between.
 */
export type NativeInputErrorEvent = {
  kind: "inputError";
  sessionId: string;
  message: string;
};

/** What programs in a terminal may do with the clipboard through OSC 52. */
export type NativeOsc52Policy = "off" | "write" | "readWrite";
/**
 * What a program in a native terminal did with the clipboard, or tried to.
 * It carries sizes and never the text.
 */
export type NativeClipboardNotice =
  import("./generated/NativeClipboardNoticeDto").NativeClipboardNoticeDto;
/** The native terminal event that carries one. */
export type NativeClipboardEvent = {
  kind: "clipboard";
  sessionId: string;
  notice: NativeClipboardNotice;
};

/**
 * A command that only an app started by scripts/dev-app.mjs has. Every other
 * app rejects it.
 */
export function devInvoke<T = unknown>(command: string): Promise<T> {
  return invoke<T>(command);
}

