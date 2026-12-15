//! Desktop local PTY implementation backed by `portable-pty`.

use std::convert::Infallible;
use std::future::poll_fn;
#[cfg(not(target_os = "linux"))]
use std::io::Read;
#[cfg(not(target_os = "linux"))]
use std::io::Write;
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::pin::pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::task::{Context, Poll, Wake, Waker};
use std::thread::{JoinHandle, Thread};
use std::time::{Duration, Instant};

use bytes::Bytes;
use platform::{
    LocalPty, LocalPtySession, PlatformError, PtyEnd, PtySize, Result, ShellPlace, ShellSpec,
};
use portable_pty::{CommandBuilder, MasterPty, PtySize as PortableSize, native_pty_system};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, oneshot};

const OUTPUT_CAPACITY: usize = 128;
const READ_CHUNK: usize = 64 * 1024;
/// How often a read looks up to notice that the session is closing. Data
/// itself wakes the wait, so this is not how long a line can sit unread.
#[cfg(target_os = "linux")]
const READ_PAUSE: Duration = Duration::from_millis(5);
/// Consecutive `EIO` while the child is still alive. A transient error during
/// a long write is retried; one that never clears cannot pin the reader.
#[cfg(target_os = "linux")]
const EIO_LIMIT: Duration = Duration::from_secs(2);
/// How long a full terminal waits before a close is noticed.
#[cfg(target_os = "linux")]
const WRITE_PAUSE: Duration = Duration::from_millis(20);

/// How often it is looked whether a program has ended.
const LOOK_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Debug, Default)]
pub struct DesktopLocalPty;

enum Command {
    Write(Vec<u8>, std_mpsc::Sender<Result<()>>),
    Answer(Vec<u8>, std_mpsc::Sender<Result<()>>),
    Resize(PtySize, std_mpsc::Sender<Result<()>>),
    Close(std_mpsc::Sender<Result<()>>),
}

struct DesktopLocalPtySession {
    commands: std_mpsc::Sender<Command>,
    worker: Option<JoinHandle<()>>,
    /// Nothing is ever sent. Letting go of it tells the reader that the
    /// session is closing.
    open: Option<mpsc::Sender<Infallible>>,
    end: Option<oneshot::Receiver<PtyEnd>>,
    place: Option<ShellPlace>,
    /// Dropping the writer enters a line. That line has to wait until the
    /// session itself is gone. Letting go as the program exits races a blank
    /// line into output the app is still reading.
    #[expect(dead_code, reason = "held so its destructor runs with the session")]
    writer: std_mpsc::Sender<Input>,
}

impl LocalPty for DesktopLocalPty {
    fn is_available(&self) -> bool {
        true
    }

    fn default_shell(&self) -> Option<ShellSpec> {
        default_shell()
    }

    fn spawn(
        &self,
        spec: ShellSpec,
        size: PtySize,
    ) -> Result<(Box<dyn LocalPtySession>, mpsc::Receiver<Bytes>)> {
        let pair = native_pty_system()
            .openpty(to_portable_size(size))
            .map_err(no_terminal)?;

        let mut command = CommandBuilder::new(&spec.program);
        command.args(&spec.args);
        if let Some(cwd) = spec.cwd {
            // The name it was reached by, which the shell would not know of a
            // directory behind a symbolic link.
            command.env("PWD", &cwd);
            command.cwd(cwd);
        }
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command.env("TETHRA", "1");
        // The key of another tab's marks, if the app was started from one. A
        // tab has the one in `spec.env` or none.
        command.env_remove("TETHRA_MARK_KEY");
        for (key, value) in spec.env {
            command.env(key, value);
        }
        // `npx --prefix … tauri dev` (and similar) inject npm_config_* into the
        // parent process; nvm refuses to load if those leak into an interactive
        // shell. Strip them so Local feels like Terminal.app.
        scrub_npm_env(&mut command);
        // A local tab is never in the tmux pane the app was started from.
        command.env_remove("TMUX");
        command.env_remove("TMUX_PANE");

        let child = pair.slave.spawn_command(command).map_err(local_error)?;
        drop(pair.slave);

        let place = shell_place(child.as_ref(), pair.master.as_ref());
        let (output_tx, output_rx) = mpsc::channel(OUTPUT_CAPACITY);
        let (open, closing) = mpsc::channel(1);
        // The worker sets this as soon as the child has gone. Linux reports
        // the same EIO for a slave that has exited and for an empty master
        // while a long write is still in progress, so the reader has to know
        // which one it is.
        let child_exited = Arc::new(AtomicBool::new(false));
        // Linux reads have to wait on the terminal. The writer's non-blocking
        // flag is the master's, so a cloned reader has it too, and a read
        // that is not waiting when the program ends comes back as an error
        // with the last line left unread.
        #[cfg(target_os = "linux")]
        {
            set_nonblocking(pair.master.as_raw_fd())?;
            let fd = pair
                .master
                .as_raw_fd()
                .ok_or_else(|| PlatformError::LocalPty("the terminal has no descriptor".into()))?;
            let fd = nix::unistd::dup(fd).map_err(local_error)?;
            let waiting = WaitingReader::new(fd, Arc::clone(&child_exited)).map_err(local_error)?;
            std::thread::Builder::new()
                .name("tethra-local-pty-reader".into())
                .spawn(move || forward_waiting(waiting, output_tx, closing))
                .map_err(local_error)?;
        }
        #[cfg(not(target_os = "linux"))]
        {
            let reader = pair.master.try_clone_reader().map_err(local_error)?;
            std::thread::Builder::new()
                .name("tethra-local-pty-reader".into())
                .spawn(move || forward_output(reader, output_tx, closing))
                .map_err(local_error)?;
        }
        let master = pair.master;

        let (commands, command_rx) = std_mpsc::channel();
        let (end_tx, end_rx) = oneshot::channel();
        let (worker, writer) = spawn_worker(command_rx, master, child, end_tx, child_exited)?;

        Ok((
            Box::new(DesktopLocalPtySession {
                commands,
                worker: Some(worker),
                open: Some(open),
                end: Some(end_rx),
                place,
                writer,
            }),
            output_rx,
        ))
    }
}

