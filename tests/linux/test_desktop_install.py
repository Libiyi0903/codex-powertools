"""Offline user-menu lifecycle tests. No desktop, account, or installed package access."""
import importlib.util
import os
from pathlib import Path
import stat
import sys
import tempfile
import types
import unittest
from contextlib import nullcontext
from unittest.mock import patch


def load():
    script = Path(__file__).resolve().parents[2] / "scripts/installer/linux-desktop.py"
    spec = importlib.util.spec_from_file_location("linux_desktop_installer", script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


TEMPLATE = (b"[Desktop Entry]\nName=ChatGPT\nExec=chatgpt %U\nIcon=chatgpt\n"
            b"Type=Application\nStartupNotify=true\nMimeType=x-scheme-handler/codex;text/csv;\n")


class DesktopInstall(unittest.TestCase):
    def swap(self, hook):
        self.addCleanup(hook.stop)
        return hook.start()

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.lib = load()
        self.home = Path(temp.name).resolve() / "home 目录"
        self.src = self.home / "snapshot"
        self.data = self.home / "local apps"
        self.menu = self.data / "applications/chatgpt.desktop"
        self.releases = self.data / self.lib.PRIVATE / "releases"
        self.node = self.home / ".nvm/versions/node/bin/node"
        self.node.parent.mkdir(parents=True)
        self.node.write_bytes(b"\x7fELF\x02\x01" + bytes(12) + b">\0")
        for name in (self.lib.DAILY, self.lib.SESSION, "scripts/installer/linux-desktop.py",
                     "package.json", "src/runtime/first.ts"):
            path = self.src / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode())
        self.swap(patch.dict(os.environ, {"XDG_DATA_HOME": str(self.data)}))
        self.swap(patch.object(Path, "home", return_value=self.home))
        self.swap(patch.object(self.lib, "verify_search_order"))
        self.swap(patch.object(self.lib, "verify_package", return_value=TEMPLATE))
        self.swap(patch.object(self.lib.shutil, "which", return_value=str(self.node)))
        self.binary = self.swap(patch.object(self.lib, "binary"))
        self.query = self.swap(patch.object(self.lib, "query", return_value="v24.24.0"))
        # Emulate a private local Linux home on Windows, preserving file types,
        # sizes, link counts, and real filesystem writes/atomic renames.
        self.swap(patch.object(self.lib, "local"))
        self.swap(patch.object(os, "getuid", return_value=1000, create=True))
        self.swap(patch.object(self.lib, "exclusive", side_effect=lambda _: nullcontext()))
        self.unsafe = {}
        original = Path.lstat

        def metadata(path):
            s = original(path)
            mode = stat.S_IFMT(s.st_mode) | (0o700 if stat.S_ISDIR(s.st_mode) else 0o600)
            uid, mode = self.unsafe.get(path, (1000, mode))
            return types.SimpleNamespace(st_mode=mode, st_uid=uid, st_nlink=s.st_nlink, st_size=s.st_size)

        self.swap(patch.object(Path, "lstat", metadata))

    def run_action(self, action="--apply"):
        return self.lib.install(action, self.src)

    def test_manually_installed_node_outside_path_is_verified_and_pinned(self):
        self.lib.shutil.which.return_value = None
        with self.assertRaisesRegex(self.lib.Blocked, "missing-node"):
            self.lib.select_node()
        node = self.home / ".local/opt/node-v24.24.0-linux-x64/bin/node"
        node.parent.mkdir(parents=True)
        node.write_bytes(self.node.read_bytes())
        self.assertEqual(self.lib.select_node(), node)
        self.binary.assert_called_with(node, system=False)
        self.assertEqual(self.run_action()["stage"], "installed")
        self.assertIn(node.as_posix(), self.menu.read_text(encoding="utf8"))
        other = self.home / ".local/opt/node-v24.24.1-linux-x64/bin/node"
        other.parent.mkdir(parents=True)
        other.write_bytes(self.node.read_bytes())
        with self.assertRaisesRegex(self.lib.Blocked, "ambiguous-node"):
            self.lib.select_node()

    def test_plan_install_reinstall_and_restore(self):
        self.assertEqual(self.run_action("--status")["stage"], "absent")
        plan = self.run_action("--plan")
        self.assertEqual(plan["stage"], "planned")
        self.assertFalse(self.data.exists())
        inst = self.run_action()
        self.assertEqual(inst["release"], plan["release"])
        self.assertEqual(inst, self.run_action("--status"))
        root = self.releases / inst["release"]
        launch = f'Exec=/usr/bin/python3 -I -B "{(root / self.lib.DAILY).as_posix()}" --node "{self.node.as_posix()}" -- %U'
        entry = self.menu.read_bytes()
        self.assertEqual(entry.split(b"X-Codex-")[0], TEMPLATE.replace(b"Exec=chatgpt %U", launch.encode()))
        self.assertEqual(list(self.menu.parent.iterdir()), [self.menu])
        self.assertEqual(self.run_action()["stage"], "unchanged")
        self.assertEqual(self.menu.read_bytes(), entry)
        self.lib.verify_package.side_effect = RuntimeError("system changed")
        self.assertEqual(self.run_action("--uninstall")["stage"], "removed")
        self.assertFalse(self.menu.exists())
        self.assertTrue((root / self.lib.SESSION).is_file())
        self.assertEqual(self.run_action("--uninstall")["stage"], "absent")

    def test_isolated_home_may_resolve_the_users_real_node_but_not_a_peer(self):
        passwd = types.SimpleNamespace(getpwuid=lambda uid: types.SimpleNamespace(pw_dir=str(self.home)))
        with patch.object(sys, "platform", "linux"), patch.dict(sys.modules, {"pwd": passwd}):
            self.home = self.home.parent / "temporary"
            self.assertEqual(self.lib.verify_node(self.node), self.node)
            self.binary.assert_called_with(self.node, system=False)
            peer = self.home.parent / "peer" / "node"
            peer.parent.mkdir()
            peer.write_bytes(self.node.read_bytes())
            with self.assertRaisesRegex(self.lib.Blocked, "node-path"):
                self.lib.verify_node(peer)

    def test_previous_release_constraint_guards_apply_and_uninstall(self):
        result = self.lib.install("--apply", self.src, expected_old=None)
        old = self.menu.read_bytes()
        (self.src / self.lib.SESSION).write_bytes(b"new")
        for action in ("--plan", "--apply", "--uninstall"):
            with self.assertRaisesRegex(self.lib.Blocked, "changed"):
                self.lib.install(action, self.src, expected_old=None)
            self.assertEqual(self.menu.read_bytes(), old)
        next_release = self.lib.install("--apply", self.src, expected_old=result["release"])
        with self.assertRaisesRegex(self.lib.Blocked, "changed"):
            self.lib.install("--uninstall", self.src, expected_old=result["release"])
        self.assertEqual(self.run_action("--status")["release"], next_release["release"])

    def test_different_snapshot_switches_only_menu(self):
        old = self.releases / self.run_action()["release"]
        code = self.lib.SESSION
        first = (old / code).read_bytes()
        (self.src / code).write_bytes(b"next")
        new = self.releases / self.run_action()["release"]
        self.assertNotEqual(old, new)
        self.assertIn(new.name.encode(), self.menu.read_bytes())
        self.assertEqual((old / code).read_bytes(), first)
        self.assertEqual((new / code).read_bytes(), b"next")

    def test_modified_entry_never_replaced_or_removed(self):
        self.run_action()
        edited = self.menu.read_bytes().replace(b"Icon=chatgpt", b"Icon=mine")
        self.menu.write_bytes(edited)
        for action in ("--plan", "--apply", "--uninstall", "--status"):
            with self.assertRaisesRegex(self.lib.Blocked, "modified-entry"):
                self.run_action(action)
            self.assertEqual(self.menu.read_bytes(), edited)

    def test_preexisting_unmanaged_entry(self):
        self.menu.parent.mkdir(parents=True)
        self.menu.write_bytes(TEMPLATE)
        with self.assertRaisesRegex(self.lib.Blocked, "custom-entry"):
            self.run_action()
        self.assertFalse(self.releases.exists())

    def test_symlink_foreign_owner_and_public_directory(self):
        self.menu.parent.mkdir(parents=True)
        for directory, fake in ((self.menu.parent, (1000, stat.S_IFLNK | 0o777)),
                                (self.menu.parent, (0, stat.S_IFDIR | 0o755)),
                                (self.data, (1000, stat.S_IFDIR | 0o777))):
            self.unsafe[directory] = fake
            with self.assertRaises(self.lib.Blocked):
                self.run_action()
            self.unsafe.clear()
        self.assertFalse(self.menu.exists())
        self.assertFalse(self.releases.exists())

    def test_link_and_unexpected_snapshot_file(self):
        outsider = self.home / "other"
        outsider.write_bytes(b"keep")
        os.link(outsider, self.src / "src/link.ts")
        with self.assertRaisesRegex(self.lib.Blocked, "file"):
            self.run_action()
        self.assertEqual(outsider.read_bytes(), b"keep")
        (self.src / "src/link.ts").unlink()
        (self.src / ".config").mkdir()
        with self.assertRaisesRegex(self.lib.Blocked, "snapshot-path"):
            self.run_action()
        self.assertFalse(self.data.exists())

    def test_modified_payload_not_overwritten(self):
        root = self.releases / self.run_action()["release"]
        (root / self.lib.DAILY).write_bytes(b"edited")
        with self.assertRaisesRegex(self.lib.Blocked, "release-conflict"):
            self.run_action()
        self.assertEqual((root / self.lib.DAILY).read_bytes(), b"edited")

    def test_concurrent_entry_and_failed_upgrade_preserve_prior_menu(self):
        self.run_action()
        old = self.menu.read_bytes()
        (self.src / self.lib.SESSION).write_bytes(b"new")
        with patch.object(os, "replace", side_effect=OSError):
            with self.assertRaises(OSError):
                self.run_action()
        self.assertEqual(self.menu.read_bytes(), old)
        self.assertEqual(list(self.menu.parent.iterdir()), [self.menu])
        with self.assertRaisesRegex(self.lib.Blocked, "changed"):
            self.lib.publish(self.menu, self.releases, None, b"does not win")
        self.assertEqual(self.menu.read_bytes(), old)

    def test_node_major_and_package_guards(self):
        for result in ("v22.2.0", ""):
            self.query.return_value = result
            with self.assertRaisesRegex(self.lib.Blocked, "node-version"):
                self.run_action()
        self.assertIn("import.meta.main", self.query.call_args.args[0][-1])
        self.lib.verify_package.side_effect = self.lib.Blocked("package-digest")
        with self.assertRaisesRegex(self.lib.Blocked, "package-digest"):
            self.run_action()
        self.assertFalse(self.data.exists())

    def test_exec_field_injection_refused(self):
        for taboo in ('a"b', "a%b", "a\nb", "a$b", "a`b"):
            with self.assertRaisesRegex(self.lib.Blocked, "exec-path"):
                self.lib.desktop_entry(TEMPLATE, self.src, self.home / taboo, "b" * 64)

    def test_ubuntu_personal_group_cannot_have_other_members(self):
        user = types.SimpleNamespace(pw_name="demo", pw_uid=1000, pw_gid=1000)
        group = types.SimpleNamespace(gr_name="demo", gr_mem=[])
        people = [user]
        pwd = types.SimpleNamespace(getpwuid=lambda _: user, getpwall=lambda: people)
        grp = types.SimpleNamespace(getgrgid=lambda _: group)
        mode = types.SimpleNamespace(st_uid=1000, st_gid=1000, st_mode=0o775)
        with patch.dict(sys.modules, {"pwd": pwd, "grp": grp}):
            self.assertTrue(self.lib.unshared(mode))
            self.lib.private_group.cache_clear()
            group.gr_mem.append("other")
            self.assertFalse(self.lib.unshared(mode))
            self.lib.private_group.cache_clear()
            group.gr_mem.clear()
            people.append(types.SimpleNamespace(pw_uid=1001, pw_gid=1000))
            self.assertFalse(self.lib.unshared(mode))
            self.assertFalse(self.lib.unshared(types.SimpleNamespace(st_uid=0, st_gid=0, st_mode=0o775)))

    def test_earlier_xdg_entry_refused_and_missing_default_refused(self):
        actual = load()
        actual.ENTRY = self.home / "system/applications/chatgpt.desktop"
        earlier = self.home / "shadow"
        with patch.dict(os.environ, {"XDG_DATA_DIRS": str(earlier)}):
            # On Windows a drive colon is a path-list separator in the Linux spec.
            with self.assertRaisesRegex(actual.Blocked, "search-path"):
                actual.verify_search_order()
        from pathlib import PurePosixPath
        actual.ENTRY = PurePosixPath("/usr/share/applications/chatgpt.desktop")
        actual.Path = PurePosixPath
        with patch.dict(os.environ, {"XDG_DATA_DIRS": "/usr/local/share:/usr/share:/opt/other"}):
            with patch.object(os.path, "lexists", return_value=False):
                actual.verify_search_order()
            with patch.object(os.path, "lexists", return_value=True):
                with self.assertRaisesRegex(actual.Blocked, "shadow"):
                    actual.verify_search_order()

    def test_full_and_quick_package_validation(self):
        actual = load()
        paths = (self.home / "chatgpt.desktop", self.home / "codex-launcher", self.home / "ChatGPT")
        actual.ENTRY = paths[0]
        actual.FILES = {}
        for path, payload in zip(paths, (TEMPLATE, b"launch", b"official")):
            path.write_bytes(payload)
            size = len(payload) if path == paths[-1] else None
            actual.FILES[path] = (size, actual.hashlib.sha256(payload).hexdigest())
        actual.binary = lambda p: p.stat() if p in paths else None
        actual.query = lambda args: ("install ok installed amd64 " + actual.VERSION if args[1] == "-W" else
                                    "\n".join("chatgpt:amd64: " + p for p in args[2:]))
        actual.COMMAND = types.SimpleNamespace(is_symlink=lambda: True, lstat=lambda: types.SimpleNamespace(st_uid=0))
        with patch.object(os, "readlink", return_value="../lib/chatgpt/codex-launcher"):
            self.assertEqual(actual.verify_package(), TEMPLATE)
            paths[-1].write_bytes(b"mismatch")
            self.assertEqual(actual.verify_package(full=False), TEMPLATE)
            with self.assertRaisesRegex(actual.Blocked, "package-digest"):
                actual.verify_package()
            paths[0].write_bytes(b"changed")
            with self.assertRaisesRegex(actual.Blocked, "package-digest"):
                actual.verify_package(full=False)


