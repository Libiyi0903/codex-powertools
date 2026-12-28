"""Source installer contract. Files are real. No real menu, application or profile."""
from contextlib import redirect_stderr, redirect_stdout
import base64
import importlib.util
import io
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
fixtures = runpy.run_path(str(Path(__file__).with_name("test_desktop_install.py")))
KEY = base64.b64encode(bytes.fromhex("302a300506032b6570032100") + bytes(range(32))).decode()


def load():
    path = ROOT / "scripts/installer/ubuntu-source.py"
    spec = importlib.util.spec_from_file_location("ubuntu_source", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class SourceInstall(unittest.TestCase):
    swap = fixtures["DesktopInstall"].swap

    def setUp(self):
        self.app = load()
        fixtures["DesktopInstall"].setUp(self)
        self.app.LIB = vars(self.lib)
        self.app.require = self.lib.require
        self.app.Blocked = self.lib.Blocked
        self.app.tempfile = SimpleNamespace(TemporaryDirectory=lambda **_: tempfile.TemporaryDirectory())
        self.app.runpy = SimpleNamespace(run_path=lambda _: {"running": lambda: self.busy})
        self.busy = False
        self.check = self.swap(patch.object(self.app, "check_modules"))
        for name in self.app.RUNTIME["RUNTIME"]:
            file = self.src / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'{"name":"codex-powertools","type":"module"}' if name == "package.json" else b"")
        self.worker = self.src / "src/bootstrap/desktop-plugin-worker.ts"
        self.worker.parent.mkdir(parents=True)
        self.worker.write_bytes(b"export default 1")
        self.profile = self.home / ".codex/auth.json"
        self.profile.parent.mkdir()
        self.profile.write_bytes(b"untouched")

    def invoke(self, *argv):
        output = io.StringIO()
        with redirect_stdout(output):
            self.app.manage(self.app.options(argv), self.src)
        self.assertEqual(self.profile.read_bytes(), b"untouched")
        return output.getvalue()

    def active(self):
        return self.releases / self.lib.current(self.menu, self.releases)

    def test_local_install_repeat_update_and_removal(self):
        (self.src / ".env").write_text("not a runtime file")
        self.assertIn("absent", self.invoke("--status"))
        self.assertIn("planned", self.invoke())
        self.assertFalse(self.menu.exists())
        self.assertIn("installed", self.invoke("--apply"))
        first = self.active()
        self.assertFalse((first / ".env").exists())
        self.assertNotIn("powertoolsUbuntu", json.loads((first / "package.json").read_bytes()))
        self.assertIn("unchanged", self.invoke("--apply"))
        self.assertIn("next-start", self.invoke("--status"))
        self.worker.write_bytes(b"export default 2")
        self.invoke("--update", "--plan")
        self.assertEqual(first, self.active())
        self.invoke("--update", "--apply")
        second = self.active()
        self.assertNotEqual(first, second)
        self.assertEqual((first / "src/bootstrap/desktop-plugin-worker.ts").read_bytes(), b"export default 1")
        self.assertEqual((second / "src/bootstrap/desktop-plugin-worker.ts").read_bytes(), self.worker.read_bytes())
        self.assertIn(b"Icon=chatgpt", self.menu.read_bytes())
        self.invoke("--uninstall")
        self.assertTrue(self.menu.exists())
        self.lib.verify_package.side_effect = RuntimeError("official application unavailable")
        self.lib.select_node = lambda: self.fail("removal must work without Node")
        self.invoke("--uninstall", "--apply")
        self.assertFalse(self.menu.exists() or first.exists() or second.exists())
        self.assertIn("absent", self.invoke("--uninstall", "--apply"))

    def test_existing_developer_pairing_survives_updates_until_explicitly_disabled(self):
        package = self.src / "package.json"
        original = package.read_bytes()
        package.write_text(json.dumps({"powertoolsUbuntu": {"schema": 1, "publicKey": KEY}}))
        self.run_old_installer()
        package.write_bytes(original)
        self.invoke("--update", "--apply")
        paired = json.loads((self.active() / "package.json").read_bytes())["powertoolsUbuntu"]
        self.assertEqual(paired["publicKey"], KEY)
        self.worker.write_bytes(b"export default 3")
        self.invoke("--apply")
        updated = json.loads((self.active() / "package.json").read_bytes())["powertoolsUbuntu"]
        self.assertEqual(updated["publicKey"], KEY)
        self.assertNotEqual(updated["source"], paired["source"])
        self.invoke("--update", "--standalone", "--apply")
        self.assertNotIn("powertoolsUbuntu", json.loads((self.active() / "package.json").read_bytes()))

    def run_old_installer(self):
        # Legacy paired snapshots have no system-entry digest or shared helper.
        files = self.lib.snapshot(self.src)
        del files["scripts/installer/ubuntu-runtime.py"]
        release = self.lib.release_id(files, self.node)
        root = self.releases / release
        entry = self.lib.desktop_entry(fixtures["TEMPLATE"], root, self.node, release)
        self.releases.mkdir(parents=True, mode=0o700)
        self.menu.parent.mkdir(parents=True, mode=0o700)
        self.lib.stage(root, files, entry)
        self.lib.publish(self.menu, self.releases, None, entry)

    def test_updated_system_menu_renews_the_receipt_without_changing_plugin_code(self):
        self.invoke("--apply")
        first = self.active()
        before = self.menu.read_bytes()
        self.lib.verify_package.return_value = fixtures["TEMPLATE"] + b"Comment=Updated description\n"
        self.assertIn("planned", self.invoke("--update", "--plan"))
        self.assertEqual(self.menu.read_bytes(), before)
        self.assertIn("installed", self.invoke("--update", "--apply"))
        self.assertNotEqual(first, self.active())
        self.assertIn(b"Comment=Updated description", self.menu.read_bytes())
        self.assertEqual((first / self.lib.RECEIPT).read_bytes(), before)
        self.assertIn("unchanged", self.invoke("--update", "--apply"))

    def test_preflight_failure_and_untrusted_pairing_leave_active_entry_intact(self):
        with self.assertRaisesRegex(self.lib.Blocked, "not-installed"):
            self.invoke("--update", "--apply")
        self.invoke("--apply")
        previous = self.menu.read_bytes()
        self.check.side_effect = self.lib.Blocked("worker-check")
        self.worker.write_bytes(b"invalid")
        with self.assertRaisesRegex(self.lib.Blocked, "worker-check"):
            self.invoke("--update", "--apply")
        self.assertEqual(previous, self.menu.read_bytes())
        self.check.side_effect = None
        (self.src / "package.json").write_text('{"powertoolsUbuntu":{}}')
        with self.assertRaisesRegex(ValueError, "Unexpected pairing"):
            self.invoke("--apply")
        self.assertEqual(previous, self.menu.read_bytes())

    def test_source_change_during_check_blocks_activation(self):
        self.check.side_effect = lambda *_: self.worker.write_bytes(b"export default 8")
        with self.assertRaisesRegex(self.lib.Blocked, "changed"):
            self.invoke("--apply")
        self.assertFalse(self.menu.exists())

    def test_removal_preserves_running_and_unknown_files(self):
        self.invoke("--apply")
        first = self.active()
        self.busy = True
        self.invoke("--uninstall", "--apply")
        self.assertTrue(first.exists())
        self.assertFalse(self.menu.exists())
        self.busy = False
        note = first / "src/user.ts"
        note.write_text("user data")
        self.invoke("--uninstall", "--apply")
        self.assertEqual(note.read_text(), "user data")
        self.assertTrue((first / "package.json").is_file())

    def test_incompatible_flags_are_rejected(self):
        for args in [("--update", "--uninstall"), ("--standalone", "--apply"), ("--status", "--apply"),
                     ("--apply", "--plan"), ("--ap",)]:
            with self.subTest(args=args), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.app.options(args)


if __name__ == "__main__":
    unittest.main()