#[cfg(unix)]
fn shell_place(shell: &dyn portable_pty::Child, terminal: &dyn MasterPty) -> Option<ShellPlace> {
    Some(ShellPlace {
        pid: shell.process_id()?,
        tty: terminal.tty_name()?,
    })
}

#[cfg(not(unix))]
fn shell_place(_: &dyn portable_pty::Child, _: &dyn MasterPty) -> Option<ShellPlace> {
    None
}

/// Pass on what the terminal prints until it ends.
///
/// An app that is behind with the output holds this thread up, which is what
/// slows the program down. Once the session is closing, the rest is read and
/// dropped: a program does not get to exit while its terminal holds something
/// that nobody reads, not even when it is killed.
#[cfg(not(target_os = "linux"))]
fn forward_output(
    mut terminal: Box<dyn Read + Send>,
    output: mpsc::Sender<Bytes>,
    mut closing: mpsc::Receiver<Infallible>,
) {
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        let count = match terminal.read(&mut buffer) {
            Ok(0) | Err(_) => return,
            Ok(count) => count,
        };
        let data = Bytes::copy_from_slice(&buffer[..count]);
        if !deliver(&output, data, &mut closing) {
            break;
        }
    }
    drop(output);
    // The app may have lost interest without closing the session. Its program
    // is then left waiting, not running for nothing.
    let _ = closing.blocking_recv();
    while matches!(terminal.read(&mut buffer), Ok(count) if count > 0) {}
}

/// Closed after the poll that watches it. Declared first in `WaitingReader`,
/// so it is dropped last.
#[cfg(target_os = "linux")]
struct OwnedFd(std::os::fd::RawFd);

#[cfg(target_os = "linux")]
impl Drop for OwnedFd {
    fn drop(&mut self) {
        let _ = nix::unistd::close(self.0);
    }
}

/// A read end that waits until the terminal has something to say.
///
/// The descriptor is non-blocking, like every duplicate of the master. Waiting
/// elsewhere and then reading is what keeps the last line: Linux reports an
/// error, and nothing else, once the program has already gone.
#[cfg(target_os = "linux")]
struct WaitingReader {
    fd: OwnedFd,
    poll: mio::Poll,
    child_exited: Arc<AtomicBool>,
    /// First `EIO` of the current streak, while the child is still alive.
    eio_since: Option<Instant>,
    /// One extra readable burst after the child has gone, then stop.
    exit_drained: bool,
}

#[cfg(target_os = "linux")]
impl WaitingReader {
    fn new(fd: std::os::fd::RawFd, child_exited: Arc<AtomicBool>) -> std::io::Result<Self> {
        let poll = match mio::Poll::new() {
            Ok(poll) => poll,
            Err(error) => {
                let _ = nix::unistd::close(fd);
                return Err(error);
            }
        };
        if let Err(error) = poll.registry().register(
            &mut mio::unix::SourceFd(&fd),
            mio::Token(0),
            mio::Interest::READABLE,
        ) {
            let _ = nix::unistd::close(fd);
            return Err(error);
        }
        Ok(Self {
            fd: OwnedFd(fd),
            poll,
            child_exited,
            eio_since: None,
            exit_drained: false,
        })
    }