class CompatiblePackage(unittest.TestCase):
    """A different deb can update its binaries while retaining a tested launcher."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        lib = self.lib = load()
        lib.ENTRY = root / "chatgpt.desktop"
        lib.LAUNCHER = root / "codex-launcher"
        self.app, self.cli = root / "ChatGPT", root / "codex"
        elf = b"\x7fELF\x02\x01" + bytes(12) + b">\0"
        self.app.write_bytes(elf + b"new electron")
        self.cli.write_bytes(elf + b"new cli")
        lib.ENTRY.write_bytes(TEMPLATE)
        lib.LAUNCHER.write_bytes(b"tested launcher")
        lib.FILES = {
            lib.ENTRY: (None, "different-menu-digest"),
            lib.LAUNCHER: (None, lib.hashlib.sha256(lib.LAUNCHER.read_bytes()).hexdigest()),
            self.app: (100, "previous-app-digest"),
            self.cli: (200, "previous-cli-digest"),
        }
        lib.COMMAND = types.SimpleNamespace(is_symlink=lambda: True, lstat=lambda: types.SimpleNamespace(st_uid=0))
        link = patch.object(os, "readlink", return_value="../lib/chatgpt/codex-launcher")
        self.addCleanup(link.stop)
        self.link = link.start()
        lib.binary = lambda p: p.stat() if p in lib.FILES else None
        self.status = "install ok installed amd64 27.0101.1234-1"
        self.owner = "chatgpt:amd64: "
        self.manifest = self.checksums()

        def query(args, *_):
            if args[1] == "-W":
                return self.status
            if args[1] == "-S":
                return "\n".join(self.owner + p for p in args[2:])
            self.assertEqual(args[1:], ["--control-show", "chatgpt", "md5sums"])
            return self.manifest

        lib.query = query

    def checksums(self):
        return "\n".join(self.lib.hashlib.md5(p.read_bytes(), usedforsecurity=False).hexdigest()
                         + "  " + str(p).lstrip("/") for p in self.lib.FILES)

    def test_compatible_package_and_changed_files(self):
        self.assertEqual(self.lib.verify_package(), TEMPLATE)
        for path in self.lib.FILES:
            original = path.read_bytes()
            path.write_bytes(original + b"!")
            with self.subTest(path=path), self.assertRaises(self.lib.Blocked):
                self.lib.verify_package(full=False)
            path.write_bytes(original)

    def test_missing_or_duplicate_checksums(self):
        manifest = self.manifest
        for self.manifest in ("", manifest[1:], manifest.split("\n", 1)[1], manifest + "\n" + manifest):
            with self.assertRaisesRegex(self.lib.Blocked, "package-manifest"):
                self.lib.verify_package()

    def test_dpkg_registration_and_symlink(self):
        valid = self.status
        for self.status in ("install ok installed arm64 27.1.2", valid + "\nother", "deinstall ok config-files amd64 27.1.2"):
            with self.assertRaisesRegex(self.lib.Blocked, "version"):
                self.lib.verify_package()
        self.status = valid
        self.owner = "other: "
        with self.assertRaisesRegex(self.lib.Blocked, "package-owner"):
            self.lib.verify_package()
        self.owner = "chatgpt: "
        self.link.return_value = "../lib/other"
        with self.assertRaisesRegex(self.lib.Blocked, "command"):
            self.lib.verify_package()

    def test_incompatible_files_are_rejected_even_with_matching_local_checksums(self):
        for path, payload, code in (
            (self.app, bytes(20), "package-arch"),
            (self.cli, self.cli.read_bytes().replace(b">\0", b"\xb7\0"), "package-arch"),
            (self.lib.LAUNCHER, b"different launcher", "launcher"),
            (self.lib.ENTRY, TEMPLATE + b"Exec=other\n", "desktop"),
            (self.lib.ENTRY, TEMPLATE + b"DBusActivatable=true\n", "desktop"),
            (self.lib.ENTRY, TEMPLATE + b"Hidden=true\n", "desktop"),
            (self.lib.ENTRY, TEMPLATE + b"[Desktop Action Open]\n", "desktop"),
            (self.lib.ENTRY, TEMPLATE.replace(b"chatgpt %U", b"chatgpt %F"), "desktop"),
        ):
            original = path.read_bytes()
            path.write_bytes(payload)
            self.manifest = self.checksums()
            with self.subTest(code=code, path=path), self.assertRaisesRegex(self.lib.Blocked, code):
                self.lib.verify_package()
            path.write_bytes(original)


if __name__ == "__main__":
    unittest.main()
