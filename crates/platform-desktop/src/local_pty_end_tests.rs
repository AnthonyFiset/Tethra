//! What the app is told when a local session ends, and that a session ends
//! when the app wants it to, whatever its program is doing at that moment.

use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use platform::{LocalPty, LocalPtySession, PtyEnd, PtySize, ShellSpec};
use portable_pty::{CommandBuilder, native_pty_system};
use tokio::sync::{mpsc, oneshot};

use super::{DesktopLocalPty, signal_name};

/// How long a test waits for what must happen. Long, because the machine may
/// be busy with something else.
const LIMIT: Duration = Duration::from_secs(60);

/// What must not take long is done by then.
const SOON: Duration = Duration::from_secs(15);

struct Running {
    session: Box<dyn LocalPtySession>,
    output: mpsc::Receiver<Bytes>,
    end: oneshot::Receiver<PtyEnd>,
}

/// Run `script` in a session, in a shell that reads no start-up file.
fn run(script: &str) -> Running {
    let spec = ShellSpec {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cwd: None,
        env: Vec::new(),
    };
    let (mut session, output) = DesktopLocalPty
        .spawn(spec, PtySize::new(80, 24))
        .expect("spawn");
    let end = session.take_end().expect("word of the end");
    assert!(session.take_end().is_none(), "there is one end to tell");
    Running {
        session,
        output,
        end,
    }
}

