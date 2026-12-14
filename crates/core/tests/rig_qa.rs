//! Persistent-terminal QA on the Mac itself: its own sshd, zsh, bash and tmux,
//! with no Docker and no network. `scripts/host-rig.sh` makes the hosts, and
//! `scripts/qa-rig.sh` runs these tests on them:
//!
//! ```bash
//! scripts/qa-rig.sh                  # all of them
//! scripts/qa-rig.sh zsh:: password   # those whose name contains one of these
//! ```
//!
//! Every test runs twice: on the host whose login shell is zsh, and on the one
//! whose login shell is the bash 3.2 of macOS. Most ask what `terminal_qa.rs`
//! asks of Linux containers. Only that suite has bash 5, Ubuntu's own programs
//! and another file system behind the connection.

mod tab;

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use ssh_client_core::Error;
use ssh_client_core::model::{Host, KnownHostKey};
use ssh_client_core::ssh::{
    PtyEnd, SessionManager, StaticAuthProvider, TransferControl, TransferProgress,
};
use ssh_client_core::terminal::{BlockEvent, TMUX_INTEGRATION_VERSION};
use tab::{ALT_SCREEN_ENTER, KILLED_IN_ALT_SCREEN, ROWS, TOP_AND_PAGER, Tab, client_for, rows_of};
use tokio::time::{Instant, sleep, timeout};
use uuid::Uuid;

/// How long a host may take over anything that is waited for here. Only a
/// failure, or a Mac with a lot else to do, comes near it. The app's client
/// sets no limit to a command as long as the connection lives. With a tmux that
/// hangs these tests would never end, and nobody would know what they wait for.
const PATIENCE: Duration = Duration::from_secs(20);

/// The host's answer to this, or a failure that names what did not come.
async fn in_time<T>(patience: Duration, what: &str, answer: impl Future<Output = T>) -> T {
    timeout(patience, answer)
        .await
        .unwrap_or_else(|_| panic!("{what}: no answer in {patience:?}"))
}

#[derive(Clone, Copy)]
enum Shell {
    Zsh,
    Bash,
}

/// One of the rig's two hosts, seen through the app's SSH client.
struct Rig {
    dir: String,
    shell: Shell,
    host_id: Uuid,
    mgr: SessionManager,
    patience: Duration,
}

impl Rig {
    async fn behind(shell: Shell) -> Self {
        let told = |name: &str| {
            std::env::var(name)
                .unwrap_or_else(|_| panic!("{name} is not set: run scripts/qa-rig.sh"))
        };
        let dir = told("TETHRA_RIG_DIR");
        assert!(
            Path::new(&dir).join(".tethra-host-rig").is_file(),
            "{dir} is not a host rig"
        );
        let port = told(match shell {
            Shell::Zsh => "TETHRA_RIG_PORT",
            Shell::Bash => "TETHRA_RIG_BASH_PORT",
        });
        let key = std::fs::read(told("TETHRA_RIG_KEY")).expect("the rig's client key");

        let mut host = Host::new("rig", "127.0.0.1", told("TETHRA_RIG_USER"))
            .with_port(port.parse().expect("a port"));
        // Known before the first connection, so that no other sshd is spoken
        // to that may have the port by now.
        host.known_host_key = Some(KnownHostKey {
            algorithm: "ssh-ed25519".into(),
            fingerprint_sha256: told("TETHRA_RIG_FINGERPRINT").replace("SHA256:", ""),
            openssh: String::new(),
        });
        let (host_id, mgr) = client_for(host, StaticAuthProvider::private_key(key, None)).await;
        let rig = Self {
            dir,
            shell,
            host_id,
            mgr,
            patience: PATIENCE,
        };

        // The host is this Mac. If its sessions were not inside the rig, the
        // tmux server these tests use, and end, would be the one in which the
        // developer's own Tethra keeps sessions.
        let inside = rig.exec("echo \"$TETHRA_RIG $HOME $TMUX_TMPDIR\"").await;
        let (home, tmux) = (rig.home(), rig.tmux_dir());
        assert_eq!(
            inside,
            format!("1 {home} {tmux}"),
            "this host's sessions are not inside the rig: nothing more is done on it"
        );
        rig
    }

    fn home(&self) -> String {
        format!("{}/home", self.dir)
    }