    /// The next bytes, or nothing once the terminal has ended.
    fn read(
        &mut self,
        buffer: &mut [u8],
        closing: &mut mpsc::Receiver<Infallible>,
    ) -> Option<usize> {
        let mut events = mio::Events::with_capacity(8);
        loop {
            match nix::unistd::read(self.fd.0, buffer) {
                Ok(0) => return None,
                Ok(count) => {
                    self.eio_since = None;
                    // Bytes were still there, so a later EIO can take one more
                    // burst. A success is what clears the "already drained" bit.
                    self.exit_drained = false;
                    return Some(count);
                }
                Err(nix::errno::Errno::EINTR) => continue,
                Err(nix::errno::Errno::EAGAIN) => {}
                // EIO is what Linux says when the slave has gone, and also
                // what it says for an empty master while the slave is still
                // writing a long line. After the child has exited it is the
                // end (one last readable burst, then stop). While the child
                // is alive it is retried, and a streak that never clears
                // still ends so a missed exit cannot pin the reader.
                Err(nix::errno::Errno::EIO) => {
                    if output_is_closing(closing) || self.child_has_exited() {
                        if self.exit_drained {
                            return None;
                        }
                        self.exit_drained = true;
                        events.clear();
                        match self.poll.poll(&mut events, Some(Duration::from_millis(20))) {
                            Ok(()) if events.iter().any(|event| event.is_readable()) => {
                                events.clear();
                                continue;
                            }
                            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                                self.exit_drained = false;
                                continue;
                            }
                            _ => return None,
                        }
                    }
                    let started = self.eio_since.get_or_insert_with(Instant::now);
                    if started.elapsed() >= EIO_LIMIT {
                        return None;
                    }
                    std::thread::sleep(READ_PAUSE);
                    continue;
                }
                Err(_) => return None,
            }
            if output_is_closing(closing) || (self.child_has_exited() && self.exit_drained) {
                return None;
            }
            // The child has gone and this read is only waiting. The same
            // deadline as a stuck EIO applies, so a descriptor that never
            // reports closed cannot hold the session open.
            if self.child_has_exited() {
                let started = self.eio_since.get_or_insert_with(Instant::now);
                if started.elapsed() >= EIO_LIMIT {
                    return None;
                }
            }
            match self.poll.poll(&mut events, Some(READ_PAUSE)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
        }
    }

    fn child_has_exited(&self) -> bool {
        self.child_exited.load(Ordering::Acquire)
    }
}

#[cfg(target_os = "linux")]
fn forward_waiting(
    mut terminal: WaitingReader,
    output: mpsc::Sender<Bytes>,
    mut closing: mpsc::Receiver<Infallible>,
) {
    let mut buffer = vec![0u8; READ_CHUNK];
    while let Some(count) = terminal.read(&mut buffer, &mut closing) {
        let data = Bytes::copy_from_slice(&buffer[..count]);
        if !deliver(&output, data, &mut closing) {
            break;
        }
    }
    drop(output);
    let _ = closing.blocking_recv();
    while matches!(nix::unistd::read(terminal.fd.0, &mut buffer), Ok(count) if count > 0) {}
}

/// Hand `data` to the app, however long it has no room for it. `false`: the
/// session is closing, or there is nobody to take it.
fn deliver(
    output: &mpsc::Sender<Bytes>,
    data: Bytes,
    closing: &mut mpsc::Receiver<Infallible>,
) -> bool {
    let data = match output.try_send(data) {
        Ok(()) => return true,
        Err(TrySendError::Closed(_)) => return false,
        Err(TrySendError::Full(data)) => data,
    };
    let mut room = pin!(output.reserve());
    let room = block_on(poll_fn(|cx| match closing.poll_recv(cx) {
        Poll::Ready(_) => Poll::Ready(None),
        Poll::Pending => room.as_mut().poll(cx).map(|room| room.ok()),
    }));
    room.map(|room| room.send(data)).is_some()
}

/// Wait for a future on a thread that belongs to no runtime.
fn block_on<T>(future: impl Future<Output = T>) -> T {
    struct Unpark(Thread);
    impl Wake for Unpark {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }
    let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut cx = Context::from_waker(&waker);
    let mut future = pin!(future);
    loop {
        match future.as_mut().poll(&mut cx) {
            Poll::Ready(value) => return value,
            Poll::Pending => std::thread::park(),
        }
    }
}

