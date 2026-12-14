#!/usr/bin/env python3
"""Record what a real shell writes while a scripted session is typed into it.

Standard library only. Reads one job (JSON) from the file named on the command
line, starts the shell on a pseudo-terminal the way the app starts it, sends
each step's bytes and stores the bytes that come back.

    capture.py <job.json> <raw-out.json>

The shell runs in a rig that keeps the recording free of this machine at the
source: a private HOME copied from a fixture, a private temp dir, the host
name `rig`, the user name `rig`, and for tmux a private socket directory with
its own server. What the rig cannot hide (file owners, absolute paths) is left
to the scrub step of scripts/replay.mjs. The raw file written here names this
machine and must never be committed.
"""

import base64
import errno
import fcntl
import json
import os
import pty
import pwd
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import termios
import time

STD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
# The directories the app's wrappers put first on PATH when they exist. The rig
# lists them itself, after its own bin directory, so the wrappers leave the
# order alone and the rig's tmux stays first.
EXTRA_PATH = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin"
# sun_path of a Unix socket address on macOS; Linux allows 108.
SOCKET_PATH_LIMIT = 104
FORBIDDEN_SOCKETS = ("tethra", "default")


class CaptureError(Exception):
    pass


def now_ms():
    return time.monotonic() * 1000.0


def exchange(fd, data, wait):
    """Sends `data` and returns the bytes the shell writes after it.

    Without `until`: wait up to `first` ms for the first byte (a key may echo
    nothing), then until `quiet` ms pass in silence. With `until` (a regular
    expression over the bytes of this step): read until it matches, then until
    `quiet` ms of silence. `pause` holds that count up first. `max` bounds all
    of it; a pattern that never shows is an error, because the recording would
    stop in the middle of a command.

    The answer is read while the bytes go out. A shell that echoes a long paste
    stops reading once nobody takes the echo, and whoever only writes then
    waits for it for ever.
    """
    quiet = float(wait.get("quiet", 60))
    first = float(wait.get("first", 400))
    pause = float(wait.get("pause", 0))
    limit = float(wait.get("max", 4000))
    until = wait.get("until")
    pattern = re.compile(until.encode("utf-8")) if until else None
    left = memoryview(data)
    buf = b""
    start = now_ms()
    last = start + pause
    matched = pattern is None
    ended = False
    while not ended:
        now = now_ms()
        rest = limit + pause - (now - start)
        if rest <= 0:
            break
        timeout = rest
        if matched and not left:
            silence = quiet if buf or pattern is not None else first
            if now - last >= silence:
                break
            timeout = min(silence - (now - last), rest)
        ready, free, _ = select.select([fd], [fd] if left else [], [], timeout / 1000.0)
        try:
            if ready:
                chunk = os.read(fd, 65536)
                ended = not chunk
                buf += chunk
                last = max(last, now_ms())
                if not matched and pattern.search(buf):
                    matched = True
            # Read the end first. A Linux pty still accepts a write after the
            # program has gone, and that byte would look as if the shell took it.
            if free and not ended:
                left = left[os.write(fd, left):]
                last = max(last, now_ms())
        except BlockingIOError:
            continue
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            ended = True
    if left:
        raise CaptureError(
            "the shell %s %d of %d bytes"
            % ("ended and left" if ended else "did not take within %d ms" % limit, len(left), len(data))
        )
    if not matched:
        raise CaptureError(
            "%s; got %d bytes ending %r"
            % (
                "the shell ended before the pattern %r appeared" % until
                if ended
                else "the pattern %r did not appear within %d ms" % (until, limit),
                len(buf),
                buf[-120:],
            )
        )
    return buf


def tool_version(argv, pattern):
    try:
        out = subprocess.run(
            argv, capture_output=True, text=True, timeout=10, env={"PATH": STD_PATH}
        )
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.search(pattern, out.stdout + out.stderr)
    return match.group(1) if match else None


def os_name():
    if sys.platform == "darwin":
        version = tool_version(["/usr/bin/sw_vers", "-productVersion"], r"([0-9.]+)")
        return "macOS %s" % (version or "?")
    return sys.platform


