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

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use ssh_client_core::model::{Host, KnownHostKey, PtySize};
use ssh_client_core::ssh::{
    HostStore, InMemoryHostStore, PtyHandle, SessionManager, StaticAuthProvider,
};
use ssh_client_core::terminal::{BlockEvent, Osc133Parser, TMUX_INTEGRATION_VERSION};
use tokio::sync::mpsc::Receiver;
use tokio::time::{Instant, sleep, timeout, timeout_at};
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

/// The height of every tab here.
const ROWS: u32 = 30;

const ALT_SCREEN_ENTER: &str = "\u{1b}[?1049h";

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
        let hosts = Arc::new(InMemoryHostStore::new());
        let host_id = hosts.insert(host).await;
        let mgr = SessionManager::with_defaults(
            hosts as Arc<dyn HostStore>,
            Arc::new(StaticAuthProvider::private_key(key, None)),
        );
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
        pane.lines().map(|row| row.trim_end().to_owned()).collect()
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
        let size = PtySize::new(120, ROWS);
        let opening = self.mgr.open_pty_named(self.host_id, size, session);
        let opened = in_time(self.patience, "open a tab", opening).await;
        let opened = opened.unwrap_or_else(|err| panic!("open a tab: {err}"));
        Tab {
            handle: opened.handle,
            output: opened.output,
            raw: Vec::new(),
            parser: Osc133Parser::new(),
            marks: Vec::new(),
        }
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

/// One terminal tab: what the host prints into it, the marks that the app's
/// parser reads in that, and the keyboard.
struct Tab {
    handle: PtyHandle,
    output: Receiver<bytes::Bytes>,
    raw: Vec<u8>,
    parser: Osc133Parser,
    marks: Vec<BlockEvent>,
}

impl Tab {
    fn take(&mut self, chunk: &[u8]) {
        self.raw.extend_from_slice(chunk);
        self.marks.extend(self.parser.push(chunk));
    }

    /// The characters printed since the output had this many bytes.
    fn printed_since(&self, start: usize) -> String {
        characters(&self.raw[start..])
    }

    /// The letters of the marks so far: `A` a prompt, `B` its end, `C` a
    /// command starts, `D` it ends.
    fn letters(&self) -> String {
        let letter = |mark: &BlockEvent| match mark {
            BlockEvent::PromptStart => 'A',
            BlockEvent::CommandStart => 'B',
            BlockEvent::OutputStart => 'C',
            BlockEvent::CommandEnd { .. } => 'D',
        };
        self.marks.iter().map(letter).collect()
    }

    /// Reads on until this holds. When it does not in time, or the tab ends
    /// before, fails with all that was printed.
    async fn until(&mut self, what: &str, holds: impl Fn(&Self) -> bool) {
        let deadline = Instant::now() + PATIENCE;
        while !holds(self) {
            let why = match timeout_at(deadline, self.output.recv()).await {
                Ok(Some(chunk)) => {
                    self.take(&chunk);
                    continue;
                }
                Ok(None) => "the tab ended",
                Err(_) => "it took too long",
            };
            panic!(
                "waiting for {what}: {why}. Marks: {}. Printed:\n{}",
                self.letters(),
                self.printed_since(0)
            );
        }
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

    async fn press(&mut self, keys: &str) {
        in_time(
            PATIENCE,
            "write to the tab",
            self.handle.write(keys.as_bytes()),
        )
        .await
        .expect("write to the tab");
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

    /// Whether the app is told, in time, that the tab has ended.
    async fn ends(&mut self) -> bool {
        let deadline = Instant::now() + PATIENCE;
        loop {
            match timeout_at(deadline, self.output.recv()).await {
                Ok(Some(chunk)) => self.take(&chunk),
                Ok(None) => return true,
                Err(_) => return false,
            }
        }
    }

    async fn close(self) {
        in_time(PATIENCE, "close the tab", self.handle.close())
            .await
            .expect("close the tab");
    }
}

/// The characters in a piece of terminal output, without its escape
/// sequences. tmux passes the shell's marks on as they come and draws the pane
/// a moment later, so a mark can stand in the middle of a word.
fn characters(raw: &[u8]) -> String {
    let mut out = Vec::new();
    let mut bytes = raw.iter().copied();
    while let Some(byte) = bytes.next() {
        if byte != 0x1b {
            out.push(byte);
            continue;
        }
        match bytes.next() {
            // CSI: up to a byte from @ to ~.
            Some(b'[') => while bytes.next().is_some_and(|b| !(0x40..=0x7e).contains(&b)) {},
            // OSC and DCS: up to BEL or ESC \. No string here holds another
            // ESC, so the one of that pair ends it, and its \ goes with it.
            Some(b']' | b'P') => {
                if bytes.find(|&b| b == 0x07 || b == 0x1b) == Some(0x1b) {
                    bytes.next();
                }
            }
            // ESC ( and one byte more. All others are complete.
            Some(b'(') => {
                bytes.next();
            }
            _ => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// tmux lets the shell's marks through, and nothing of its own is seen.
async fn assert_tmux_is_invisible(rig: &Rig, tab: &Tab) {
    assert!(
        !String::from_utf8_lossy(&tab.raw).contains(ALT_SCREEN_ENTER),
        "tmux drew into the alternate screen, where nothing scrolls back"
    );
    assert_eq!(rig.tmux("show -gv status").await, "off");
    assert_eq!(rig.tmux("show -gv allow-passthrough").await, "on");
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
    assert!(tab.ends().await, "the tab does not know that it is dead");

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
    let stream = String::from_utf8_lossy(&tab.raw).replace("\u{1b}[1;1H", "\u{1b}[H");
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

    let start = tab.raw.len();
    let typed = "abcdefghijklmnopqrst";
    let mut waits = Vec::new();
    for end in 1..=typed.len() {
        let pressed = Instant::now();
        tab.press(&typed[end - 1..end]).await;
        tab.until("the echo of a key", |tab| {
            tab.printed_since(start).contains(&typed[..end])
        })
        .await;
        waits.push(pressed.elapsed());
    }
    waits.sort();
    let (median, worst) = (waits[waits.len() / 2], waits[waits.len() - 1]);
    println!("a key to its echo: median {median:?}, worst {worst:?}");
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
    // Both stand for the real thing, which need not be installed: `top` has a
    // name from that list, `pager` uses the alternate screen and leaves it.
    let programs = "top() { printf 'TOP-LINE-%s\\n' 1 2 3 4 5; }; \
                    pager() { printf '\\033[?1049h\\033[H\\033[2Jpage'; sleep 0.3; printf '\\033[?1049l'; }; \
                    echo defined-$((40+2))";
    tab.run(programs, "defined-42").await;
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
    // The frame is spelled so that the typed line does not contain it.
    tab.press(
        "sh -c 'printf \"\\033[?1049h\\033[H\\033[2Jframe-$((6*7))\"; sleep 0.3; kill -9 $$'\r",
    )
    .await;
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
    tab_command_and_files_are_on_the_same_host,
    a_host_that_gives_no_answer_is_not_waited_for,
];