/// Input for a program, and who waits for the terminal to take it.
type Input = (Vec<u8>, std_mpsc::Sender<Result<()>>);

/// The thread that writes to the terminal. The terminal holds it up for as long
/// as the program does not read, which may be for ever. Once the session is
/// `closing`, what has not been written yet is not written any more.
///
/// The writer is let go of when nobody holds the sender any longer. It enters
/// a line when it goes, so a half-typed line is not left sitting in the
/// terminal. The session holds a sender until the session itself is gone:
/// letting go as the program exits puts that line into the program's output.
fn spawn_writer(
    master: &dyn MasterPty,
    closing: Arc<AtomicBool>,
) -> Result<std_mpsc::Sender<Input>> {
    // A full Linux terminal does not wake a blocked write when its program
    // is killed, so a close would wait for ever. Writes return as soon as
    // the buffer is full. The flag belongs to the master, so the reader
    // sees it too. Letting the library's writer go still enters a line, and
    // with this flag that cannot block.
    #[cfg(target_os = "linux")]
    set_nonblocking(master.as_raw_fd())?;
    let mut terminal = master.take_writer().map_err(local_error)?;

    let (input, waiting) = std_mpsc::channel::<Input>();
    std::thread::Builder::new()
        .name("tethra-local-pty-writer".into())
        .spawn(move || {
            for (data, reply) in waiting {
                if closing.load(Ordering::SeqCst) {
                    continue;
                }
                #[cfg(target_os = "linux")]
                let written = write_without_blocking(&mut terminal, &data, &closing);
                #[cfg(not(target_os = "linux"))]
                let written = terminal.write_all(&data).and_then(|_| terminal.flush());
                let _ = reply.send(written.map_err(local_error));
            }
        })
        .map_err(local_error)?;
    Ok(input)
}

#[cfg(target_os = "linux")]
fn set_nonblocking(fd: Option<std::os::fd::RawFd>) -> Result<()> {
    use nix::fcntl::{FcntlArg, OFlag, fcntl};

    let fd = fd.ok_or_else(|| PlatformError::LocalPty("the terminal has no descriptor".into()))?;
    let flags = fcntl(fd, FcntlArg::F_GETFL).map_err(local_error)?;
    let mut flags = OFlag::from_bits_truncate(flags);
    if flags.contains(OFlag::O_NONBLOCK) {
        return Ok(());
    }
    flags.insert(OFlag::O_NONBLOCK);
    fcntl(fd, FcntlArg::F_SETFL(flags)).map_err(local_error)?;
    Ok(())
}

