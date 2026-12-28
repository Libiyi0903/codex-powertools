"""Launch the installed ChatGPT once, with its own profile and a private worker.

No login files, socket servers, desktop restarts or test profiles. The host owns
the two anonymous pipes for the lifetime of the original desktop process.
"""
from collections import deque
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import runpy
import select
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
BIN = Path("/usr/bin/chatgpt")
APP = Path("/usr/lib/chatgpt/ChatGPT")
CLI = APP.parent / "resources/codex"
PROC = Path("/proc")
PIPE = "--remote-debugging-pipe"
PHASES = {"connecting", "waiting", "mounted", "partial", "reconnecting", "disconnected", "failed"}
STAGES = {"launcher", "pipe", "protocol", "identity", "updates", "worker", "prepare", "tick", "session", "shutdown", "maintenance"}
CODES = PHASES | {
    "start", "ok", "starting", "unverified", "timeout", "request-error", "unsupported",
    "closed", "missing", "ambiguous", "mismatch", "invalid", "spawn-error", "exit",
    "worker-error", "worker-exit", "worker-timeout", "worker-disconnected", "worker-protocol",
    "worker-refused", "worker-unavailable", "retry", "exhausted", "aborted",
    "ready", "check", "checked", "check-failed", "no-release", "channel-dev", "channel-main",
    "updated", "rolled-back", "cancelled",
}


def require(condition):
    if not condition:
        raise ValueError("unverified")


def arguments(args):
    # %U is data, never Electron options. Do not record URI values.
    require(len(args) >= 3 and args[0] == "--node" and args[2] == "--")
    links = args[3:]
    require(all(re.fullmatch(r"(?:(?:https?|codex|chatgpt):|file://(?:localhost)?/|/)[^\x00-\x1f\x7f]+",
                             item, re.I) for item in links))
    return Path(args[1]), links


def stamp(p):
    info = p.stat()
    return ":".join(map(str, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)))


def private_state(home):
    base = Path(os.environ.get("XDG_STATE_HOME") or home / ".local/state")
    require(base.is_absolute() and base.is_relative_to(home) and ".." not in base.parts)
    state = base / "codex-powertools-desktop"
    for p in reversed([state, *state.parents]):
        if not p.is_relative_to(home):
            continue
        p.mkdir(mode=0o700, exist_ok=True)
        info = p.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and
                not info.st_mode & (0o077 if p == state else 0o002))
    return state


def daily_home():
    import pwd
    home = Path.home()
    require(home == Path(pwd.getpwuid(os.getuid()).pw_dir) and home.resolve(strict=True) == home)
    config = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config")
    codex = Path(os.environ.get("CODEX_HOME") or home / ".codex")
    for p in (config, codex):
        require(p.is_relative_to(home) and p.resolve() == p and p != home)
        if p.exists():
            require(p.is_dir() and p.stat().st_uid == os.getuid())
    require(not any(os.environ.get(k) for k in ("CODEX_ELECTRON_USER_DATA_PATH", "ELECTRON_RUN_AS_NODE",
                                               "ELECTRON_OVERRIDE_DIST_PATH", "NODE_OPTIONS", "LD_PRELOAD")))
    return home, config


def running():
    """An existing application always receives its normal activation unchanged."""
    for p in PROC.iterdir():
        if not p.name.isdecimal():
            continue
        try:
            if p.stat().st_uid != os.getuid():
                continue
            if (p / "stat").read_bytes().rpartition(b") ")[2].startswith(b"Z "):
                continue
            if (p / "comm").read_text(errors="ignore").strip().lower() in ("chatgpt", "codex-launcher"):
                return True
            try:
                if os.readlink(p / "exe").removesuffix(" (deleted)") == str(APP):
                    return True
            except PermissionError:
                continue
        except (FileNotFoundError, ProcessLookupError):
            continue
    return False


def node_env(state, identity):
    # Preserve the desktop user's paths and locale. Never inherit flags that
    # could replace the worker or redirect the bundled CLI to another service.
    keep = {"HOME", "CODEX_HOME", "PATH", "LANG", "LANGUAGE", "TZ", "XDG_CONFIG_HOME",
            "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME",
            "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
            "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"}
    env = {k: v for k, v in os.environ.items() if k in keep or k.startswith("LC_")}
    env.update(POWERTOOLS_LINUX_STATE=str(state), POWERTOOLS_CODEX_CLI=str(CLI),
               POWERTOOLS_LINUX_CLI_STAMP=identity)
    return env