    fn tmux_dir(&self) -> String {
        match self.shell {
            Shell::Zsh => format!("{}/zsh", self.dir),
            Shell::Bash => format!("{}/bash", self.dir),
        }
    }

    /// Runs a command without a terminal, as the app does beside its tabs.
    /// What it prints comes without the last line break.
    async fn exec(&self, command: &str) -> String {
        let done = in_time(self.patience, command, self.mgr.exec(self.host_id, command)).await;
        let done = done.unwrap_or_else(|err| panic!("{command}: {err}"));
        String::from_utf8_lossy(&done.stdout).trim_end().to_owned()
    }

    /// A command of the tmux server that the app's tabs run in. The directory
    /// of its socket is named once more here, so that no change to the host
    /// can turn this into a command for another server of this name.
    async fn tmux(&self, args: &str) -> String {
        let dir = self.tmux_dir();
        self.exec(&format!("TMUX_TMPDIR='{dir}' tmux -L tethra {args}"))
            .await
    }

    /// What the app calls the integration of a session.
    async fn integration(&self, session: &str) -> String {
        self.tmux(&format!("show-options -qv -t {session} @tethra_iv"))
            .await
    }

    /// All that the session's pane holds, one string a row.
    async fn rows(&self, session: &str) -> Vec<String> {
        let pane = self
            .tmux(&format!("capture-pane -p -t {session} -S - -E -"))
            .await;
        rows_of(&pane)
    }

    /// `1` while the session's pane is in the alternate screen, else `0`.
    async fn alternate_screen(&self, session: &str) -> String {
        self.tmux(&format!(
            "display-message -p -t {session} '#{{alternate_on}}'"
        ))
        .await
    }

    /// Opens a tab, in the tmux session of this name or without tmux.
    async fn attach(&self, session: Option<&str>) -> Tab {
        let opening = self.mgr.open_pty_named(self.host_id, Tab::size(), session);
        let opened = in_time(self.patience, "open a tab", opening).await;
        let opened = opened.unwrap_or_else(|err| panic!("open a tab: {err}"));
        Tab::new(opened)
    }

    /// Opens a tab in a new session and waits for its first prompt.
    async fn open(&self, session: &str) -> Tab {
        let mut tab = self.attach(Some(session)).await;
        tab.first_prompt().await;
        tab
    }

    /// Cuts every connection to the rig, as when the host's sshd dies: the
    /// client is not told, and what runs in tmux goes on.
    async fn drop_connections(&self) {
        let dir = self.dir.clone();
        let done = tokio::task::spawn_blocking(move || {
            let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../../scripts/host-rig.sh");
            Command::new(script)
                .args(["drop", "--dir", &dir])
                .output()
                .expect("scripts/host-rig.sh")
        })
        .await
        .expect("the script's thread");
        let said = String::from_utf8_lossy(&done.stdout);
        assert!(
            done.status.success() && said.contains("cut"),
            "{said}{}",
            String::from_utf8_lossy(&done.stderr)
        );
    }
}

impl Tab {
    /// Reads on until this holds, or fails.
    async fn until(&mut self, what: &str, holds: impl Fn(&Self) -> bool) {
        self.until_in(PATIENCE, what, holds).await;
    }

    async fn first_prompt(&mut self) {
        self.until("the first prompt", |tab| {
            tab.marks.contains(&BlockEvent::CommandStart)
        })
        .await;
    }

    /// Reads on until nothing has come for a while: for what must not come.
    async fn rest(&mut self) {
        while let Ok(Some(chunk)) = timeout(Duration::from_millis(700), self.output.recv()).await {
            self.take(&chunk);
        }
    }

    /// Types a command line and waits until it has printed this and ended.
    /// Gives back its exit code.
    async fn run(&mut self, line: &str, expect: &str) -> Option<i32> {
        // The shell prints the line itself while it is typed.
        assert!(!line.contains(expect), "{line:?} already says {expect:?}");
        let (bytes, marks) = (self.raw.len(), self.marks.len());
        self.press(&format!("{line}\r")).await;
        self.until(&format!("{expect:?}"), |tab| {
            tab.printed_since(bytes).contains(expect)
        })
        .await;
        self.command_end(marks).await
    }