/// A full buffer waits until the program reads, or until the session closes.
#[cfg(target_os = "linux")]
fn write_without_blocking(
    terminal: &mut Box<dyn std::io::Write + Send>,
    data: &[u8],
    closing: &AtomicBool,
) -> std::io::Result<()> {
    use std::io::{ErrorKind, Write};

    let mut rest = data;
    while !rest.is_empty() {
        if closing.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                ErrorKind::BrokenPipe,
                "local terminal closed",
            ));
        }
        match terminal.write(rest) {
            Ok(0) => {
                return Err(std::io::Error::new(
                    ErrorKind::WriteZero,
                    "local terminal closed",
                ));
            }
            Ok(count) => rest = &rest[count..],
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(WRITE_PAUSE);
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn output_is_closing(closing: &mut mpsc::Receiver<Infallible>) -> bool {
    use tokio::sync::mpsc::error::TryRecvError;

    matches!(closing.try_recv(), Err(TryRecvError::Disconnected))
}

/// The thread that owns the program. `ended` hears how it ended.
fn spawn_worker(
    commands: std_mpsc::Receiver<Command>,
    master: Box<dyn MasterPty + Send>,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    ended: oneshot::Sender<PtyEnd>,
    child_exited: Arc<AtomicBool>,
) -> Result<(JoinHandle<()>, std_mpsc::Sender<Input>)> {
    let closing = Arc::new(AtomicBool::new(false));
    let input = spawn_writer(master.as_ref(), Arc::clone(&closing))?;
    // This clone outlives the worker. The worker's own sender goes when the
    // program ends; the session's clone is what keeps the trailing newline
    // from landing in the program's output.
    let writer = input.clone();
    let worker = std::thread::Builder::new()
        .name("tethra-local-pty-control".into())
        .spawn(move || {
            let mut looked = Instant::now();
            let end = loop {
                // Keys may come faster than that for as long as one is held.
                let wait = LOOK_INTERVAL.saturating_sub(looked.elapsed());
                match commands.recv_timeout(wait) {
                    Ok(Command::Write(data, reply)) => {
                        let _ = input.send((data, reply));
                    }
                    Ok(Command::Answer(data, reply)) => {
                        if takes_whole_lines(master.as_ref()) {
                            let _ = reply.send(Ok(()));
                        } else {
                            let _ = input.send((data, reply));
                        }
                    }
                    Ok(Command::Resize(size, reply)) => {
                        let result = master.resize(to_portable_size(size)).map_err(local_error);
                        let _ = reply.send(result);
                    }
                    Ok(Command::Close(reply)) => {
                        child_exited.store(true, Ordering::Release);
                        closing.store(true, Ordering::SeqCst);
                        let kill_result = child.kill().map_err(local_error);
                        let wait_result = child.wait().map(|_| ()).map_err(local_error);
                        let _ = reply.send(kill_result.and(wait_result));
                        break PtyEnd::Closed;
                    }
                    Err(std_mpsc::RecvTimeoutError::Timeout) => match child.try_wait() {
                        Ok(Some(status)) => {
                            // A write into a full terminal is still waiting.
                            // The program has gone, so it will not read. The
                            // reader treats the next EIO as the end.
                            child_exited.store(true, Ordering::Release);
                            closing.store(true, Ordering::SeqCst);
                            break exited(child.as_mut(), &status);
                        }
                        Err(_) => {
                            child_exited.store(true, Ordering::Release);
                            closing.store(true, Ordering::SeqCst);
                            break PtyEnd::Exited {
                                status: None,
                                signal: None,
                                mux_alive: None,
                            };
                        }
                        Ok(None) => looked = Instant::now(),
                    },
                    Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                        child_exited.store(true, Ordering::Release);
                        closing.store(true, Ordering::SeqCst);
                        let _ = child.kill();
                        let _ = child.wait();
                        break PtyEnd::Closed;
                    }
                }
            };
            let _ = ended.send(end);
        })
        .map_err(local_error)?;
    Ok((worker, writer))
}

/// Whether programs get what is typed line by line, after an Enter. `cat`,
/// `sleep` and a build leave it like that. A shell at its prompt does not, nor
/// does a program that reads single keys or an answer of the terminal.
#[cfg(unix)]
fn takes_whole_lines(terminal: &dyn MasterPty) -> bool {
    use nix::sys::termios::LocalFlags;
    terminal
        .get_termios()
        .is_some_and(|modes| modes.local_flags.contains(LocalFlags::ICANON))
}

#[cfg(not(unix))]
fn takes_whole_lines(_: &dyn MasterPty) -> bool {
    false
}

/// A session's input goes through the queue of the thread that owns the
/// terminal, whoever sends it.
struct DesktopLocalPtyInput(std_mpsc::Sender<Command>);

impl platform::LocalPtyInput for DesktopLocalPtyInput {
    fn write(&self, data: Vec<u8>) -> Result<()> {
        request(&self.0, |reply| Command::Write(data, reply))
    }

    fn answer(&self, data: Vec<u8>) -> Result<()> {
        request(&self.0, |reply| Command::Answer(data, reply))
    }

    fn resize(&self, size: PtySize) -> Result<()> {
        let (reply, _) = std_mpsc::channel();
        self.0
            .send(Command::Resize(size, reply))
            .map_err(|_| PlatformError::LocalPty("local terminal closed".into()))
    }
}

impl LocalPtySession for DesktopLocalPtySession {
    fn input(&self) -> Option<Box<dyn platform::LocalPtyInput>> {
        Some(Box::new(DesktopLocalPtyInput(self.commands.clone())))
    }

    fn write(&mut self, data: &[u8]) -> Result<()> {
        request(&self.commands, |reply| Command::Write(data.to_vec(), reply))
    }

    fn resize(&mut self, size: PtySize) -> Result<()> {
        request(&self.commands, |reply| Command::Resize(size, reply))
    }

    fn take_end(&mut self) -> Option<oneshot::Receiver<PtyEnd>> {
        self.end.take()
    }

    fn place(&self) -> Option<ShellPlace> {
        self.place.clone().filter(|_| self.is_open())
    }

    fn is_open(&self) -> bool {
        // The worker is done once the shell is.
        let worker = self.worker.as_ref();
        worker.is_some_and(|worker| !worker.is_finished())
    }

    fn close(mut self: Box<Self>) -> Result<()> {
        self.open = None;
        let (reply, closed) = std_mpsc::channel();
        let _ = self.commands.send(Command::Close(reply));
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        // No answer: the program had ended before.
        closed.try_recv().unwrap_or(Ok(()))
    }
}

