"""Shared runtime inventory for native Ubuntu installs and paired developer bundles."""
import base64
import hashlib
import json
import os
from pathlib import Path

APP = "/usr/lib/chatgpt/ChatGPT"
ADAPTERS = ("src/adapters", "src/backend", "src/bootstrap", "src/contracts", "src/frontend")
RUNTIME = (
    "package.json", "scripts/installer/ubuntu-runtime.py", "scripts/desktop-pipe.ts", "scripts/worker-supervisor.ts",
    "scripts/installer/linux-desktop.py", "scripts/launchers/linux-daily.py",
    "scripts/launchers/linux-session.ts", "scripts/launchers/linux-session-pages.ts",
    "scripts/launchers/linux-private-pipe.ts", "scripts/cli/linux-paths.ts",
    "scripts/launchers/linux-updates.ts", "scripts/launchers/linux-inbox.ts",
    "scripts/launchers/linux-diagnostics.ts", "scripts/launchers/linux-maintenance.ts",
)


def files(root):
    paths = [root / key for key in RUNTIME]
    for base in ADAPTERS:
        paths.extend((root / base).rglob("*.ts"))
    for suffix in ("*.css", "*.html"):
        paths.extend((root / "src/frontend").rglob(suffix))
    for p in sorted(paths):
        if p.is_symlink() or not p.is_file() or p.resolve() != p or p.stat().st_nlink != 1:
            raise ValueError("Untrusted runtime member")
        yield p.relative_to(root).as_posix(), p.read_bytes()


def package(original, key=None):
    members = original.copy()
    meta = json.loads(members["package.json"])
    if "powertoolsUbuntu" in meta:
        raise ValueError("Unexpected pairing")
    if key:
        public = base64.b64decode(key, validate=True)
        if len(public) != 44 or not public.startswith(bytes.fromhex("302a300506032b6570032100")):
            raise ValueError("Expected an Ed25519 public key")
        h = hashlib.sha256()
        for name, raw in sorted(members.items()):
            if name.startswith("src/"):
                h.update((name[4:] + "\0" + str(len(raw)) + "\0").encode())
                h.update(raw)
        meta["powertoolsUbuntu"] = dict(schema=1, source=h.hexdigest(), publicKey=key)
        members["package.json"] = json.dumps(meta, ensure_ascii=False).encode()
    return members


def runtime(lib, release):
    if not release:
        return {"phase":"not-installed"}
    home = Path.home()
    state = Path(os.environ.get("XDG_STATE_HOME") or home / ".local/state") / lib["PRIVATE"]
    row = {"phase":"next-start"}
    try:
        lib["user_directory"](state, private=True)
        data = json.loads(lib["read_owned"](state / "desktop.json", 1024))
        if data["release"] != release:
            return row
        pid = data["pid"]
        if type(pid) is not int or pid < 2:
            return row
        proc = Path("/proc") / str(pid)
        if proc.stat().st_uid != os.getuid() or os.readlink(proc/"exe") != APP:
            return row
        phase, windows, mounted = data["phase"], data["windows"], data["mounted"]
        if (phase not in {"starting","unverified","connecting","waiting","mounted","partial",
                          "reconnecting","disconnected","failed"} or type(windows) is not int or
                type(mounted) is not int or not 0 <= mounted <= windows <= 1024):
            return row
        config = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config")
        locks = (config / name / "SingletonLock" for name in ("Codex", "ChatGPT"))
        claimed = any(lock.is_symlink() and os.readlink(lock) == os.uname().nodename+"-"+str(pid) for lock in locks)
        if phase == "mounted" and not (claimed and mounted == windows > 0):
            return row
        return dict(phase=phase, windows=windows, mounted=mounted, standard_lock=claimed)
    except (OSError, ValueError, TypeError, KeyError, lib["Blocked"]):
        return row
