import { useEffect, useState, useSyncExternalStore } from "react";
import { SessionContextBar } from "./SessionContextBar";
import type { HostSummaryDto } from "../lib/ipc";
import {
  getTerminalBlocksUi,
  subscribeTerminalBlocksUi,
} from "../lib/prefs";
import {
  sessionWantsRawInput,
  setBlockSessionContext,
  subscribeBlockChanges,
} from "../terminal/blocks";
import { settleSessionFocus } from "../terminal/input/focus";
import { isNativeMetalSession } from "../terminal/nativeMetal";
import { placeToShow } from "../terminal/sessionPlace";
import { lacksTmux, subscribeKnown } from "../sessions/keptSessions";
import { PaneNoticeView, usePaneNotice } from "../sessions/PaneNoticeView";
import type { PaneActionId } from "../sessions/paneStatus";
import type { PaneView } from "../sessions/paneView";
import { PromptPanel } from "./PromptPanel";
import { TerminalView } from "../terminal/TerminalView";

interface SessionViewProps {
  /** The pane whose session this is. */
  of: PaneView;
  host?: HostSummaryDto;
  active: boolean;
  visible?: boolean;
  color: string;
  pane?: boolean;
  findOpen?: boolean;
  waiting?: boolean;
  waitingMessage?: string;
  isAgentSession?: boolean;
  onReview?: () => void;
  onJumpToAgent?: () => void;
  onFindOpen?: () => void;
  onFindClose?: () => void;
  onPaste?: (text: string) => void | Promise<void>;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onClose?: () => void;
  onAssist?: (selection?: string) => void;
  onAssistSettings?: () => void;
  assistReloadToken?: number;
  /** The user chose one of the things the pane's notice offers. */
  onNoticeAction: (action: PaneActionId) => void;
  sessionStartedAt?: string;
}

export function SessionView({
  of,
  host,
  active,
  visible,
  color,
  pane,
  findOpen,
  waiting,
  waitingMessage,
  isAgentSession,
  onReview,
  onJumpToAgent,
  onFindOpen,
  onFindClose,
  onPaste,
  onSplitRight,
  onSplitDown,
  onClose,
  onAssist,
  onAssistSettings,
  assistReloadToken,
  onNoticeAction,
  sessionStartedAt,
}: SessionViewProps): React.JSX.Element {
  const { sessionId, cwd, gitBranch, connected, status } = of;
  const place = of.kind === "local" ? "this computer" : (host?.label ?? host?.hostname ?? of.title);
  const notice = usePaneNotice(of, place);
  // Nothing was ever printed here: the notice has the pane to itself.
  const empty = of.sessionId === of.id;
  const connection = connected
    ? "connected"
    : status.s === "connecting"
      ? of.everConnected
        ? "reconnecting"
        : "connecting"
      : status.s === "waiting"
        ? "reconnecting"
        : "closed";
  const noTmux = useSyncExternalStore(subscribeKnown, () => lacksTmux(of.hostId));
  const metaParts: string[] = [];
  if (isNativeMetalSession(sessionId)) metaParts.push("Metal");
  if (connected && (of.muxName || of.keepsSession) && !noTmux) metaParts.push("tmux");
  if (sessionStartedAt) {
    metaParts.push(`up ${formatUptime(sessionStartedAt)}`);
  }

  const [blocksUi, setBlocksUi] = useState(() => getTerminalBlocksUi());
  useEffect(() => subscribeTerminalBlocksUi(setBlocksUi), []);

  // Full-screen app (Claude Code, Codex, vim…) owns the session: drop the
  // prompt panel entirely so the terminal gets the rows and keys go straight
  // to xterm. The panel returns on the next shell prompt.
  const [screenApp, setScreenApp] = useState(() => sessionWantsRawInput(sessionId));
  useEffect(() => {
    setScreenApp(sessionWantsRawInput(sessionId));
    return subscribeBlockChanges(sessionId, () => {
      setScreenApp(sessionWantsRawInput(sessionId));
    });
  }, [sessionId]);
  useEffect(() => {
    if ((!blocksUi || screenApp) && connected && active && (visible ?? true)) {
      settleSessionFocus(sessionId, true);
    }
  }, [blocksUi, screenApp, connected, active, visible, sessionId]);

  useEffect(() => {
    setBlockSessionContext(sessionId, {
      waiting,
      waitingMessage,
      isAgentSession,
      onReview,
      onJumpToAgent,
    });
  }, [
    sessionId,
    waiting,
    waitingMessage,
    isAgentSession,
    onReview,
    onJumpToAgent,
  ]);

  return (
    <div className="flex size-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 overflow-visible">
        <TerminalView
          sessionId={sessionId}
          label={of.title}
          active={active}
          visible={visible}
          color={color}
          pane={pane}
          findOpen={findOpen}
          onFindOpen={onFindOpen}
          onFindClose={onFindClose}
          onPaste={onPaste}
          onSplitRight={onSplitRight}
          onSplitDown={onSplitDown}
          onClose={onClose}
          onAssist={onAssist}
          chrome="session"
        />
        {notice && empty ? (
          <PaneNoticeView
            notice={notice}
            shape="page"
            inert={visible === false}
            onAction={onNoticeAction}
          />
        ) : null}
        {status.s === "connecting" && empty && of.kind !== "local" ? (
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
            style={{ background: "color-mix(in srgb, var(--term-bg) 70%, transparent)" }}
          >
            <p className="font-mono text-[13px]" style={{ color: "var(--term-fg-muted)" }} role="status">
              Connecting to {place}…
            </p>
          </div>
        ) : null}
      </div>
      {notice && !empty ? (
        <PaneNoticeView
          notice={notice}
          shape="strip"
          inert={visible === false}
          onAction={onNoticeAction}
        />
      ) : null}
      {blocksUi ? (
        // Nothing can be typed while the notice stands there, so it takes the
        // place of the editor.
        screenApp || notice ? null : (
          <PromptPanel
            sessionId={sessionId}
            active={active && connected && (visible ?? true)}
            cwd={placeToShow(sessionId, cwd)}
            gitBranch={gitBranch}
            hostLabel={host?.label ?? host?.hostname}
            isLocal={of.kind === "local"}
            hostId={of.kind === "local" ? undefined : of.hostId}
            connection={connection}
            meta={metaParts.length > 0 ? metaParts.join(" · ") : undefined}
            onPaste={onPaste}
            onOpenAssistSettings={onAssistSettings}
            assistReloadToken={assistReloadToken}
          />
        )
      ) : (
        <SessionContextBar
          className="border-t border-line"
          cwd={placeToShow(sessionId, cwd)}
          gitBranch={gitBranch}
          hostLabel={host?.label ?? host?.hostname}
          connection={connection}
          meta={metaParts.length > 0 ? metaParts.join(" · ") : undefined}
        />
      )}
    </div>
  );
}

function formatUptime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "—";
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}