fn wait_for<T>(what: &str, mut look: impl FnMut() -> Option<T>) -> T {
    let asked = Instant::now();
    loop {
        if let Some(found) = look() {
            return found;
        }
        assert!(asked.elapsed() < LIMIT, "{what}: not in {LIMIT:?}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn reason(end: &mut oneshot::Receiver<PtyEnd>) -> PtyEnd {
    wait_for("the reason", || match end.try_recv() {
        Ok(end) => Some(end),
        Err(oneshot::error::TryRecvError::Empty) => None,
        Err(oneshot::error::TryRecvError::Closed) => panic!("no reason was given"),
    })
}

fn exited(status: Option<u32>, signal: Option<&str>) -> PtyEnd {
    PtyEnd::Exited {
        status,
        signal: signal.map(str::to_owned),
        mux_alive: None,
    }
}

/// The process id a script printed first: `echo $$`.
fn process_id(output: &mut mpsc::Receiver<Bytes>) -> String {
    let mut printed = Vec::new();
    wait_for("the process id", || {
        while !printed.contains(&b'\n') {
            printed.extend_from_slice(&output.try_recv().ok()?);
        }
        let text = String::from_utf8_lossy(&printed).into_owned();
        text.lines().next().map(str::to_owned)
    })
}

fn is_running(process_id: &str) -> bool {
    Command::new("/bin/kill")
        .args(["-0", process_id])
        .stderr(Stdio::null())
        .status()
        .expect("ask for a process")
        .success()
}

/// Close the session on a thread of its own, so that one that never closes
/// fails the test instead of holding it up for ever.
fn close(session: Box<dyn LocalPtySession>) {
    let (done, closed) = std_mpsc::channel();
    std::thread::spawn(move || done.send(session.close()));
    let asked = Instant::now();
    closed
        .recv_timeout(LIMIT)
        .expect("the session is still open")
        .expect("close");
    assert!(asked.elapsed() < SOON, "{:?}", asked.elapsed());
}

#[test]
fn the_exit_status_of_a_program_is_reported() {
    for status in [0, 3] {
        let mut running = run(&format!("exit {status}"));
        assert_eq!(reason(&mut running.end), exited(Some(status), None));
    }
}

/// A shell that exits has to end the session within a few seconds. The reader
/// used to keep waiting on `EIO`, and Linux does not report the terminal
/// closed when the child has gone, so the output never stopped.
#[test]
fn a_shell_that_exits_ends_the_session_within_a_few_seconds() {
    let started = Instant::now();
    let mut running = run("echo bye; exit 0");
    let limit = Duration::from_secs(5);
    let mut end = None;
    let mut output_ended = false;
    while started.elapsed() < limit && (end.is_none() || !output_ended) {
        if end.is_none() {
            match running.end.try_recv() {
                Ok(reason) => end = Some(reason),
                Err(oneshot::error::TryRecvError::Empty) => {}
                Err(oneshot::error::TryRecvError::Closed) => panic!("no reason was given"),
            }
        }
        match running.output.try_recv() {
            Ok(_) => {}
            Err(mpsc::error::TryRecvError::Disconnected) => output_ended = true,
            Err(mpsc::error::TryRecvError::Empty) => {}
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let elapsed = started.elapsed();
    assert_eq!(
        end,
        Some(exited(Some(0), None)),
        "the session was still open after {elapsed:?}"
    );
    assert!(output_ended, "output did not end after {elapsed:?}");
}

#[test]
fn the_signal_that_ended_a_program_is_reported() {
    // USR1 and USR2 have other numbers on other systems.
    for name in ["KILL", "HUP", "TERM", "USR1", "USR2"] {
        let mut running = run(&format!("kill -{name} $$; sleep 120"));
        assert_eq!(reason(&mut running.end), exited(None, Some(name)));
    }
}

/// The numbers differ between systems, so the system is asked.
///
/// bash is asked, not `/bin/sh`. On Debian and Ubuntu that is dash, and its
/// `kill -l` has no name for SIGSTKFLT: signal 16 comes back as `16`. bash
/// names it STKFLT, which is the name the kernel and SSH use.
#[test]
fn signals_have_the_names_the_system_gives_them() {
    for number in 1..32 {
        let told = Command::new("bash")
            .args(["-c", &format!("kill -l {number}")])
            .output()
            .expect("ask bash");
        let name = String::from_utf8_lossy(&told.stdout).trim().to_owned();
        // Two names for one signal.
        let name = name.replace("POLL", "IO");
        assert_eq!(signal_name(number), name, "signal {number}");
    }
    assert_eq!(signal_name(99), "99");
}

/// A shell ends while the key that ended it is still held down.
#[test]
fn the_end_of_a_program_is_noticed_while_keys_arrive() {
    let mut running = run("read -r line; exit 4");
    let mut session = running.session;
    let (released, held) = std_mpsc::channel::<()>();
    let key = std::thread::spawn(move || {
        let pause = Duration::from_millis(10);
        while held.recv_timeout(pause) == Err(std_mpsc::RecvTimeoutError::Timeout) {
            let _ = session.write(b"\n");
        }
    });
    let end = reason(&mut running.end);
    drop(released);
    key.join().expect("the key");
    assert_eq!(end, exited(Some(4), None));
}

/// Whatever was printed before the end is delivered, all of it, however far
/// behind the app is.
#[test]
fn nothing_printed_before_the_end_is_lost() {
    let mut running = run("yes 0123456789 | head -n 60000; echo over; exit 5");
    std::thread::sleep(Duration::from_millis(300));
    let mut printed = Vec::new();
    wait_for("the end of the output", || {
        loop {
            match running.output.try_recv() {
                Ok(chunk) => printed.extend_from_slice(&chunk),
                Err(mpsc::error::TryRecvError::Empty) => return None,
                Err(mpsc::error::TryRecvError::Disconnected) => return Some(()),
            }
        }
    });
    let printed = String::from_utf8_lossy(&printed);
    assert_eq!(printed.matches("0123456789\r\n").count(), 60_000);
    let tail = printed.len().saturating_sub(48);
    assert!(
        printed.ends_with("over\r\n"),
        "output ended with {:?}",
        &printed[tail..]
    );
    assert_eq!(reason(&mut running.end), exited(Some(5), None));
}

#[test]
fn a_session_the_app_closes_says_so() {
    let mut running = run("echo $$; exec cat");
    let program = process_id(&mut running.output);
    assert!(is_running(&program));
    close(running.session);
    assert_eq!(reason(&mut running.end), PtyEnd::Closed);
    assert!(!is_running(&program), "the program outlived its session");

    // Letting go of it closes it as well.
    let mut running = run("echo $$; exec cat");
    let program = process_id(&mut running.output);
    drop(running.session);
    assert_eq!(reason(&mut running.end), PtyEnd::Closed);
    assert!(!is_running(&program), "the program outlived its session");
}

/// The app takes output only as fast as it can show it, and from a tab nobody
/// looks at perhaps not at all. A program cannot exit while the terminal holds
/// something it printed, so what is left has to go somewhere.
#[test]
fn a_session_whose_output_nobody_takes_closes_at_once() {
    for script in [
        "echo $$; exec yes",
        // One that has to be killed.
        "trap '' HUP; echo $$; while :; do echo still here; done",
    ] {
        let mut running = run(script);
        let program = process_id(&mut running.output);
        // Every buffer on the way to the app is full by then.
        std::thread::sleep(Duration::from_millis(500));
        close(running.session);
        assert_eq!(reason(&mut running.end), PtyEnd::Closed);
        assert!(!is_running(&program), "{script}: still running");
    }
}

/// The same when there is nobody left to take it.
#[test]
fn a_session_nobody_listens_to_closes_at_once() {
    let mut running = run("echo $$; exec yes");
    let program = process_id(&mut running.output);
    drop(running.output);
    std::thread::sleep(Duration::from_millis(300));
    close(running.session);
    assert_eq!(reason(&mut running.end), PtyEnd::Closed);
    assert!(!is_running(&program), "the program outlived its session");
}

/// The thread that owns a program. Through a session, nothing can be asked of
/// it while the terminal still takes what was written before.
struct Owner {
    commands: std_mpsc::Sender<super::Command>,
    output: BufReader<Box<dyn Read + Send>>,
    end: oneshot::Receiver<PtyEnd>,
    /// See `DesktopLocalPtySession::writer`.
    _writer: std_mpsc::Sender<super::Input>,
}

impl Owner {
    fn start(script: &str) -> Self {
        let size = super::to_portable_size(PtySize::new(80, 24));
        let pair = native_pty_system().openpty(size).expect("a terminal");
        let mut command = CommandBuilder::new("/bin/sh");
        command.args(["-c", script]);
        let child = pair.slave.spawn_command(command).expect("spawn");
        drop(pair.slave);
        let output = pair.master.try_clone_reader().expect("a reader");
        let (commands, received) = std_mpsc::channel();
        let (ended, end) = oneshot::channel();
        let (_worker, writer) = super::spawn_worker(
            received,
            pair.master,
            child,
            ended,
            Arc::new(AtomicBool::new(false)),
        )
        .expect("a thread");
        Self {
            commands,
            output: BufReader::new(output),
            end,
            _writer: writer,
        }
    }

    fn line(&mut self) -> String {
        let mut line = String::new();
        let asked = Instant::now();
        loop {
            match self.output.read_line(&mut line) {
                Ok(0) => panic!("the program printed nothing"),
                Ok(_) => return line.trim().to_owned(),
                // Linux reads are non-blocking, so the line may not be here yet.
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(asked.elapsed() < LIMIT, "the program printed nothing");
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("output: {error}"),
            }
        }
    }

    /// Ask for something, and give back where the answer comes.
    fn ask(
        &self,
        command: impl FnOnce(std_mpsc::Sender<platform::Result<()>>) -> super::Command,
    ) -> std_mpsc::Receiver<platform::Result<()>> {
        let (reply, answer) = std_mpsc::channel();
        self.commands.send(command(reply)).expect("it listens");
        answer
    }
}

/// A terminal takes a few hundred characters that its program has not read,
/// and then none until it does. A long paste into one that hangs waits there.
#[test]
fn a_session_whose_program_does_not_read_closes_at_once() {
    let mut owner = Owner::start("stty raw -echo; echo $$; exec sleep 120");
    let program = owner.line();
    let pasted = owner.ask(|reply| super::Command::Write(vec![b'x'; 1 << 20], reply));
    let waits = pasted.recv_timeout(Duration::from_millis(500));
    assert!(waits.is_err(), "the terminal took it all: {waits:?}");

    let size = PtySize::new(100, 30);
    let resized = owner.ask(|reply| super::Command::Resize(size, reply));
    let resized = resized.recv_timeout(SOON).expect("it is still waiting");
    resized.expect("resize");

    let closed = owner.ask(super::Command::Close);
    let closed = closed.recv_timeout(SOON).expect("it is still open");
    closed.expect("close");
    assert_eq!(reason(&mut owner.end), PtyEnd::Closed);
    assert!(!is_running(&program), "the program outlived its session");
    // Whoever pasted does not wait for ever either.
    let pasted = pasted.recv_timeout(SOON).expect("an answer");
    assert!(pasted.is_err(), "nobody can have read it");
}

/// A program may still read for a moment after it was told to end. What was
/// typed while it did not is meant for nobody any more.
#[test]
fn what_waits_behind_a_paste_is_not_written_once_the_session_closes() {
    let file = std::env::temp_dir().join(format!("tethra-waited-{}", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let mut owner = Owner::start(&format!(
        "stty raw -echo; trap 'cat >\"{}\"' HUP; echo ready; sleep 120 & wait",
        file.display()
    ));
    assert_eq!(owner.line(), "ready");
    let pasted = owner.ask(|reply| super::Command::Write(vec![b'x'; 1 << 16], reply));
    let typed = owner.ask(|reply| super::Command::Write(b"typed".to_vec(), reply));
    let waits = pasted.recv_timeout(Duration::from_millis(500));
    assert!(waits.is_err(), "the terminal took it all: {waits:?}");

    let closed = owner.ask(super::Command::Close);
    let closed = closed.recv_timeout(SOON).expect("it is still open");
    closed.expect("close");
    assert!(typed.recv_timeout(SOON).is_err(), "it was written");
    let read = std::fs::read_to_string(&file);
    let _ = std::fs::remove_file(&file);
    let read = read.expect("it read something");
    assert!(!read.is_empty() && !read.contains("typed"));
}

/// A command that was typed and not entered is not run by closing the tab.
#[test]
fn closing_a_session_enters_nothing() {
    let file = std::env::temp_dir().join(format!("tethra-entered-{}", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let script = format!(
        "trap '' HUP; echo ready; IFS= read -r line; echo \"$line\" >'{}'; sleep 120",
        file.display()
    );
    let mut running = run(&script);
    wait_for("the prompt", || running.output.try_recv().ok());
    running.session.write(b"rm -rf half a comm").expect("write");
    close(running.session);
    std::thread::sleep(Duration::from_millis(300));
    let entered = std::fs::read_to_string(&file);
    let _ = std::fs::remove_file(&file);
    assert!(entered.is_err(), "it read {entered:?}");
}

#[test]
fn a_session_that_has_ended_takes_no_input_and_can_be_closed() {
    let mut running = run("read line");
    assert!(running.session.is_open());
    running.session.write(b"\n").expect("it reads a line");
    reason(&mut running.end);
    wait_for("the end of the session", || {
        (!running.session.is_open()).then_some(())
    });
    assert!(running.session.write(b"late").is_err());
    running
        .session
        .close()
        .expect("there is nothing left to do");
}