def report(state, pid, phase, windows=0, mounted=0):
    # Local PID is for stale-state rejection only. No args, errors or page data.
    row = dict(phase=phase, pid=pid, release=ROOT.name, windows=windows, mounted=mounted)
    with tempfile.NamedTemporaryFile(dir=state, mode="w", delete=False) as tmp:
        json.dump(row, tmp)
    os.replace(tmp.name, state / "desktop.json")


def receiver_log(state):
    """Private, bounded, current-launch history. Never read or append to an old file."""
    started = time.monotonic_ns()
    rows = deque(maxlen=128)

    def note(stage, code, attempt=0):
        # Use one clock for launcher events and received Node events. Persist
        # only reconstructed records, never child output or exception text.
        if not (isinstance(stage, str) and stage in STAGES and isinstance(code, str) and code in CODES
                and type(attempt) is int and 0 <= attempt <= 999):
            return
        ms = min(86400000, (time.monotonic_ns() - started) // 1000000)
        rows.append(json.dumps(dict(stage=stage, code=code, ms=ms, attempt=attempt),
                               separators=(",", ":")) + "\n")
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=state, mode="w", encoding="ascii", delete=False) as tmp:
                tmp.writelines(rows)
            os.replace(tmp.name, state / "receiver.jsonl")
        except OSError:
            # No diagnostic failure may affect the browser or worker.
            if tmp is not None:
                try:
                    Path(tmp.name).unlink(missing_ok=True)
                except OSError:
                    pass
    return note


def diagnostic(line, note):
    if not line or len(line) > 512:
        return
    try:
        row = json.loads(line)
        if (isinstance(row, dict) and row.keys() == {"stage", "code", "ms", "attempt"} and
                type(row["ms"]) is int and 0 <= row["ms"] <= 86400000):
            note(row["stage"], row["code"], row["attempt"])
    except ValueError:
        pass


def receipt(line):
    if not line or len(line) > 512:
        return None
    try:
        data = json.loads(line)
        phase, windows, mounted = (data[k] for k in ("phase", "windows", "mounted"))
        if (len(data) == 3 and isinstance(phase, str) and phase in PHASES and type(windows) is int
                and type(mounted) is int and 0 <= mounted <= windows <= 1024 and
                (mounted == windows > 0 if phase == "mounted" else
                 mounted < windows if phase == "partial" else
                 mounted == 0 if phase == "reconnecting" else windows == 0)):
            return phase, windows, mounted
    except (ValueError, TypeError, KeyError):
        pass
    return None


def spawn(pipes, links):
    with ExitStack() as close:
        def fd(number, stack=close):
            stack.callback(os.close, number)
            return number
        null = fd(os.open("/dev/null", os.O_RDWR))
        browser_read, tx = os.pipe()
        fd(browser_read)
        fd(tx, pipes)
        rx, browser_write = os.pipe()
        fd(rx, pipes)
        fd(browser_write)
        require(null >= 3 and browser_read >= 4 and browser_write > 4)
        actions = [(os.POSIX_SPAWN_DUP2, src, dest) for dest, src in
                   enumerate((null, null, null, browser_read, browser_write))]
        pid = os.posix_spawn(str(BIN), [str(BIN), PIPE, *links], dict(os.environ),
                             file_actions=actions, setsid=True)
        return pid, rx, tx


def owned(pid, rx, tx, config, app):
    """Check the exact child and its default Chromium profile before any RPC."""
    directory = PROC / str(pid)
    endpoints = {os.readlink(PROC / "self/fd" / str(fd)) for fd in (rx, tx)}
    if not (len(endpoints) == 2 and all(re.fullmatch(r"pipe:\[\d+\]", e) for e in endpoints)):
        return False
    if (directory.stat().st_uid != os.getuid() or os.getsid(pid) != pid or
            not os.path.samestat((directory / "exe").stat(), app)):
        return False
    for name in ("Codex", "ChatGPT"):
        profile = config / name
        lock = profile / "SingletonLock"
        if not lock.is_symlink() or profile.is_symlink():
            continue
        if (profile.stat().st_uid == os.getuid() and lock.lstat().st_uid == os.getuid() and
                os.readlink(lock) == os.uname().nodename + "-" + str(pid)):
            break
    else:
        return False
    for f in (directory / "fd").iterdir():
        try:
            endpoints.discard(os.readlink(f))
        except FileNotFoundError:
            continue
        if not endpoints:
            return True
    return False