    /// Runs a program that waits for as many bytes as these keys have, presses
    /// the keys, and waits until it has printed these numbers for them.
    async fn a_program_reads(&mut self, keys: &str, numbers: &str) {
        let (bytes, marks) = (self.raw.len(), self.marks.len());
        let program = format!(
            "stty -icanon -echo; dd bs=1 count={} 2>/dev/null | od -An -tu1 | \
             awk '{{$1 = $1; print \"it read\", $0, \"and no more\"}}'; stty icanon echo",
            keys.len()
        );
        self.press(&format!("{program}\r")).await;
        self.until("the start of the command", |tab| {
            tab.marks[marks..].contains(&BlockEvent::OutputStart)
        })
        .await;
        // The mark is sent a moment before the program is started.
        sleep(Duration::from_millis(300)).await;
        self.press(keys).await;
        let answer = format!("it read {numbers} and no more");
        self.until(&answer, |tab| tab.printed_since(bytes).contains(&answer))
            .await;
        assert_eq!(self.command_end(marks).await, Some(0));
    }

    /// Waits for the end of the command that started after this many marks.
    async fn command_end(&mut self, marks: usize) -> Option<i32> {
        let end = |tab: &Self| {
            tab.marks[marks..].iter().find_map(|mark| match mark {
                BlockEvent::CommandEnd { exit_code } => Some(*exit_code),
                _ => None,
            })
        };
        self.until("the end of the command", |tab| end(tab).is_some())
            .await;
        end(self).flatten()
    }

    /// Reads on until the tab has ended. What the app is told about why.
    async fn ends(&mut self) -> PtyEnd {
        in_time(PATIENCE, "the end of the tab", async {
            while let Some(chunk) = self.output.recv().await {
                self.take(&chunk);
            }
            (&mut self.end).await
        })
        .await
        .expect("the app is told nothing about the end")
    }
}

/// tmux lets the shell's marks through, and nothing of its own is seen.
async fn assert_tmux_is_invisible(rig: &Rig, tab: &Tab) {
    assert!(
        !tab.text().contains(ALT_SCREEN_ENTER),
        "tmux drew into the alternate screen, where nothing scrolls back"
    );
    assert_eq!(rig.tmux("show -gv status").await, "off");
    assert_eq!(rig.tmux("show -gv allow-passthrough").await, "on");
    // Nor does it take a key, or ring when a program has been silent.
    assert_eq!(rig.tmux("show -gv prefix").await, "None");
    assert_eq!(rig.tmux("show -gv prefix2").await, "None");
    assert_eq!(rig.tmux("show -gv silence-action").await, "none");
}

/// The whole block model, end to end, in the first tab that this host has ever
/// seen: there is no tmux server yet.
async fn marks_arrive_and_tmux_stays_invisible(shell: Shell) {
    let rig = Rig::behind(shell).await;
    rig.tmux("kill-server 2>/dev/null || true").await;
    let mut tab = rig.open("marks").await;

    assert_eq!(tab.run("echo tethra-$((40+2))", "tethra-42").await, Some(0));
    assert_eq!(tab.run("echo no-$((1+1)); false", "no-2").await, Some(1));
    assert_tmux_is_invisible(&rig, &tab).await;
}

/// The same marks from a tab that has no tmux around it.
async fn a_tab_without_tmux_has_the_same_marks(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.attach(None).await;
    tab.first_prompt().await;
    let line = "echo \"${TMUX:+in}side-$((40+2))\"; false";
    assert_eq!(tab.run(line, "side-42").await, Some(1));
    assert!(!tab.printed_since(0).contains("inside-42"), "this is tmux");
}

/// A tab that is closed and opened again finds the same shell. Nothing is
/// typed for the user on the way: the first line after it is the user's own.
async fn a_session_survives_a_reconnect_with_its_state(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("persist").await;
    tab.run("TETHRA_QA=alive-$((70+7)); echo \"$TETHRA_QA\"", "alive-77")
        .await;
    let pane = "display-message -p -t persist '#{pane_pid} #{session_id}'";
    let before = rig.tmux(pane).await;
    tab.close().await;

    let mut tab = rig.attach(Some("persist")).await;
    tab.until("the old screen", |tab| {
        tab.printed_since(0).contains("alive-77")
    })
    .await;
    tab.rest().await;
    assert_eq!(tab.letters(), "", "the shell was made to do something");
    let end = tab.run("echo \"again $TETHRA_QA\"", "again alive-77").await;
    assert_eq!(end, Some(0));
    assert_eq!(rig.tmux(pane).await, before, "this is another shell");
    // What makes the next attach keep the session as well.
    assert_eq!(rig.integration("persist").await, TMUX_INTEGRATION_VERSION);
}