impl Drop for DesktopLocalPtySession {
    fn drop(&mut self) {
        if self.worker.is_some() {
            let (reply, _rx) = std_mpsc::channel();
            let _ = self.commands.send(Command::Close(reply));
        }
    }
}

fn request(
    commands: &std_mpsc::Sender<Command>,
    command: impl FnOnce(std_mpsc::Sender<Result<()>>) -> Command,
) -> Result<()> {
    let (reply, response) = std_mpsc::channel();
    commands
        .send(command(reply))
        .map_err(|_| PlatformError::LocalPty("local terminal closed".into()))?;
    response
        .recv()
        .map_err(|_| PlatformError::LocalPty("local terminal worker stopped".into()))?
}

fn default_shell() -> Option<ShellSpec> {
    let program = resolve_shell()?;
    let args = if cfg!(target_os = "macos") {
        vec!["-l".into()]
    } else {
        Vec::new()
    };
    Some(ShellSpec {
        program,
        args,
        cwd: crate::home_dir().ok(),
        env: Vec::new(),
    })
}

#[cfg(unix)]
fn resolve_shell() -> Option<PathBuf> {
    std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .or_else(|| {
            let fallback = if cfg!(target_os = "macos") {
                Path::new("/bin/zsh")
            } else {
                Path::new("/bin/bash")
            };
            fallback.is_file().then(|| fallback.to_path_buf())
        })
}

#[cfg(windows)]
fn resolve_shell() -> Option<PathBuf> {
    ["pwsh.exe", "powershell.exe", "cmd.exe"]
        .into_iter()
        .find_map(find_on_path)
}

#[cfg(windows)]
fn find_on_path(program: &str) -> Option<PathBuf> {
    std::env::var_os("PATH").and_then(|path| {
        std::env::split_paths(&path)
            .map(|dir| dir.join(program))
            .find(|candidate| candidate.is_file())
    })
}

fn to_portable_size(size: PtySize) -> PortableSize {
    PortableSize {
        rows: size.rows,
        cols: size.cols,
        pixel_width: size.pixel_width,
        pixel_height: size.pixel_height,
    }
}

fn scrub_npm_env(command: &mut CommandBuilder) {
    let keys: Vec<String> = std::env::vars()
        .map(|(key, _)| key)
        .filter(|key| {
            let lower = key.to_ascii_lowercase();
            lower.starts_with("npm_config_") || lower.starts_with("npm_package_")
        })
        .collect();
    for key in keys {
        command.env_remove(key);
    }
}

fn local_error(error: impl std::fmt::Display) -> PlatformError {
    PlatformError::LocalPty(error.to_string())
}

/// Why there is no terminal. The library tells the system's error in words only,
/// as Rust prints it.
fn no_terminal(error: impl std::fmt::Display) -> PlatformError {
    // EAGAIN is 35 on a Mac and 11 elsewhere.
    const ENXIO: i32 = 6;
    const EAGAIN: i32 = if cfg!(target_vendor = "apple") {
        35
    } else {
        11
    };
    let said = error.to_string();
    let all_taken = [ENXIO, EAGAIN]
        .iter()
        .any(|code| said.contains(&format!("{{ code: {code},")));
    if all_taken {
        PlatformError::NoFreeTerminal
    } else {
        local_error(said)
    }
}

/// How a program that has ended did so.
fn exited(
    child: &mut (dyn portable_pty::Child + Send + Sync),
    status: &portable_pty::ExitStatus,
) -> PtyEnd {
    // The library's status has the signal only as a sentence to show.
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        let child: &mut dyn portable_pty::Child = child;
        let status = child.downcast_mut::<std::process::Child>();
        let status = status.and_then(|child| child.try_wait().ok().flatten());
        if let Some(signal) = status.and_then(|status| status.signal()) {
            return PtyEnd::Exited {
                status: None,
                signal: Some(signal_name(signal)),
                mux_alive: None,
            };
        }
    }
    #[cfg(not(unix))]
    let _ = child;
    PtyEnd::Exited {
        status: Some(status.exit_code()),
        signal: None,
        mux_alive: None,
    }
}

