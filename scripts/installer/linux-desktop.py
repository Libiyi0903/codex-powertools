"""Install a per-user Ubuntu desktop snapshot without touching the system package.

Each release contains a receipt for the exact menu entry. The only activation
step is publishing that entry. Removing it restores system lookup immediately
and leaves running instances, including lazily loaded modules, intact.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from functools import lru_cache


VERSION = "26.1218.51550"
ENTRY = Path("/usr/share/applications/chatgpt.desktop")
COMMAND = Path("/usr/bin/chatgpt")
LAUNCHER = Path("/usr/lib/chatgpt/codex-launcher")
FILES = {
    ENTRY: (None, "d65745ebbccb71dcdca03b15c7642d0ca1a07eb75f0b049271cd6dda8272cbc2"),
    LAUNCHER: (None, "8f983245c6c07070e2cdc480be50ec239e0f18ee36069126649d0692595c86ad"),
    Path("/usr/lib/chatgpt/ChatGPT"): (335781088, "899d6d4dcb46ba114b2f11c0ad6706ed1ea5104c9ce7e238f0e99c14df69a9a4"),
    Path("/usr/lib/chatgpt/resources/codex"): (317501496, "80b151d2cfd5870be61ffc168c2b001fa34cd10ed6421e3416f9bb70e82e2ceb"),
}
DAILY = "scripts/launchers/linux-daily.py"
SESSION = "scripts/launchers/linux-session.ts"
RECEIPT = ".chatgpt.desktop"
PRIVATE = "codex-powertools-desktop"
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


class Blocked(Exception):
    """Fixed reason codes only. Never print subprocess output or local paths."""


def require(value, code):
    if not value:
        raise Blocked(code)


def local(path):
    require(path.is_absolute() and ".." not in path.parts and
            not path.is_relative_to("/mnt/hgfs"), "path")
    for line in Path("/proc/self/mountinfo").read_text(errors="surrogateescape").splitlines():
        meta, fs = line.split(" - ", 1)
        base = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), meta.split()[4])
        if path.is_relative_to(base):
            require(fs.split()[0] in {"ext2", "ext3", "ext4", "btrfs", "xfs", "f2fs", "overlay", "tmpfs"}, "mount")


@lru_cache(maxsize=1)
def private_group(uid, gid):
    # Ubuntu may create 0775 NVM directories under a user's private primary group.
    import grp
    import pwd
    try:
        owner = pwd.getpwuid(uid)
        group = grp.getgrgid(gid)
        return (owner.pw_gid == gid and group.gr_name == owner.pw_name
                and not set(group.gr_mem).difference([owner.pw_name])
                and all(other.pw_gid != gid or other.pw_uid == uid for other in pwd.getpwall()))
    except (KeyError, OSError):
        return False


def unshared(info):
    return not info.st_mode & 0o002 and (not info.st_mode & 0o020 or
            (info.st_uid == os.getuid() and private_group(info.st_uid, info.st_gid)))


def binary(path, system=True):
    local(path)
    owners = {0} if system else {0, os.getuid()}
    for item in reversed(path.parents):
        info = item.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in owners and unshared(info), "binary-parent")
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid in owners and not info.st_mode & 0o6000 and unshared(info) and
            (path == ENTRY or os.access(path, os.X_OK)), "binary")
    return info


def query(args, limit=16384):
    result = subprocess.run(args, cwd="/", env=ENV, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
    require(result.returncode == 0 and len(result.stdout) < limit, "query")
    return result.stdout.decode("utf-8", errors="surrogateescape").strip()


def package_checksums(dpkg):
    # dpkg's local checksums detect files changed since installation. They are
    # not proof of a package's origin. Keep the launcher's exact SHA-256 pin.
    rows = query([dpkg, "--control-show", "chatgpt", "md5sums"], 8 * 1024 * 1024)
    names = {str(path).lstrip("/"): path for path in FILES}
    result = {}
    for row in rows.splitlines():
        checksum, _, name = row.partition("  ")
        if name in names:
            path = names[name]
            require(path not in result and re.fullmatch(r"[a-f0-9]{32}", checksum), "package-manifest")
            result[path] = checksum
    require(result.keys() == FILES.keys(), "package-manifest")
    return result


def verify_template(data):
    # desktop_entry replaces one unambiguous command. A second group, a
    # desktop action, or D-Bus activation could silently bypass it.
    require(b"\0" not in data and b"\r" not in data, "desktop")
    rows = [row for row in data.decode("utf-8").splitlines() if row and not row.startswith("#")]
    require(rows and rows[0] == "[Desktop Entry]", "desktop")
    values = {}
    for row in rows[1:]:
        key, sep, value = row.partition("=")
        require(sep and re.fullmatch(r"[\w-]+(?:\[[\w.@-]+\])?", key) and key not in values, "desktop")
        values[key] = value
    require(values.get("Type") == "Application" and values.get("Exec") == "chatgpt %U" and
            values.get("Icon") == "chatgpt" and values.get("Name") and
            all(values.get(key, "false") == "false" for key in ("DBusActivatable", "Hidden", "NoDisplay", "Terminal")) and
            "Actions" not in values and "X-Codex-Powertools-Release" not in values and
            data.count(b"Exec=chatgpt %U") == 1, "desktop")


def verify_package(full=True, *, with_version=False):
    dpkg = Path("/usr/bin/dpkg-query")
    binary(dpkg)
    status = query([dpkg, "-W", "-f=${Status} ${Architecture} ${Version}", "chatgpt"])
    match = re.fullmatch(r"install ok installed amd64 (\d{1,8}(?:\.\d{1,8}){2,4}(?:-\d{1,6})?)", status)
    require(match, "version")
    pinned = match[1] == VERSION
    names = [str(p) for p in (COMMAND, *FILES)]
    rows = query([dpkg, "-S", *names]).splitlines()
    require(len(rows) == len(names) and all("chatgpt: " + name in rows or
            "chatgpt:amd64: " + name in rows for name in names), "package-owner")
    require(COMMAND.is_symlink() and COMMAND.lstat().st_uid == 0 and
            os.readlink(COMMAND) == "../lib/chatgpt/codex-launcher", "command")
    checksums = {} if pinned else package_checksums(dpkg)
    template = b""
    for path, (size, expected) in FILES.items():
        info = binary(path)
        if size:
            require(info.st_size == size if pinned else info.st_size >= 20, "package-size")
        else:
            require(0 < info.st_size < 16384, "package-size")
        if pinned and not full and size:
            continue
        digest = hashlib.sha256() if pinned else hashlib.md5(usedforsecurity=False)
        with path.open("rb") as stream:
            first = stream.read(1024 * 1024)
            if not pinned and size:
                require(first[:6] == b"\x7fELF\x02\x01" and first[18:20] == b">\0", "package-arch")
            if path == ENTRY:
                template = first
            if not pinned and path == LAUNCHER:
                require(hashlib.sha256(first).hexdigest() == expected, "launcher")
            digest.update(first)
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        require(digest.hexdigest() == (expected if pinned else checksums[path]), "package-digest")
    if not pinned:
        verify_template(template)
    return (template, match[1]) if with_version else template


def verify_node(path):
    require(path.is_absolute(), "node-path")
    node = path.resolve(strict=True)
    allowed = any(node.is_relative_to(base) for base in (Path.home(), Path("/usr"), Path("/opt")))
    if not allowed and sys.platform == "linux" and os.getuid() != 0:
        # A temporary HOME used for an installation check should still be
        # able to use the user's normal, privately owned Node installation.
        import pwd
        try:
            allowed = node.is_relative_to(pwd.getpwuid(os.getuid()).pw_dir)
        except KeyError:
            pass
    require(allowed, "node-path")
    binary(node, system=False)
    with node.open("rb") as stream:
        elf = stream.read(20)
    require(elf[:6] == b"\x7fELF\x02\x01" and elf[18:20] == b">\0", "node-arch")
    # The receiver is a native TypeScript entry point gated by import.meta.main.
    # Importing it as a module can still succeed when the entry point would never run.
    probe = ("if (typeof import.meta.main === 'boolean' && process.features.typescript) "
             "console.log(process.version)")
    require(re.fullmatch(r"v24\.\d+\.\d+", query([node, "--input-type=module", "-e", probe])), "node-version")
    return node


def select_node():
    found = shutil.which("node")
    if found:
        return verify_node(Path(found))
    # A locally extracted Node archive may not be on the GUI's PATH.
    # Never source shell startup files or change PATH.
    opt = Path.home() / ".local/opt"
    candidates = [p / "bin/node" for p in opt.glob("node-v24.*-linux-x64")
                  if re.fullmatch(r"node-v24\.\d+\.\d+-linux-x64", p.name)
                  and not p.is_symlink() and (p / "bin/node").is_file()]
    require(candidates, "missing-node")
    require(len(candidates) == 1, "ambiguous-node")
    return verify_node(candidates[0])


def user_directory(path, private=False):
    local(path)
    for parent in (*reversed(path.parents), path):
        if not os.path.lexists(parent):
            return
        s = parent.lstat()
        require(stat.S_ISDIR(s.st_mode) and s.st_uid in {0, os.getuid()} and
                (unshared(s) or (s.st_uid == 0 and s.st_mode & stat.S_ISVTX)), "directory")
    require(s.st_uid == os.getuid() and (not private or not s.st_mode & 0o077), "ownership")


def read_owned(path, limit=16384):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
            and not st.st_mode & 0o022 and st.st_size <= limit, "file")
    return path.read_bytes()


def snapshot(source, installed=False):
    user_directory(source, private=True)
    files = {}
    for item in source.rglob("*"):
        name = item.relative_to(source).as_posix()
        if installed and name == RECEIPT:
            continue
        require(not item.is_symlink() and (name in {"scripts", "src", "package.json"} or
                re.fullmatch(r"(?:src|scripts)/(?!\.)(?!.*\/\.)[\w ./+-]+", name)), "snapshot-path")
        if item.is_dir():
            require(item.lstat().st_uid == os.getuid(), "snapshot-directory")
            continue
        files[name] = read_owned(item, 8 * 1024 * 1024)
    require({DAILY, SESSION, "package.json", "scripts/installer/linux-desktop.py"} <= files.keys()
            and any(k.startswith("src/") for k in files), "snapshot")
    return files


def release_id(files, node):
    manifest = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
    return hashlib.sha256(json.dumps([str(node), manifest], sort_keys=True).encode()).hexdigest()


def desktop_entry(template, root, node, release):
    # Quoting is for the freedesktop Exec grammar. Do not run a shell.
    def arg(path):
        require(path.is_absolute() and not re.search(r'[\x00-\x1f\x7f%"\\$`]', path.as_posix()), "exec-path")
        return b'"' + path.as_posix().encode("utf-8") + b'"'
    require(template.splitlines().count(b"Exec=chatgpt %U") == 1, "desktop")
    command = b"Exec=/usr/bin/python3 -I -B " + arg(root / DAILY) + b" --node " + arg(node) + b" -- %U"
    prefix = template.replace(b"Exec=chatgpt %U", command)
    if not prefix.endswith(b"\n"):
        prefix += b"\n"
    return prefix + b"X-Codex-Powertools-Release=" + release.encode() + b"\n"


def locations():
    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    require(data.is_relative_to(Path.home()) and data != Path.home(), "data-home")
    user_directory(data)
    user_directory(data / "applications")
    base = data / PRIVATE
    user_directory(base, private=True)
    user_directory(base / "releases", private=True)
    return data / "applications" / ENTRY.name, base / "releases"


def verify_search_order():
    for folder in (os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":"):
        directory = Path(folder)
        require(directory.is_absolute(), "search-path")
        other = directory / "applications" / ENTRY.name
        if other == ENTRY:
            return
        require(not os.path.lexists(other), "shadow")
    raise Blocked("search-path")


def current(menu, releases):
    if not os.path.lexists(menu):
        return None
    content = read_owned(menu)
    marker = re.search(rb"\nX-Codex-Powertools-Release=([a-f0-9]{64})\n\Z", content)
    require(marker, "custom-entry")
    release = marker[1].decode()
    root = releases / release
    user_directory(root, private=True)
    require(os.path.lexists(root / RECEIPT) and read_owned(root / RECEIPT) == content, "modified-entry")
    return release


@contextmanager
def exclusive(releases):
    # Advisory lock lifetime is bounded by the open descriptor, even on interruption.
    import fcntl
    fd = os.open(releases, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def stage(root, files, entry):
    if not os.path.lexists(root):
        tmp = Path(tempfile.mkdtemp(prefix=".staging-", dir=root.parent))
        try:
            for name, data in {**files, RECEIPT: entry}.items():
                dest = tmp / name
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with dest.open("xb") as stream:
                    stream.write(data)
            require(snapshot(tmp, True) == files and read_owned(tmp / RECEIPT) == entry, "staging")
            tmp.rename(root)
        finally:
            if tmp.exists():
                shutil.rmtree(tmp)
    require(snapshot(root, True) == files and read_owned(root / RECEIPT) == entry, "release-conflict")


def publish(menu, releases, old, entry):
    fd, name = tempfile.mkstemp(prefix=".powertools-", dir=menu.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(entry)
            handle.flush()
            os.fsync(handle.fileno())
        require(current(menu, releases) == old, "changed")
        if old:
            os.replace(name, menu)
        else:
            os.link(name, menu)  # Initial installation must not overwrite a concurrent entry.
    finally:
        Path(name).unlink(missing_ok=True)


def install(action, source, *, expected_old=...):
    menu, releases = locations()
    old = current(menu, releases)
    if expected_old is not ...:
        require(old == expected_old, "changed")

    def result(stage, active, release):
        return dict(status="ok", stage=stage, installed=bool(active), release=release)

    if action == "--status" or (action == "--uninstall" and not old):
        return result("installed" if old else "absent", old, old)
    if action == "--uninstall":
        with exclusive(releases):
            require(current(menu, releases) == old, "changed")
            menu.unlink()
        return result("removed", False, old)

    require(action in ("--plan", "--apply"), "action")
    verify_search_order()
    template = verify_package()
    node = select_node()
    files = snapshot(source, source.parent == releases)
    # Changes to the system menu (e.g. translated names) need a fresh receipt
    # even with the same plugin and Node. Older snapshots still hash as before.
    files["scripts/installer/system-entry.sha256"] = hashlib.sha256(template).hexdigest().encode("ascii")
    release = release_id(files, node)
    root = releases / release
    entry = desktop_entry(template, root, node, release)
    if os.path.lexists(root):
        require(snapshot(root, True) == files and read_owned(root / RECEIPT) == entry, "release-conflict")
    if action == "--plan":
        return result("planned", old, release)
    if old == release:
        return result("unchanged", old, release)
    for directory in (releases.parent, releases, menu.parent):
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(locations() == (menu, releases), "changed")
    with exclusive(releases):
        stage(root, files, entry)
        publish(menu, releases, old, entry)
        require(current(menu, releases) == release, "activation")
    return result("installed", True, release)


if __name__ == "__main__":
    try:
        require(sys.platform == "linux" and os.uname().machine == "x86_64" and os.getuid() != 0, "platform")
        require(sys.flags.isolated and sys.dont_write_bytecode and len(sys.argv) == 2, "invocation")
        os.umask(0o077)
        reply = install(sys.argv[1], Path(__file__).absolute().parents[2])
    except Blocked as error:
        reply = dict(status="blocked", stage=str(error))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        reply = dict(status="blocked", stage="io")
    print(json.dumps(reply))
    sys.exit(0 if reply["status"] == "ok" else 1)