def this_machine(rig_dir):
    """Strings that identify this machine and its user. The scrub step
    replaces every one of them; they never leave the raw recording."""
    entry = pwd.getpwuid(os.getuid())
    hosts = {socket.gethostname(), socket.gethostname().split(".")[0]}
    for key in ("ComputerName", "LocalHostName", "HostName"):
        try:
            out = subprocess.run(
                ["/usr/sbin/scutil", "--get", key],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if out.returncode == 0 and out.stdout.strip():
                hosts.add(out.stdout.strip())
        except (OSError, subprocess.SubprocessError):
            pass
    roots = {rig_dir, os.path.realpath(rig_dir)}
    for root in list(roots):
        if root.startswith("/private/"):
            roots.add(root[len("/private"):])
    full_name = entry.pw_gecos.split(",")[0].strip()
    return {
        "roots": sorted(roots),
        "home": entry.pw_dir,
        "login": entry.pw_name,
        "fullName": full_name,
        "hosts": sorted(h for h in hosts if h),
    }


def write_file(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    os.chmod(path, mode)


def prepare_rig(job):
    """A fresh private HOME and temp dir for this recording."""
    rig = job["rigDir"]
    if os.path.lexists(rig):
        shutil.rmtree(rig)
    above = os.path.realpath(rig)
    while above != os.path.dirname(above):
        above = os.path.dirname(above)
        if os.path.lexists(os.path.join(above, ".git")):
            raise CaptureError("%s is inside the repository %s, which the shell would report as its own" % (rig, above))
    home = os.path.join(rig, "home", "rig")
    tmp = os.path.join(rig, "tmp")
    os.makedirs(tmp)
    fixture_home = os.path.join(job["fixtureDir"], "home")
    if os.path.isdir(fixture_home):
        shutil.copytree(fixture_home, home, symlinks=True)
    else:
        os.makedirs(home)
    # Ubuntu's /etc/bash.bashrc prints a sudo hint when this file is missing.
    write_file(os.path.join(home, ".hushlogin"), "", 0o600)
    setup = os.path.join(job["fixtureDir"], "setup.sh")
    if os.path.isfile(setup):
        env = {
            "HOME": home,
            "PATH": STD_PATH,
            "TMPDIR": tmp,
            "TZ": "UTC",
            "LANG": "en_US.UTF-8",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_SYSTEM": "/dev/null",
            "GIT_AUTHOR_NAME": "rig",
            "GIT_AUTHOR_EMAIL": "rig@example.invalid",
            "GIT_COMMITTER_NAME": "rig",
            "GIT_COMMITTER_EMAIL": "rig@example.invalid",
            "GIT_AUTHOR_DATE": "2025-01-01T00:00:00Z",
            "GIT_COMMITTER_DATE": "2025-01-01T00:00:00Z",
        }
        done = subprocess.run(
            ["/bin/sh", setup], cwd=home, env=env, capture_output=True, text=True, timeout=60
        )
        if done.returncode != 0:
            raise CaptureError("fixture setup.sh failed: %s" % done.stderr.strip()[-400:])
    return home, tmp


def local_shell(job, shell_path, tmp):
    """The shell as the app starts one for a local terminal, by the plan of the
    app's own core."""
    plan = job["local"]
    start_up = os.path.join(tmp, "start-up")
    for name, content in plan["files"]:
        write_file(os.path.join(start_up, name), content, 0o600)

    def placed(text):
        return text.replace("@START_UP@", start_up)

    argv = [shell_path] + [placed(arg) for arg in plan["args"]]
    return argv, {name: placed(value) for name, value in plan["env"]}


TMUX_SHIM = """#!/bin/sh
# Every tmux call of the recorded session goes to the recording's own server:
# the socket it names is left out wherever it stands among the options before
# the command, because tmux obeys the last one.
left=$#
options=1
while [ "$left" -gt 0 ]; do
  arg=$1; shift; left=$((left - 1))
  if [ "$options" = 1 ]; then
    case $arg in
      -L) shift; left=$((left - 1)); continue ;;
      -L*) continue ;;
      -S*) echo "tmux: the recording cannot use a socket by its path" >&2; exit 1 ;;
      -c|-f|-T) set -- "$@" "$arg" "$1"; shift; left=$((left - 1)); continue ;;
      -*) ;;
      *) options=0 ;;
    esac
  fi
  set -- "$@" "$arg"
done
exec '%s' -L '%s' "$@"
"""


def tmux_rig(job, rig):
    """A tmux of the recording's own: a private socket directory and a `tmux`
    first on PATH that sends every call to the recording's socket name, so the
    name the app uses is never opened."""
    conf = job.get("tmux") or {}
    socket_name = conf.get("socket") or "tethra-replay"
    if socket_name in FORBIDDEN_SOCKETS or not re.fullmatch(r"[A-Za-z0-9_-]+", socket_name):
        raise CaptureError("tmux socket name %r is not allowed" % socket_name)
    tmpdir = conf.get("tmpdir")
    if not tmpdir:
        raise CaptureError("the job names no private tmux directory")
    socket_dir = os.path.join(tmpdir, "tmux-%d" % os.getuid())
    socket_path = os.path.join(socket_dir, socket_name)
    # What is found here when the recording ends is stopped (see stop_tmux), so
    # this has to be a directory in which nobody else keeps a server.
    if os.path.realpath(tmpdir) == os.path.realpath("/tmp"):
        raise CaptureError("%s is where every tmux keeps its socket; the recording needs a directory of its own" % tmpdir)
    for name in FORBIDDEN_SOCKETS:
        if os.path.lexists(os.path.join(socket_dir, name)):
            raise CaptureError("%s holds a tmux socket named %r; the recording needs a directory of its own" % (socket_dir, name))
    os.makedirs(tmpdir, exist_ok=True)
    os.chmod(tmpdir, 0o700)
    if len(socket_path.encode()) >= SOCKET_PATH_LIMIT:
        raise CaptureError(
            "tmux socket path is %d bytes, the limit is %d: %s"
            % (len(socket_path.encode()), SOCKET_PATH_LIMIT - 1, socket_path)
        )
    real = shutil.which("tmux", path=EXTRA_PATH + ":" + STD_PATH)
    if not real:
        raise CaptureError("tmux is not installed")
    probe = {"real": real, "socket": socket_name, "tmpdir": tmpdir}
    if os.path.exists(socket_path):
        if tmux_answers(probe):
            raise CaptureError("a tmux server already uses %s" % socket_path)
        # A server that was stopped leaves its socket file behind.
        os.unlink(socket_path)
    if re.search(r"tmux\s+-S\b", job["wrapper"]):
        raise CaptureError("the wrapper names a socket path; the rig cannot redirect it")
    shim = os.path.join(rig, "bin", "tmux")
    write_file(shim, TMUX_SHIM % (real, socket_name), 0o755)
    return {
        "real": real,
        "socket": socket_name,
        "tmpdir": tmpdir,
        "socketDir": socket_dir,
        "socketPath": socket_path,
        "binDir": os.path.dirname(shim),
    }


def tmux_env(tmux):
    return {"PATH": STD_PATH, "TMUX_TMPDIR": tmux["tmpdir"]}


def tmux_answers(tmux):
    """True while a server listens on the recording's socket."""
    try:
        out = subprocess.run(
            [tmux["real"], "-L", tmux["socket"], "list-sessions"],
            env=tmux_env(tmux),
            capture_output=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return out.returncode == 0


def stop_tmux(tmux):
    """Stop the recording's server, and only it. Returns what went wrong."""
    problems = []
    pid = None
    try:
        out = subprocess.run(
            [tmux["real"], "-L", tmux["socket"], "display-message", "-p", "#{pid}"],
            env=tmux_env(tmux),
            capture_output=True,
            text=True,
            timeout=10,
        )
        if out.returncode == 0 and out.stdout.strip().isdigit():
            pid = int(out.stdout.strip())
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        subprocess.run(
            [tmux["real"], "-L", tmux["socket"], "kill-server"],
            env=tmux_env(tmux),
            capture_output=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as error:
        problems.append("kill-server: %s" % error)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if not tmux_answers(tmux) and (pid is None or not alive(pid)):
            break
        time.sleep(0.05)
    if tmux_answers(tmux):
        problems.append("the tmux server on %s still answers" % tmux["socketPath"])
    elif os.path.exists(tmux["socketPath"]):
        # The stopped server's socket file; nothing listens on it any more.
        os.unlink(tmux["socketPath"])
    if pid is not None and alive(pid):
        problems.append("the tmux server (pid %d) is still running" % pid)
    # A session that got past the rig's `tmux` has a server on another socket
    # here. It is stopped by that socket's full path: a name would be looked up
    # in the directory that the app uses if this one were gone.
    for name in FORBIDDEN_SOCKETS:
        path = os.path.join(tmux["socketDir"], name)
        if not os.path.exists(path):
            continue
        try:
            subprocess.run([tmux["real"], "-S", path, "kill-server"], env=tmux_env(tmux), capture_output=True, timeout=10)
            os.unlink(path)
        except FileNotFoundError:
            pass
        except (OSError, subprocess.SubprocessError) as error:
            problems.append("the tmux server on %s was not stopped: %s" % (path, error))
        problems.append("the recorded session opened a tmux socket of its own, named %r" % name)
    return problems


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def stop_child(pid, master):
    """End the recorded shell and what it started (its own process group)."""
    try:
        os.close(master)
    except OSError:
        pass
    for sig, grace in ((signal.SIGHUP, 1.0), (signal.SIGTERM, 1.0), (signal.SIGKILL, 2.0)):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline:
            try:
                done, _ = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                return
            if done == pid:
                return
            time.sleep(0.02)


def kept_rows(tmux):
    """What tmux has kept of the rows of its one pane, as the app asks for it
    (kept_rows_script in crates/core/src/ssh/kept_history.rs)."""
    answer = subprocess.run(
        [tmux["real"], "-u", "-L", tmux["socket"]]
        + ["display-message", "-p", "#{history_size} #{pane_width} #{pane_height} #{alternate_on}", ";"]
        + ["capture-pane", "-p", "-e", "-J", "-S", "-"],
        env=tmux_env(tmux),
        capture_output=True,
        timeout=10,
    )
    if answer.returncode != 0:
        raise CaptureError("tmux does not say what it has kept: %s" % answer.stderr.decode("utf-8", "replace").strip())
    facts, _, text = answer.stdout.partition(b"\n")
    history, cols, rows, other = (int(fact) for fact in facts.split())
    text = b"\r\n".join(text.split(b"\n")[:-1])
    told = {"cols": cols, "rows": rows, "history": history, "text": base64.b64encode(text).decode("ascii")}
    return {**told, "fullScreen": True} if other else told


def set_size(fd, size):
    cols, rows = size
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def record(job):
    shell = job["shell"]
    via = job["via"]
    if shell not in ("zsh", "bash"):
        raise CaptureError("unknown shell %r" % shell)
    shell_path = "/bin/%s" % shell
    rig = job["rigDir"]
    home, tmp = prepare_rig(job)

    env = {
        "HOME": home,
        "USER": "rig",
        "LOGNAME": "rig",
        "HOST": "rig",
        "HOSTNAME": "rig",
        "SHELL": shell_path,
        "TERM": "xterm-256color",
        "LANG": "en_US.UTF-8",
        "TZ": "UTC",
        "TMPDIR": tmp,
        "PATH": STD_PATH,
        # Ubuntu's /etc/zsh/zshrc otherwise prints keypad sequences on stdout.
        "DEBIAN_PREVENT_KEYBOARD_CHANGES": "1",
    }
    if job.get("markKeyEnv"):
        env["TETHRA_MARK_KEY"] = job["markKeyEnv"]

    tmux = None
    if via == "direct":
        env["COLORTERM"] = "truecolor"
        argv, extra = local_shell(job, shell_path, tmp)
        env.update(extra)
    elif via in ("ssh", "tmux"):
        # An SSH server hands the command to the user's shell with -c.
        argv = [shell_path, "-c", job["wrapper"]]
        if via == "tmux":
            tmux = tmux_rig(job, rig)
            env["TMUX_TMPDIR"] = tmux["tmpdir"]
            env["PATH"] = "%s:%s:%s" % (tmux["binDir"], EXTRA_PATH, STD_PATH)
    else:
        raise CaptureError("unknown way to start the shell: %r" % via)
    for key, value in (job.get("env") or {}).items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = str(value)

    size = int(job["cols"]), int(job["rows"])

    def start():
        pid, master = pty.fork()
        if pid == 0:
            try:
                set_size(0, size)
                os.chdir(home)
                os.execve(argv[0], argv, env)
            finally:
                os._exit(127)
        os.set_blocking(master, False)
        return pid, master

    pid, master = start()

    outs = []
    kept = {}
    problems = []
    try:
        try:
            outs.append(exchange(master, b"", job["startup"]))
            # Step 0 is the start of the shell, as in the stored scenario.
            for index, step in enumerate(job["steps"], 1):
                data = base64.b64decode(step.get("sent") or "")
                wait = step.get("wait") or {}
                if step.get("resize"):
                    size = tuple(step["resize"])
                    set_size(master, size)
                elif step.get("reattach"):
                    # tmux keeps the session; the tab is a new client of it.
                    stop_child(pid, master)
                    pid, master = start()
                elif step.get("asked"):
                    # What the app does, see blockAsk.ts. The shell draws its
                    # prompt for each size, with the mark at its end.
                    cols, rows = size
                    set_size(master, (cols, rows - 1))
                    outs.append(exchange(master, data, wait))
                    set_size(master, size)
                    outs[-1] += exchange(master, data, wait)
                    continue
                elif not data and not wait.get("until") and "pause" not in wait:
                    # Nothing was sent and nothing is awaited: the step is a
                    # check point of the replay, the shell is not involved.
                    outs.append(b"")
                    continue
                try:
                    outs.append(exchange(master, data, wait))
                    if step.get("kept"):
                        kept[index] = kept_rows(tmux)
                except CaptureError as error:
                    raise CaptureError("step %d (%s): %s" % (index, step.get("label"), error))
        finally:
            stop_child(pid, master)
    except CaptureError as error:
        problems.append(str(error))
    finally:
        if tmux is not None:
            problems.extend(stop_tmux(tmux))
    if problems:
        raise CaptureError("; ".join(problems))

    versions = {
        "zsh": tool_version(["/bin/zsh", "--version"], r"zsh ([0-9.]+)") if shell == "zsh" else None,
        "bash": tool_version(["/bin/bash", "--version"], r"version ([0-9.]+)") if shell == "bash" else None,
        "tmux": tool_version([tmux["real"], "-V"], r"tmux ([0-9a-z.]+)") if tmux else None,
        "os": os_name(),
    }
    return {
        "name": job["name"],
        "outs": [base64.b64encode(out).decode("ascii") for out in outs],
        "kept": [kept.get(index) for index in range(len(outs))],
        "versions": versions,
        "private": this_machine(rig),
    }


def main(argv):
    if len(argv) != 3:
        sys.stderr.write("usage: capture.py <job.json> <raw-out.json>\n")
        return 2
    with open(argv[1], encoding="utf-8") as handle:
        job = json.load(handle)
    # Ended from outside, the recording still stops its shell and its tmux.
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda number, _frame: sys.exit(128 + number))
    try:
        raw = record(job)
    except CaptureError as error:
        sys.stderr.write("capture: %s: %s\n" % (job.get("name"), error))
        return 1
    os.makedirs(os.path.dirname(os.path.abspath(argv[2])), exist_ok=True)
    with open(argv[2], "w", encoding="utf-8") as handle:
        json.dump(raw, handle)
    total = sum(len(base64.b64decode(out)) for out in raw["outs"])
    sys.stdout.write("recorded %s: %d steps, %d bytes\n" % (raw["name"], len(raw["outs"]) - 1, total))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