/// The name of a signal, without `SIG`, as SSH has it for a program on a host.
#[cfg(unix)]
fn signal_name(number: i32) -> String {
    // By number, from 1.
    let names: &[&str] = if cfg!(target_os = "macos") {
        &[
            "HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "EMT", "FPE", "KILL", "BUS", "SEGV",
            "SYS", "PIPE", "ALRM", "TERM", "URG", "STOP", "TSTP", "CONT", "CHLD", "TTIN", "TTOU",
            "IO", "XCPU", "XFSZ", "VTALRM", "PROF", "WINCH", "INFO", "USR1", "USR2",
        ]
    } else if cfg!(target_os = "linux") {
        &[
            "HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "BUS", "FPE", "KILL", "USR1", "SEGV",
            "USR2", "PIPE", "ALRM", "TERM", "STKFLT", "CHLD", "CONT", "STOP", "TSTP", "TTIN",
            "TTOU", "URG", "XCPU", "XFSZ", "VTALRM", "PROF", "WINCH", "IO", "PWR", "SYS",
        ]
    } else {
        &[]
    };
    let name = usize::try_from(number - 1)
        .ok()
        .and_then(|at| names.get(at));
    name.map_or_else(|| number.to_string(), ToString::to_string)
}

#[cfg(all(test, unix))]
#[path = "local_pty_end_tests.rs"]
mod end_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_shell_is_available() {
        let local = DesktopLocalPty;
        assert!(local.is_available());
        assert!(local.default_shell().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_computer_without_a_free_terminal_says_so() {
        // As the library puts it.
        let refused = |kind: std::io::ErrorKind, code| {
            let error = std::io::Error::from_raw_os_error(code);
            assert_eq!(error.kind(), kind, "{error}");
            no_terminal(format!("failed to openpty: {error:?}")).to_string()
        };
        let busy = if cfg!(target_vendor = "apple") {
            35
        } else {
            11
        };
        let none_left = "This computer has no free terminal left. \
                         Close some tabs or other terminal windows, then try again.";
        let not_configured = std::io::Error::from_raw_os_error(6).kind();
        assert_eq!(refused(not_configured, 6), none_left);
        assert_eq!(refused(std::io::ErrorKind::WouldBlock, busy), none_left);
        // Too many open files: no tab would help.
        let files = refused(std::io::Error::from_raw_os_error(24).kind(), 24);
        assert!(files.starts_with("local PTY error: "), "{files}");
    }

    /// Input goes in beside the session, in order, and does not keep it open.
    #[cfg(unix)]
    #[test]
    fn input_does_not_need_the_session() {
        let spec = ShellSpec {
            program: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".into(),
                "stty raw -echo; echo ready; head -c 6; \
                 until [ \"$(stty size)\" = '43 101' ]; do sleep 0.05; done; \
                 echo sized; cat"
                    .into(),
            ],
            cwd: None,
            env: Vec::new(),
        };
        let (mut session, mut output) = DesktopLocalPty
            .spawn(spec, PtySize::new(80, 24))
            .expect("spawn");
        // What is typed before this would be echoed.
        let first = output.blocking_recv().expect("output");
        assert!(first.starts_with(b"ready"), "{first:?}");

        let input = session.input().expect("input");
        drop(session.input());
        input.write(b"abc".to_vec()).expect("write");
        input.resize(PtySize::new(101, 43)).expect("resize");
        session.write(b"def").expect("write");
        let received = read_until(output, "sized");
        assert!(received.contains("abcdefsized"), "{received}");

        session.close().expect("close");
        assert!(input.write(b"x".to_vec()).is_err());
        assert!(input.resize(PtySize::new(80, 24)).is_err());
    }

    /// An answer of the terminal is for a program that reads single keys.
    /// Where lines are read it would wait, and be typed at the next prompt.
    #[cfg(unix)]
    #[test]
    fn an_answer_reaches_no_program_that_reads_lines() {
        let spec = ShellSpec {
            program: PathBuf::from("/bin/sh"),
            args: vec![
                "-c".into(),
                "echo lines; read -r line; echo \"[$line]\"; \
                 stty -icanon -echo; echo keys; head -c 6; echo done"
                    .into(),
            ],
            cwd: None,
            env: Vec::new(),
        };
        let (session, mut output) = DesktopLocalPty
            .spawn(spec, PtySize::new(80, 24))
            .expect("spawn");
        let input = session.input().expect("input");
        assert!(
            output
                .blocking_recv()
                .expect("output")
                .starts_with(b"lines")
        );
        input.answer(b"answer".to_vec()).expect("an answer");
        input.write(b"typed\n".to_vec()).expect("write");
        let mut received = String::new();
        while !received.contains("keys") {
            let more = output.blocking_recv().expect("output");
            received.push_str(&String::from_utf8_lossy(&more));
        }
        assert!(received.contains("[typed]"), "{received}");
        assert!(!received.contains("answer"), "{received}");
        input.answer(b"answer".to_vec()).expect("an answer");
        let received = read_until(output, "done");
        assert!(received.contains("answerdone"), "{received}");
        session.close().expect("close");
    }