/// The host's sshd goes away under the tab. The app is told, and the next
/// attempt is a new connection to the same shell.
async fn a_session_survives_a_connection_that_dies(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("cut").await;
    tab.run("TETHRA_QA=alive-$((70+7)); echo \"$TETHRA_QA\"", "alive-77")
        .await;

    rig.drop_connections().await;
    assert_eq!(tab.ends().await, PtyEnd::Lost);

    let mut tab = rig.attach(Some("cut")).await;
    let end = tab.run("echo \"again $TETHRA_QA\"", "again alive-77").await;
    assert_eq!(end, Some(0));
}

/// A session that was made without the integration can never show a block.
/// Attaching replaces it instead of leaving the user in it. The other sessions
/// of that server go on, and so it gets the app's settings while it runs.
async fn a_session_without_the_integration_is_replaced(shell: Shell) {
    let rig = Rig::behind(shell).await;
    // A server without any of the app's settings, as `tmux new -s` starts it.
    rig.tmux("kill-server 2>/dev/null || true").await;
    rig.tmux("new-session -d -s stale").await;
    rig.tmux("new-session -d -s other").await;
    assert_eq!(rig.integration("stale").await, "", "it is not stale");
    assert_eq!(rig.tmux("show -gv status").await, "on");
    let pane = "display-message -p -t other '#{pid} #{pane_pid}'";
    let other = rig.tmux(pane).await;

    let mut tab = rig.open("stale").await;
    assert_eq!(tab.run("echo reborn-$((4+4))", "reborn-8").await, Some(0));
    assert_eq!(rig.integration("stale").await, TMUX_INTEGRATION_VERSION);
    assert_tmux_is_invisible(&rig, &tab).await;
    assert_eq!(rig.tmux(pane).await, other, "the other session was ended");
}

/// The block model rests on this: every prompt is an `A` and a `B`, every
/// command one `C` and one `D`, and an empty Enter neither. Bash runs its
/// DEBUG trap for the prompt's own commands too, and a hook that does not see
/// through that makes blocks nobody asked for.
async fn every_command_has_one_pair_of_marks(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("grammar").await;
    tab.rest().await;
    let prompts = |tab: &Tab| tab.letters().matches('B').count();
    for line in ["", "", "", "echo grammar-$((20+2))", ""] {
        let before = prompts(&tab);
        tab.press(&format!("{line}\r")).await;
        tab.until("the next prompt", |tab| prompts(tab) > before)
            .await;
        // A mark that comes after that is one too many.
        tab.rest().await;
    }
    assert!(tab.printed_since(0).contains("grammar-22"));
    assert_eq!(tab.letters(), "ABABABABCDABAB");
}

/// Attaching at the size the session has, which is what the app does, leaves
/// one copy of the screen. tmux paints it more than once, but each time from
/// the top left and no further than the last row, so the next paint covers it.
/// A single line more, and the terminal would keep the copy in its scrollback.
async fn attaching_at_the_same_size_leaves_one_copy_of_the_screen(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("once").await;
    tab.run("echo once-$((7*3))", "once-21").await;
    tab.close().await;

    let mut tab = rig.attach(Some("once")).await;
    tab.until("the old screen", |tab| {
        tab.printed_since(0).contains("once-21")
    })
    .await;
    tab.rest().await;
    let stream = tab.text().replace("\u{1b}[1;1H", "\u{1b}[H");
    for paint in stream.split("\u{1b}[H") {
        let copies = paint.matches("once-21").count();
        let breaks = paint.matches('\n').count();
        assert!(
            copies <= 1 && breaks < ROWS as usize,
            "{copies} copies and {breaks} line breaks in one paint: {stream:?}"
        );
    }
}

/// From a key to its letter on the screen, through ssh and tmux. With no
/// network in between, a wait that can be noticed is a stall of our own.
async fn typing_echoes_without_a_stall(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("echo").await;
    tab.rest().await;

    let (median, _) = tab.echo_times().await;
    assert!(
        median < Duration::from_millis(250),
        "the median wait for an echo is {median:?}"
    );
}

