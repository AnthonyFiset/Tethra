// The settings of the hidden tmux server, as project tabs apply them.
//
// Host tabs and project tabs share one server, and whichever opens first
// starts it. Both must therefore give it the same settings: the ones below
// are written out from TMUX_SERVER_OPTIONS in
// crates/core/src/terminal/shell_integration.rs, where each has its reason.
// A test there reads this file as text and fails when the two differ, so
// change a setting there first and copy the line it prints here; and keep
// the arrays to plain string literals, one per line.

/**
 * The configuration file, all but the lines of TETHRA_TMUX_CONF_NEW. A new
 * server starts with it, and one that is already running loads it: each line
 * can be run again without adding anything.
 */
export const TETHRA_TMUX_CONF = [
  "set -g status off",
  "set -gq allow-passthrough on",
  "set -g set-clipboard on",
  "set -sg escape-time 0",
  "set -g focus-events on",
  "setw -g aggressive-resize on",
  'set -g default-terminal "tmux-256color"',
  "set -g history-limit 100000",
  "set -sq extended-keys on",
  "setw -gq monitor-bell on",
  "set -g visual-bell off",
  "set -g bell-action any",
  "set -gq silence-action none",
  "set -g set-titles on",
  'set -g set-titles-string "#{?#{==:#{pane_title},#{host}},,#{pane_title}}"',
  "run-shell -b 'tmux -L tethra set -g prefix None \\; set -g prefix2 None 2>/dev/null || tmux -L tethra unbind-key -a \\; bind-key C-b send-prefix 2>/dev/null || true'",
  // The project tabs' own: notes for the app about a session in the
  // background, in ~/.tethra/alerts/<session>.
  "set-hook -g alert-bell 'run-shell \"mkdir -p \\\"$HOME/.tethra/alerts\\\"; printf bell > \\\"$HOME/.tethra/alerts/#{session_name}\\\"\"'",
  "set-hook -g alert-silence 'run-shell \"mkdir -p \\\"$HOME/.tethra/alerts\\\"; printf silence > \\\"$HOME/.tethra/alerts/#{session_name}\\\"\"'",
];

/**
 * The rest of the configuration file, for a new server only: these append to
 * a list, which would grow by them each time the file is loaded.
 */
export const TETHRA_TMUX_CONF_NEW = [
  'set -ga terminal-overrides ",*256col*:Tc"',
  'set -ga terminal-overrides ",*:smcup@:rmcup@:indn@"',
];

/**
 * Shell lines for the values of that list a running server can lack. Every
 * tab of release 0.5.1 started it without the last, and a tab on a host whose
 * shell integration is switched off without any. A value that is there in part
 * is added whole: the same setting twice does no harm.
 */
export const TETHRA_TMUX_ATTACH = [
  "tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q ':Tc' || tmux -L tethra set -ga terminal-overrides \",*256col*:Tc\" 2>/dev/null || true",
  "tmux -L tethra show -g terminal-overrides 2>/dev/null | grep -q 'indn@' || tmux -L tethra set -ga terminal-overrides \",*:smcup@:rmcup@:indn@\" 2>/dev/null || true",
];

/** Dedicated socket so we never fight the user's default tmux server. */
export const TETHRA_TMUX_SOCKET = "tethra";