    #[cfg(unix)]
    #[test]
    fn local_shell_roundtrip() {
        let spec = ShellSpec {
            program: PathBuf::from("/bin/sh"),
            args: Vec::new(),
            cwd: None,
            // An interactive sh is bash on macOS: without these it reads the
            // history file of whoever runs the test and rewrites it on exit.
            env: vec![
                ("HISTFILE".to_string(), "/dev/null".to_string()),
                ("ENV".to_string(), String::new()),
            ],
        };
        let (mut session, output) = DesktopLocalPty
            .spawn(spec, PtySize::new(80, 24))
            .expect("spawn");
        session
            .write(b"printf 'tethra-pty-ok\\n'; exit\n")
            .expect("write");
        let received = read_until(output, "tethra-pty-ok");
        assert!(received.contains("tethra-pty-ok"), "{received}");
    }

    /// The app can be started from a pane of tmux (`tauri dev`, `open`), and
    /// then has the two variables that say "this terminal is that pane". A
    /// shell that inherits them sends its marks to a tmux that is not there,
    /// and a tmux command typed in it acts on the other terminal. Nor does a
    /// tab have the key of the one the app was started from.
    #[cfg(unix)]
    #[test]
    fn a_local_shell_is_not_in_the_tmux_pane_the_app_was_started_from() {
        const PANE: &str = "%tethra-test";
        // All tests share this process and its environment, so the variables
        // are given to a second run of this one test.
        if std::env::var("TMUX_PANE").as_deref() != Ok(PANE) {
            let run = std::process::Command::new(std::env::current_exe().expect("test binary"))
                .args([
                    "--exact",
                    "local_pty::tests::a_local_shell_is_not_in_the_tmux_pane_the_app_was_started_from",
                ])
                .env("TMUX", "/nonexistent/tethra-test,1,0")
                .env("TMUX_PANE", PANE)
                .env("TETHRA_MARK_KEY", "of-another-tab")
                .output()
                .expect("run this test again");
            let report = String::from_utf8_lossy(&run.stdout);
            assert!(
                run.status.success() && report.contains(" 1 passed"),
                "{report}{}",
                String::from_utf8_lossy(&run.stderr)
            );
            return;
        }
        let found = |env: Vec<(String, String)>| {
            let spec = ShellSpec {
                program: PathBuf::from("/bin/sh"),
                args: vec![
                    "-c".into(),
                    "echo \"found: <${TMUX-}${TMUX_PANE-}${TETHRA_MARK_KEY-}>\"".into(),
                ],
                cwd: None,
                env,
            };
            let (_session, output) = DesktopLocalPty
                .spawn(spec, PtySize::new(80, 24))
                .expect("spawn");
            read_until(output, ">")
        };
        let received = found(Vec::new());
        assert!(received.contains("found: <>"), "{received}");
        let received = found(vec![("TETHRA_MARK_KEY".into(), "its-own".into())]);
        assert!(received.contains("found: <its-own>"), "{received}");
    }

    /// The text of the error goes to the window.
    #[cfg(unix)]
    #[test]
    fn a_shell_that_does_not_start_says_nothing_of_its_environment() {
        let spec = ShellSpec {
            program: PathBuf::from("/nonexistent/zsh"),
            args: vec!["-l".into()],
            cwd: None,
            env: vec![("TETHRA_MARK_KEY".into(), "secret-digits".into())],
        };
        let failed = DesktopLocalPty.spawn(spec, PtySize::new(80, 24));
        let error = failed.err().expect("there is no such shell").to_string();
        assert!(error.contains("/nonexistent/zsh"), "{error}");
        assert!(!error.contains("secret-digits"), "{error}");
        assert!(!error.contains("TETHRA_MARK_KEY"), "{error}");
    }

    /// What a session writes, up to and including the read that holds `text`;
    /// what there is when it ends, or after five seconds.
    #[cfg(unix)]
    fn read_until(mut output: mpsc::Receiver<Bytes>, text: &str) -> String {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut received = Vec::new();
        while std::time::Instant::now() < deadline {
            match output.try_recv() {
                Ok(chunk) => received.extend_from_slice(&chunk),
                Err(mpsc::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(mpsc::error::TryRecvError::Disconnected) => break,
            }
            if String::from_utf8_lossy(&received).contains(text) {
                break;
            }
        }
        String::from_utf8_lossy(&received).into_owned()
    }
}