/// What a program printed is still there at the next prompt, whatever the
/// program is called and whatever used the pane before it. The hooks of 0.5.1
/// left the alternate screen after any of a list of names, also when the pane
/// was not in it, and so put the cursor back to where an earlier program had
/// saved it.
async fn output_of_a_program_called_top_stays(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("keep").await;
    tab.run(TOP_AND_PAGER, "defined-42").await;
    tab.run("echo keep-$((3+4))", "keep-7").await;
    let marks = tab.marks.len();
    tab.press("pager\r").await;
    assert_eq!(tab.command_end(marks).await, Some(0));
    tab.run("top", "TOP-LINE-5").await;
    tab.run("echo after-$((11*3))", "after-33").await;

    let rows = rig.rows("keep").await;
    let mut wanted: Vec<String> = (1..=5).map(|n| format!("TOP-LINE-{n}")).collect();
    wanted.extend(["keep-7".to_owned(), "after-33".to_owned()]);
    for row in wanted {
        assert!(rows.contains(&row), "{row} is gone:\n{}", rows.join("\n"));
    }
    assert_eq!(rig.alternate_screen("keep").await, "0");
}

/// A program that is killed in the alternate screen leaves the pane there.
/// The hook asks tmux about it at the next prompt, and believes the answer
/// only for the terminal it runs on itself, which tmux has to call by the name
/// the shell knows: here that is a pseudo-terminal of macOS.
async fn a_program_killed_in_the_alternate_screen_is_cleared_away(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("killed").await;
    tab.run("echo keep-$((3+4))", "keep-7").await;
    let marks = tab.marks.len();
    tab.press(&format!("{KILLED_IN_ALT_SCREEN}\r")).await;
    assert_eq!(tab.command_end(marks).await, Some(137));
    tab.run("echo after-$((11*3))", "after-33").await;

    assert_eq!(rig.alternate_screen("killed").await, "0");
    let pane = rig.rows("killed").await;
    for row in ["keep-7", "after-33"] {
        assert!(
            pane.iter().any(|r| r == row),
            "{row} is gone:\n{}",
            pane.join("\n")
        );
    }
    let frame = pane.iter().any(|row| row.contains("frame-42"));
    assert!(!frame, "a dead program's picture is in the pane");
}

/// A password prompt: the keys go to the program, and none is shown.
async fn a_password_is_read_and_not_shown(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("masked").await;
    tab.press("read -s SECRET\r").await;
    // Typed any earlier it would be shown by the terminal itself.
    let echo =
        "stty -a <\"$(TMUX_TMPDIR=@ tmux -L tethra display-message -p -t masked '#{pane_tty}')\"";
    let echo = echo.replace('@', &format!("'{}'", rig.tmux_dir()));
    let deadline = Instant::now() + PATIENCE;
    while !rig.exec(&echo).await.contains(" -echo ") {
        assert!(Instant::now() < deadline, "read -s does not hide its input");
        sleep(Duration::from_millis(50)).await;
    }
    let marks = tab.marks.len();
    tab.press("hunter2\r").await;
    tab.until("the end of the read", |tab| tab.marks.len() > marks)
        .await;
    tab.run("echo \"got-$SECRET\"", "got-hunter2").await;
    assert_eq!(tab.printed_since(0).matches("hunter2").count(), 1);
}

/// Ctrl-C reaches the program, and its block says how it ended. In tmux, and
/// without it, where the program has its signals from sshd.
async fn ctrl_c_ends_a_program(shell: Shell) {
    let rig = Rig::behind(shell).await;
    for session in [Some("interrupt"), None] {
        let mut tab = rig.attach(session).await;
        tab.first_prompt().await;
        let marks = tab.marks.len();
        tab.press("sleep 60\r").await;
        tab.until("the start of the command", |tab| {
            tab.marks[marks..].contains(&BlockEvent::OutputStart)
        })
        .await;
        // The mark is sent a moment before the program is started.
        sleep(Duration::from_millis(300)).await;
        tab.press("\u{3}").await;
        assert_eq!(tab.command_end(marks).await, Some(130), "in {session:?}");
        assert_eq!(tab.run("echo next-$((5+5))", "next-10").await, Some(0));
    }
}

/// Ctrl-B is tmux's own key everywhere else. Here the program gets it.
async fn the_key_that_tmux_would_take_reaches_the_program(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let mut tab = rig.open("prefix").await;
    tab.a_program_reads("\u{2}", "2").await;
}

