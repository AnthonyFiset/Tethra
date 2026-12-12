import { cn } from "../lib/cn";
import { SftpBrowser } from "../sftp/SftpBrowser";
import { PaneNoticeView, usePaneNotice } from "./PaneNoticeView";
import type { PaneActionId } from "./paneStatus";
import type { PaneView } from "./paneView";

/**
 * A file browser in its tab. It stays mounted for as long as the tab is there,
 * so that the folders it shows are the same when its connection is made anew.
 */
export function FilesPane({
  of,
  place,
  show,
  onNoticeAction,
}: {
  of: PaneView;
  place: string;
  show: boolean;
  onNoticeAction: (action: PaneActionId) => void;
}): React.JSX.Element {
  const notice = usePaneNotice(of, place);
  return (
    <div
      className={cn("absolute inset-0 flex flex-col", show ? "z-20" : "invisible -z-10")}
      inert={!show}
    >
      {/* What it lists can still be read. Nothing in it can be done without a connection. */}
      <div className={cn("relative min-h-0 flex-1", notice && "opacity-60")} inert={Boolean(notice)}>
        <SftpBrowser
          pane
          sessionId={of.sessionId}
          initialRemotePath={of.remotePath ?? "."}
          initialLocalPath={of.localPath ?? "/"}
          active={show && of.connected}
        />
      </div>
      {notice && (
        <PaneNoticeView notice={notice} shape="strip" inert={!show} onAction={onNoticeAction} />
      )}
    </div>
  );
}