def supervise(worker, pidfd, update, note=lambda *_: None):
    # stdout contains only fixed counters. Diagnostics never include raw messages.
    stream = worker.stdout
    assert stream is not None
    pending = b""
    discarding = False
    last = None
    while True:
        ready, _, _ = select.select([pidfd, stream], [], [])
        if pidfd in ready:
            return
        chunk = os.read(stream.fileno(), 2048)
        if not chunk:
            note("worker", "exit")
            break
        if discarding:
            _, separator, chunk = chunk.partition(b"\n")
            if not separator:
                continue
            discarding = False
        rows = (pending + chunk).split(b"\n")
        pending = rows.pop()
        if len(pending) > 512:
            note("worker", "worker-protocol")
            pending = b""
            discarding = True
        for row in rows:
            result = receipt(row)
            if result:
                last = result[0]
                update(*result)
            else:
                diagnostic(row, note)
    if last not in ("failed", "disconnected"):
        update("disconnected")


def follow(pid, rx, tx, config, app, node, env, update, note=lambda *_: None):
    pidfd = os.pidfd_open(pid)
    try:
        end = time.monotonic() + 20
        while not select.select([pidfd], [], [], 0)[0]:
            try:
                if owned(pid, rx, tx, config, app):
                    break
            except (FileNotFoundError, ProcessLookupError):
                pass
            if time.monotonic() >= end:
                note("identity", "timeout")
                update("unverified")
                return
            time.sleep(.1)
        else:
            note("launcher", "exit")
            return
        if select.select([pidfd], [], [], 0)[0]:
            note("launcher", "exit")
            return
        note("identity", "ok")
        update("connecting")
        try:
            worker = subprocess.Popen([str(node), str(ROOT / "scripts/launchers/linux-session.ts"),
                                       str(rx), str(tx), str(pid)], cwd=ROOT, env=env, pass_fds=(rx, tx),
                                      stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except Exception:
            note("worker", "spawn-error")
            raise
        note("worker", "start")
        supervise(worker, pidfd, update, note)
    finally:
        os.close(pidfd)


def prepare(node):
    home, config = daily_home()
    state = private_state(home)
    installer = runpy.run_path(str(ROOT / "scripts/installer/linux-desktop.py"))
    menu, releases = installer["locations"]()
    require(ROOT.parent == releases and installer["current"](menu, releases) == ROOT.name)
    require(installer["verify_node"](node) == node)
    files = installer["snapshot"](ROOT, True)
    require(installer["release_id"](files, node) == ROOT.name)
    app, identity = APP.stat(), stamp(CLI)
    _, version = installer["verify_package"](with_version=True)
    require(os.path.samestat(APP.stat(), app) and stamp(CLI) == identity)
    env = node_env(state, identity)
    env["POWERTOOLS_LINUX_CLIENT_VERSION"] = version
    return state, config, app, env


def ordinary(links):
    os.execv(str(BIN), [str(BIN), *links])


def launch(node, links):
    # A warm activation may carry a deep link. Never attach to or replace the
    # running client. Any preflight failure also falls back to the system app.
    try:
        if running():
            return ordinary(links)
        state, config, app, env = prepare(node)
    except Exception:
        return ordinary(links)

    with ExitStack() as pipes:
        try:
            if running():
                return ordinary(links)
        except Exception:
            return ordinary(links)
        note = receiver_log(state)
        try:
            pid, rx, tx = spawn(pipes, links)
        except Exception:
            note("launcher", "spawn-error")
            return ordinary(links)

        # After the one successful spawn there is deliberately no retry, kill,
        # forced sign-out or relaunch, even if the plugin worker cannot start.
        def update(phase, windows=0, mounted=0):
            note("launcher", phase)
            try:
                report(state, pid, phase, windows, mounted)
            except OSError:
                pass
        update("starting")
        try:
            follow(pid, rx, tx, config, app, node, env, update, note)
        except Exception:
            update("failed")
        # Keep both host handles alive even when a failed worker exits early.
        _, result = os.waitpid(pid, 0)
        # A new instance may already own the state file. Its liveness is
        # independently verified by the status reader, never overwrite it here.
        return os.waitstatus_to_exitcode(result)


if __name__ == "__main__":
    try:
        require(sys.platform == "linux" and os.getuid() != 0 and sys.flags.isolated and sys.dont_write_bytecode)
        sys.exit(launch(*arguments(sys.argv[1:])))
    except Exception:
        sys.exit(1)