/// A host whose logins name no language: text in UTF-8 gets through tmux all
/// the same, in both directions. A tmux client that goes by the locale prints
/// `_` for every character it does not know.
async fn utf8_arrives_on_a_host_without_a_locale(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let locale = rig.exec("echo \"locale=$LANG$LC_ALL$LC_CTYPE\"").await;
    assert_eq!(locale, "locale=", "this host has a locale");
    rig.tmux("kill-server 2>/dev/null || true").await;
    let mut tab = rig.open("utf8").await;

    // As bytes, so that the typed line is ASCII: an accented letter, two wide
    // characters and an emoji.
    let line = "printf 'caf\\303\\251 \\346\\227\\245\\346\\234\\254 \\360\\237\\232\\200-%s\\n' $((40+3))";
    tab.run(line, "-43").await;
    let wanted = "caf\u{e9} \u{65e5}\u{672c} \u{1f680}-43";
    let printed = tab.printed_since(0);
    assert!(printed.contains(wanted), "the tab is not UTF-8:\n{printed}");
    // What is typed reaches a program byte for byte. (The line editors of the
    // shells go by the locale themselves, with and without tmux.)
    tab.a_program_reads("\u{e9}\u{65e5}", "195 169 230 151 165")
        .await;
    let rows = rig.rows("utf8").await;
    assert!(rows.iter().any(|row| row == wanted), "{}", rows.join("\n"));
}

/// The app says one thing for a tab whose shell has ended and another for one
/// whose connection was lost, and offers to connect again only for the second.
async fn the_app_is_told_why_a_tab_ended(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let exited = |status, signal: Option<&str>, mux_alive| PtyEnd::Exited {
        status,
        signal: signal.map(str::to_owned),
        mux_alive,
    };
    // Without tmux the shell's own end is seen. In it, it is that of the tmux
    // client, and the session is asked for.
    for (typed, alone) in [
        ("exit 3", exited(Some(3), None, None)),
        ("kill -9 $$", exited(None, Some("KILL"), None)),
    ] {
        let mut tab = rig.attach(None).await;
        tab.first_prompt().await;
        tab.press(&format!("{typed}\r")).await;
        assert_eq!(tab.ends().await, alone, "{typed} without tmux");

        let mut tab = rig.open("ended").await;
        tab.press(&format!("{typed}\r")).await;
        let over = exited(Some(0), None, Some(false));
        assert_eq!(tab.ends().await, over, "{typed} in tmux");
    }
    for session in [None, Some("ended")] {
        let mut tab = rig.attach(session).await;
        tab.first_prompt().await;
        rig.drop_connections().await;
        assert_eq!(tab.ends().await, PtyEnd::Lost, "in {session:?}");
    }
    // The shell in tmux has not noticed, and the next attempt finds it.
    assert_eq!(
        rig.tmux("has-session -t '=ended' && echo there").await,
        "there"
    );
}

/// A tab, a command beside it and the file browser are on the same host: the
/// shell the port stands for, in the rig's home.
async fn tab_command_and_files_are_on_the_same_host(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let version = "echo \"shell=${ZSH_VERSION:+zsh}${BASH_VERSION%%.*} in $PWD\"";
    let name = match shell {
        Shell::Zsh => "zsh",
        Shell::Bash => "3",
    };
    let expect = format!("shell={name} in {}", rig.home());
    assert_eq!(rig.exec(version).await, expect);

    let mut tab = rig.open("host").await;
    tab.run(version, &expect).await;
    tab.run("echo \"mux=${TMUX:+yes} $TERM\"", "mux=yes tmux-256color")
        .await;

    in_time(PATIENCE, "the file browser", async {
        let sftp = rig.mgr.sftp(rig.host_id).await.expect("the file browser");
        let start = sftp.canonicalize(".").await.expect("its first directory");
        assert_eq!(start, Path::new(&rig.home()));
        sftp.close().await.expect("close the file browser");
    })
    .await;
}

