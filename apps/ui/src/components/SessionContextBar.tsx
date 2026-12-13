import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Folder, GitBranch } from "lucide-react";
import { cn } from "../lib/cn";
import {
  middleTruncate,
  shortenPath,
  type PanelConnection,
} from "../terminal/input/panelState";
import { displaySafe } from "../terminal/pure/displaySafe";
import "../terminal/input/input.css";

interface SessionContextBarProps {
  /** The session's working directory as it is shown, `~` for the home directory. */
  cwd?: string;
  gitBranch?: string;
  /** What the shell's prompt says beside the directory and the branch. */
  promptSays?: string;
  /** Name of the host the session runs on. */
  hostLabel?: string;
  /** State of the link to the host. A status dot is drawn only when it is passed. */
  connection?: PanelConnection;
  /** Transport and uptime, shown at the right exactly as given. */
  meta?: string;
  className?: string;
}

/** A path is cleaned whole; it is shortened from the left afterwards. */
const PATH_MAX = 4096;
const BRANCH_MAX = 256;
/** A branch name longer than this is cut in the middle. */
const BRANCH_SHOWN = 32;
const HOST_MAX = 64;
const SAYS_MAX = 256;
/** Characters of path shown before the row has been measured. */
const PATH_BUDGET = 64;

const CONNECTION_LABEL: Record<PanelConnection, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  closed: "Disconnected",
};

/**
 * The context row of a session: host, working directory, branch, and the
 * transport at the right. One 28 px line with no separators.
 *
 * The directory and the branch are chosen by programs running in the session,
 * so both are shown through `displaySafe`. The directory is shortened from the
 * left to the room the row has, so its last segments stay readable. What else
 * the shell's prompt says stands behind them, in the words of the prompt: the
 * terminal does not show a prompt whose line is in the box.
 */
export function SessionContextBar({
  cwd,
  gitBranch,
  promptSays,
  hostLabel,
  connection,
  meta,
  className,
}: SessionContextBarProps): React.JSX.Element {
  const whereRef = useRef<HTMLSpanElement>(null);
  const pathRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [budget, setBudget] = useState(PATH_BUDGET);

  const path = cwd ? displaySafe(cwd, PATH_MAX) : "";
  const wholePath = path ? shortenPath(path, Number.MAX_SAFE_INTEGER) : "";
  const shownPath = path ? shortenPath(path, budget) : "";
  const branch = gitBranch ? displaySafe(gitBranch, BRANCH_MAX) : "";
  const shownBranch = middleTruncate(branch, BRANCH_SHOWN);
  const says = promptSays ? displaySafe(promptSays, SAYS_MAX) : "";
  const host = hostLabel ? displaySafe(hostLabel, HOST_MAX) : "";

  /** How many characters of path fit beside the branch. */
  const measure = useCallback(() => {
    const where = whereRef.current;
    const shown = pathRef.current;
    const whole = measureRef.current;
    const chip = shown?.parentElement;
    if (!where || !shown || !whole || !chip) return;
    const characters = Array.from(whole.textContent ?? "").length;
    const characterWidth = characters > 0 ? whole.getBoundingClientRect().width / characters : 0;
    // Not laid out: the pane is not displayed.
    if (!(characterWidth > 0)) return;

    const gap = Number.parseFloat(getComputedStyle(where).columnGap) || 0;
    let taken = shown.getBoundingClientRect().left - chip.getBoundingClientRect().left;
    for (const item of where.children) {
      if (item !== chip) taken += item.getBoundingClientRect().width + gap;
    }
    // One character less than fits: characters differ in width.
    const next = Math.max(1, Math.floor((where.clientWidth - taken) / characterWidth) - 1);
    setBudget((current) => (current === next ? current : next));
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, wholePath, shownBranch, says]);

  useLayoutEffect(() => {
    const where = whereRef.current;
    if (!where || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(where);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <div className={cn("tin-ctx", className)}>
      {host || connection ? (
        <span className="tin-chip tin-host">
          {connection ? (
            <span
              className="tin-host-dot"
              data-connection={connection}
              role="img"
              aria-label={CONNECTION_LABEL[connection]}
              title={CONNECTION_LABEL[connection]}
            />
          ) : null}
          {host ? <span className="tin-chip-text tin-host-label">{host}</span> : null}
        </span>
      ) : null}
      <span className="tin-where" ref={whereRef}>
        {shownPath ? (
          <span className="tin-chip tin-cwd" title={path}>
            <Folder size={12} strokeWidth={2} aria-hidden="true" />
            <span className="tin-chip-text" ref={pathRef}>
              {shownPath}
            </span>
            <span className="tin-measure" ref={measureRef} aria-hidden="true">
              {wholePath}
            </span>
          </span>
        ) : null}
        {shownBranch ? (
          <span
            className="tin-chip tin-branch"
            title={shownBranch === branch ? undefined : branch}
          >
            <GitBranch size={12} strokeWidth={2} aria-hidden="true" />
            <span className="tin-chip-text">{shownBranch}</span>
          </span>
        ) : null}
        {says ? (
          <span className="tin-chip tin-says" title={says}>
            <span className="tin-chip-text">{says}</span>
          </span>
        ) : null}
      </span>
      {meta ? <span className="tin-meta">{meta}</span> : null}
    </div>
  );
}