/// A transfer that was broken off goes on behind what has arrived, whatever
/// the earlier try counted, and the file is whole at the end. The app took the
/// length of the file at its source for what the host had: nothing more was
/// sent, and half a file was called complete.
async fn a_transfer_goes_on_behind_what_has_arrived(shell: Shell) {
    const PART: u64 = 300_000;
    let rig = Rig::behind(shell).await;
    let dir = tempfile::tempdir().expect("a directory of this machine");
    // No two pieces of it are the same.
    let whole: Vec<u8> = (0..250_000u32).flat_map(u32::to_le_bytes).collect();
    let (here, back) = (dir.path().join("here"), dir.path().join("back"));
    std::fs::write(&here, &whole).expect("the file");
    let there = "goes-on.bin";

    in_time(PATIENCE, "the transfers", async {
        let sftp = rig.mgr.sftp(rig.host_id).await.expect("the file browser");
        for counted in [PART, PART + 70_000, whole.len() as u64] {
            for up in [true, false] {
                // The first try ends in the middle.
                let control = TransferControl::new();
                let cancel = control.clone();
                let stop = move |now: TransferProgress| {
                    if now.bytes_transferred >= PART {
                        cancel.cancel();
                    }
                    Ok(())
                };
                let first = if up {
                    sftp.put_with(&here, there, 0, &control, stop).await
                } else {
                    sftp.get_with(there, &back, 0, &control, stop).await
                };
                assert!(matches!(first, Err(Error::TransferCancelled)), "{first:?}");

                let on = TransferControl::new();
                let mut from = None;
                let count = |now: TransferProgress| {
                    from.get_or_insert(now.bytes_transferred);
                    Ok(())
                };
                let sent = if up {
                    sftp.put_with(&here, there, counted, &on, count).await
                } else {
                    sftp.get_with(there, &back, counted, &on, count).await
                };
                assert_eq!(sent.expect("the second try"), whole.len() as u64);
                assert!(
                    from.is_some_and(|from| from > 65_536),
                    "it began again: {from:?}"
                );
                if up {
                    sftp.get(there, &back).await.expect("read it back");
                }
                let got = std::fs::read(&back).expect("what arrived");
                assert!(
                    got == whole,
                    "up: {up}, counted {counted}: {} bytes",
                    got.len()
                );
            }
        }

        // A file that has become shorter is another one, and so is one that
        // is gone on the host.
        std::fs::write(&here, &whole[..1000]).expect("a shorter file");
        for counted in [PART, 500] {
            let on = TransferControl::new();
            sftp.put_with(&here, there, counted, &on, |_| Ok(()))
                .await
                .expect("the other file");
            sftp.get(there, &back).await.expect("read it back");
            assert_eq!(std::fs::read(&back).expect("what arrived"), &whole[..1000]);
            sftp.remove_file(there).await.expect("take it away");
        }
        sftp.close().await.expect("close the file browser");
    })
    .await;
}

/// A folder that was broken off is sent, or fetched, once more from the start.
/// What has arrived is in the way of nothing: the server says only "Failure"
/// for a directory that is there.
async fn a_folder_can_be_sent_once_more(shell: Shell) {
    let rig = Rig::behind(shell).await;
    let dir = tempfile::tempdir().expect("a directory of this machine");
    let (here, back) = (dir.path().join("here"), dir.path().join("back"));
    std::fs::create_dir_all(here.join("inner/empty")).expect("its folders");
    for name in ["a", "inner/b", "inner/c"] {
        std::fs::write(here.join(name), name.repeat(50_000)).expect("its files");
    }
    let there = "sent-again";

    in_time(PATIENCE, "the folder", async {
        let sftp = rig.mgr.sftp(rig.host_id).await.expect("the file browser");
        for up in [true, false] {
            for time in ["first", "second"] {
                let control = TransferControl::new();
                let sent = if up {
                    sftp.put_tree(&here, there, &control, |_| Ok(())).await
                } else {
                    sftp.get_tree(there, &back, &control, |_| Ok(())).await
                };
                let sent = sent.expect("the folder");
                assert_eq!(
                    sent.failures,
                    Vec::<String>::new(),
                    "up: {up}, the {time} time"
                );
                assert_eq!((sent.files_done, sent.files_total), (3, 3));
            }
        }
        for name in ["a", "inner/b", "inner/c"] {
            let got = std::fs::read(back.join(name)).expect("what arrived");
            assert!(
                got == name.repeat(50_000).as_bytes(),
                "{name} is another file"
            );
        }
        assert!(back.join("inner/empty").is_dir());
        sftp.close().await.expect("close the file browser");
    })
    .await;
}

/// A host that hangs fails the test that waits for it, and says what for.
async fn a_host_that_gives_no_answer_is_not_waited_for(shell: Shell) {
    let mut rig = Rig::behind(shell).await;
    rig.patience = Duration::from_secs(1);
    let asking = tokio::spawn(async move { rig.exec("sleep 15").await });
    let failure = asking.await.expect_err("the test went on").into_panic();
    assert_eq!(
        failure.downcast_ref::<String>().map(String::as_str),
        Some("sleep 15: no answer in 1s")
    );
}

/// Each of these functions as a test of its own on both hosts.
/// A tab opens in the folder it is told, in tmux and without it, and at home
/// where there is no such folder, or none to get into. The name comes from the
/// host, so it can be anything.
async fn a_tab_starts_in_the_folder_it_is_given(shell: Shell) {
    let rig = Rig::behind(shell).await;
    // The rig's home is a folder on this Mac.
    let work = format!("{}/folders", rig.home());
    let names = [
        "it's \"so\" $(touch run) `touch run` ; touch run & %s \\134 #",
        "-two\nlines\nTETHRA_EOF_WRAP\ntouch run\nTETHRA_EOF_HOOK\n",
        "wörk __TETHRA_MARK_KEY__",
    ];
    let mut cases = Vec::new();
    for name in names {
        let folder = format!("{work}/{name}");
        std::fs::create_dir_all(&folder).expect("a folder");
        cases.push((folder.clone(), folder));
    }
    let closed = format!("{work}/closed");
    std::fs::create_dir_all(&closed).expect("a folder");
    let nobody = std::os::unix::fs::PermissionsExt::from_mode(0o600);
    std::fs::set_permissions(&closed, nobody).expect("a folder nobody gets into");
    for folder in [format!("{work}{}", "/folder".repeat(570)), closed] {
        cases.push((folder, rig.home()));
    }
    for (number, (folder, expected)) in cases.iter().enumerate() {
        let session = format!("folder{number}");
        for session in [Some(session.as_str()), None] {
            let size = Tab::size();
            let opening = rig
                .mgr
                .open_pty_spaced(rig.host_id, size, session, false, Some(folder));
            let opened = in_time(rig.patience, "open a tab", opening).await;
            let mut tab = Tab::new(opened.unwrap_or_else(|err| panic!("open a tab: {err}")));
            tab.first_prompt().await;
            let line = "printf %s \"$PWD\" >\"$HOME/where\"; echo to''ld";
            assert_eq!(tab.run(line, "told").await, Some(0));
            let is = std::fs::read_to_string(format!("{}/where", rig.home())).expect("where");
            assert_eq!(&is, expected, "{session:?}");
            let text = tab.text();
            assert!(
                !text.contains("cd:") && !text.contains("ermission"),
                "{text}"
            );
        }
    }
    assert!(!Path::new(&format!("{}/run", rig.home())).exists());
}

macro_rules! on_both_hosts {
    ($($test:ident),* $(,)?) => {
        mod zsh {
            $(
                #[tokio::test]
                #[ignore = "needs the host rig: scripts/qa-rig.sh"]
                async fn $test() {
                    super::$test(super::Shell::Zsh).await;
                }
            )*
        }
        mod bash {
            $(
                #[tokio::test]
                #[ignore = "needs the host rig: scripts/qa-rig.sh"]
                async fn $test() {
                    super::$test(super::Shell::Bash).await;
                }
            )*
        }
    };
}

on_both_hosts![
    marks_arrive_and_tmux_stays_invisible,
    a_tab_without_tmux_has_the_same_marks,
    a_session_survives_a_reconnect_with_its_state,
    a_session_survives_a_connection_that_dies,
    a_session_without_the_integration_is_replaced,
    every_command_has_one_pair_of_marks,
    attaching_at_the_same_size_leaves_one_copy_of_the_screen,
    typing_echoes_without_a_stall,
    output_of_a_program_called_top_stays,
    a_program_killed_in_the_alternate_screen_is_cleared_away,
    a_password_is_read_and_not_shown,
    ctrl_c_ends_a_program,
    the_key_that_tmux_would_take_reaches_the_program,
    utf8_arrives_on_a_host_without_a_locale,
    the_app_is_told_why_a_tab_ended,
    tab_command_and_files_are_on_the_same_host,
    a_transfer_goes_on_behind_what_has_arrived,
    a_folder_can_be_sent_once_more,
    a_tab_starts_in_the_folder_it_is_given,
    a_host_that_gives_no_answer_is_not_waited_for,
];
