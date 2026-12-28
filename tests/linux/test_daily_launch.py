"""Offline Linux desktop activation tests. All launch and process operations are fakes."""
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, call, patch


def load():
    path = Path(__file__).resolve().parents[2] / "scripts/launchers/linux-daily.py"
    spec = importlib.util.spec_from_file_location("linux_daily", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PID = 111
PRIVATE = "private-canary"
LINKS = ["codex://open?ref=" + PRIVATE, "https://example.invalid/a?x=2&y=3"]


class DailyLaunch(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.node = self.home / "some folder/node"
        self.config = self.home / ".config"
        self.d = d = load()
        self.closed = []
        # Keep the module away from the host OS even when a safety check regresses.
        d.os = SimpleNamespace(
            environ={"HOME": str(self.home), "LANG": "zh_CN.UTF-8"},
            getuid=lambda: 1000, execv=Mock(), path=os.path, replace=os.replace,
            open=Mock(return_value=3), O_RDWR=os.O_RDWR, POSIX_SPAWN_DUP2=2,
            pipe=Mock(side_effect=[(4, 5), (6, 7)]), close=self.closed.append,
            posix_spawn=Mock(return_value=PID), pidfd_open=Mock(return_value=8),
            waitpid=Mock(return_value=(PID, 0)), waitstatus_to_exitcode=lambda code: code,
        )
        d.subprocess = Mock()
        d.select = Mock()
        d.running = Mock(return_value=False)
        self.prepare = d.prepare
        d.prepare = Mock(return_value=(self.home, self.config, object(), {"HOME": str(self.home)}))

    def test_links_are_positional_data_not_startup_options(self):
        args = ["--node", str(self.node), "--"]
        for items in ([], LINKS, ["chatgpt://test", "http://example.invalid/a", "file:///a%20b",
                                  "file://localhost/path", "/home/test/file with spaces"]):
            self.assertEqual(self.d.arguments(args + items), (self.node, items))
        for items in [[], args[:-1], args[:2] + ["bad"]] + [args + [item] for item in (
                "--user-data-dir=/tmp/test", "--remote-debugging-port=9333", "--disable-web-security",
                "file://remote/path", "javascript:void(0)", "data:,x", "../file", "codex:bad\n", "https:\0")]:
            with self.subTest(items=items), self.assertRaises(ValueError):
                self.d.arguments(items)

    def test_daily_home_never_substitutes_a_temporary_profile(self):
        d = self.d
        user = SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir=str(self.home)))
        with patch.dict(sys.modules, {"pwd": user}), patch.object(Path, "home", return_value=self.home):
            self.assertEqual(d.daily_home(), (self.home, self.config))
            for key in ("XDG_CONFIG_HOME", "CODEX_HOME", "CODEX_ELECTRON_USER_DATA_PATH",
                        "NODE_OPTIONS", "LD_PRELOAD", "ELECTRON_RUN_AS_NODE"):
                with self.subTest(key=key), patch.dict(d.os.environ, {key: str(self.home.parent / PRIVATE)}):
                    with self.assertRaises(ValueError):
                        d.daily_home()
            with patch.object(Path, "home", return_value=self.home / "temporary"):
                with self.assertRaises(ValueError):
                    d.daily_home()
        self.assertEqual(list(self.home.iterdir()), [])

    def test_worker_keeps_daily_home_and_overrides_untrusted_cli_environment(self):
        d = self.d
        d.os.environ.update(CODEX_HOME=str(self.home / ".codex"), OPENAI_API_KEY=PRIVATE,
                            CODEX_APP_SERVER_CHATGPT_BASE_URL=PRIVATE, NODE_PATH=PRIVATE,
                            POWERTOOLS_CODEX_CLI=PRIVATE, POWERTOOLS_LINUX_CLI_STAMP=PRIVATE)
        env = d.node_env(self.home / "state", "1:2:3:4:5")
        for name in ("HOME", "CODEX_HOME", "LANG"):
            self.assertEqual(env[name], d.os.environ[name])
        self.assertNotIn(PRIVATE, repr(env))
        self.assertEqual(env["POWERTOOLS_CODEX_CLI"], str(d.CLI))
        self.assertEqual(env["POWERTOOLS_LINUX_CLI_STAMP"], "1:2:3:4:5")
        self.assertEqual(env["POWERTOOLS_LINUX_STATE"], str(self.home / "state"))

    def test_only_consistent_fixed_worker_receipts_are_accepted(self):
        def row(phase, windows, mounted, **extra):
            return json.dumps(dict(phase=phase, windows=windows, mounted=mounted, **extra)).encode()

        for valid in [("connecting", 0, 0), ("waiting", 0, 0), ("reconnecting", 0, 0),
                      ("reconnecting", 2, 0), ("partial", 2, 1), ("mounted", 1, 1),
                      ("failed", 0, 0), ("disconnected", 0, 0)]:
            self.assertEqual(self.d.receipt(row(*valid)), valid)
        for invalid in [b"", b"bad", b"\xff", b"null", b"{}", b"[]", b"x"*513,
                        row("mounted", 1, 1, token=PRIVATE), row("mounted", 1, True),
                        row("mounted", 0, 0), row("mounted", 2, 1), row("mounted", 1025, 1025),
                        row("partial", 1, 1), row("failed", 1, 1), row("waiting", -1, 0),
                        row("reconnecting", 3, 1), row([], 1, 0), row(PRIVATE, 0, 0)]:
            self.assertIsNone(self.d.receipt(invalid))

    def test_stream_filters_raw_output_and_stops_when_browser_exits(self):
        d = self.d
        stream, update = Mock(), Mock()
        d.select.select.side_effect = [([stream], [], []), ([stream], [], []), ([8], [], [])]
        d.os.read = Mock(side_effect=[b'private-canary\n{"phase":"moun',
                                     b'ted","windows":1,"mounted":1}\n{"token":"private-canary"}\n'])
        d.supervise(SimpleNamespace(stdout=stream), 8, update)
        self.assertEqual(update.call_args_list, [call("mounted", 1, 1)])

    def test_receiver_journal_rejects_unstructured_diagnostics_and_preserves_receipts(self):
        d = self.d
        stream, update = Mock(), Mock()
        valid = dict(stage="protocol", code="timeout", ms=86400000, attempt=2)
        rows = [dict(valid, **bad) for bad in [
            {"stage": PRIVATE}, {"code": PRIVATE}, {"token": PRIVATE}, {"code": []},
            {"ms": True}, {"ms": 86400001}, {"ms": -1}, {"attempt": False},
            {"attempt": 1.5}, {"attempt": 1000}, {"attempt": -1}]]
        data = b"\xff\n" + b"".join(json.dumps(r).encode() + b"\n" for r in rows)
        frame = json.dumps(valid).encode() + b'\n{"phase":"waiting","windows":0,"mounted":0}\n'
        d.select.select.side_effect = [([stream], [], []), ([stream], [], []), ([8], [], [])]
        d.os.read = Mock(side_effect=[data + frame[:30], frame[30:]])
        d.supervise(SimpleNamespace(stdout=stream), 8, update, d.receiver_log(self.home))
        self.assertEqual(update.call_args_list, [call("waiting", 0, 0)])
        rows = self.journal()
        protocol = [row for row in rows if row["stage"] == "protocol"]
        self.assertEqual(len(protocol), 1)
        self.assertLess(protocol[0]["ms"], 86400000)
        self.assertEqual(protocol[0], dict(valid, ms=protocol[0]["ms"]))

    def journal(self):
        log = self.home / "receiver.jsonl"
        if sys.platform == "linux":
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)
        data = log.read_text(encoding="utf-8")
        self.assertNotIn(PRIVATE, data)
        rows = [json.loads(line) for line in data.splitlines()]
        self.assertTrue(all(set(row) == {"stage", "code", "attempt", "ms"} for row in rows))
        return rows

    def test_receiver_journal_has_a_fixed_history_and_write_failures_do_not_change_status(self):
        d = self.d
        note = d.receiver_log(self.home)
        for i in range(130):
            note("tick", "retry", i)
        self.assertEqual([row["attempt"] for row in self.journal()], list(range(2, 130)))
        with patch.object(d.os, "replace", side_effect=OSError(PRIVATE)):
            note("worker", "spawn-error")
        self.assertEqual([p.name for p in self.home.iterdir()], ["receiver.jsonl"])
        d.receiver_log(self.home)("launcher", "start")
        self.assertEqual([r["stage"] for r in self.journal()], ["launcher"])

    def test_receiver_eof_before_first_phase_is_distinct_from_worker_spawn_failure(self):
        d = self.d
        stream, update = Mock(), Mock()
        d.select.select.return_value = ([stream], [], [])
        d.os.read = Mock(return_value=b"")
        d.supervise(SimpleNamespace(stdout=stream), 8, update, d.receiver_log(self.home))
        update.assert_called_once_with("disconnected")
        self.assertIn(("worker", "exit"), [(r["stage"], r["code"]) for r in self.journal()])

    def test_invalid_output_cannot_interrupt_or_inject_a_diagnostic(self):
        d = self.d
        stream, update = Mock(), Mock()
        d.select.select.side_effect = [([stream], [], [])] * 3 + [([8], [], [])]
        d.os.read = Mock(side_effect=[
            b'{"phase":"waiting","windows":0,"mounted":0}\n' + b"x"*513,
            b"private-canary",
            b'{"stage":"identity","code":"ok","ms":0,"attempt":0}\n'
            b'{"phase":"mounted","windows":1,"mounted":1}\n'])
        d.supervise(SimpleNamespace(stdout=stream), 8, update, d.receiver_log(self.home))
        self.assertEqual(update.call_args_list, [call("waiting", 0, 0), call("mounted", 1, 1)])
        self.assertEqual([r["code"] for r in self.journal()], ["worker-protocol"])

    def test_launcher_spawn_failure_is_private_and_preserves_ordinary_activation(self):
        d = self.d
        d.os.posix_spawn.side_effect = OSError(PRIVATE)
        d.launch(self.node, LINKS)
        d.os.execv.assert_called_once_with(str(d.BIN), [str(d.BIN), *LINKS])
        self.assertEqual([(r["stage"], r["code"]) for r in self.journal()], [("launcher", "spawn-error")])

    def test_worker_eof_cannot_promote_failure_or_keep_an_old_mount(self):
        d = self.d
        for phase, count, expected in [("failed", 0, [call("failed", 0, 0)]),
                                       ("mounted", 1, [call("mounted", 1, 1), call("disconnected")])]:
            stream, update = Mock(), Mock()
            d.select.select.return_value = ([stream], [], [])
            row = json.dumps(dict(phase=phase, windows=count, mounted=count)).encode()
            d.os.read = Mock(side_effect=[row + b"\n", b""])
            d.supervise(SimpleNamespace(stdout=stream), 8, update)
            self.assertEqual(update.call_args_list, expected)

    def test_warm_activation_hands_links_to_system_app_exactly_once(self):
        d = self.d
        for checks in ([True], [False, True]):
            d.running.side_effect = checks
            d.os.execv.reset_mock()
            d.prepare.reset_mock()
            d.launch(self.node, LINKS)
            d.os.execv.assert_called_once_with(str(d.BIN), [str(d.BIN), *LINKS])
            self.assertEqual(d.prepare.call_count, len(checks) - 1)
            d.os.posix_spawn.assert_not_called()
            d.subprocess.Popen.assert_not_called()

    def preflight(self):
        d = self.d
        d.prepare = self.prepare
        d.daily_home = Mock(return_value=(self.home, self.config))
        d.private_state = Mock(return_value=self.home)
        d.APP = self.home / "ChatGPT"
        d.CLI = self.home / "codex"
        d.APP.write_bytes(b"fake-app")
        d.CLI.write_bytes(b"fake-cli")
        installer = {
            "locations": lambda: (self.home / "chatgpt.desktop", d.ROOT.parent),
            "current": Mock(return_value=d.ROOT.name), "release_id": Mock(return_value=d.ROOT.name),
            "verify_node": Mock(return_value=self.node), "snapshot": Mock(),
            "verify_package": Mock(return_value=(b"menu", "26.1218.51550")),
        }
        d.runpy = SimpleNamespace(run_path=Mock(return_value=installer))
        return installer

    def test_node_validation_failure_falls_back_without_debug_flags(self):
        d = self.d
        installer = self.preflight()
        installer["verify_node"].side_effect = ValueError("node-untrusted")
        d.launch(self.node, LINKS)
        installer["verify_node"].assert_called_once_with(self.node)
        installer["verify_package"].assert_not_called()
        d.os.execv.assert_called_once_with(str(d.BIN), [str(d.BIN), *LINKS])
        d.os.posix_spawn.assert_not_called()
        self.assertFalse((self.home / "desktop.json").exists())

    def test_preflight_rejects_changed_bundle_or_stale_menu(self):
        d = self.d
        installer = self.preflight()
        _, _, _, env = d.prepare(self.node)
        self.assertEqual(env["POWERTOOLS_LINUX_CLI_STAMP"], d.stamp(d.CLI))
        self.assertEqual(env["POWERTOOLS_LINUX_CLIENT_VERSION"], "26.1218.51550")
        installer["verify_package"].side_effect = lambda **kwargs: (d.CLI.write_bytes(b"new-cli-in-an-upgrade"), "26.1218.51550")
        with self.assertRaises(ValueError):
            d.prepare(self.node)
        installer["current"].return_value = "other-release"
        with self.assertRaises(ValueError):
            d.prepare(self.node)
        self.assertEqual(installer["verify_package"].call_count, 2)

    def test_failed_worker_never_reopens_or_interrupts_the_original_instance(self):
        d = self.d
        d.owned = Mock(return_value=True)
        d.select.select.return_value = ([], [], [])
        d.subprocess.Popen.side_effect = OSError(PRIVATE)

        def wait(pid, flags):
            self.assertEqual((pid, flags), (PID, 0))
            self.assertCountEqual(self.closed, [3, 4, 7, 8])
            return PID, 0

        d.os.waitpid.side_effect = wait
        self.assertEqual(d.launch(self.node, LINKS), 0)
        d.os.execv.assert_not_called()
        d.os.posix_spawn.assert_called_once_with(
            str(d.BIN), [str(d.BIN), d.PIPE, *LINKS], d.os.environ,
            file_actions=[(2, 3, 0), (2, 3, 1), (2, 3, 2), (2, 4, 3), (2, 7, 4)], setsid=True)
        self.assertCountEqual(self.closed, [3, 4, 5, 6, 7, 8])
        self.assertEqual(d.subprocess.Popen.call_args.kwargs["pass_fds"], (6, 5))
        self.assertEqual(json.loads((self.home / "desktop.json").read_text(encoding="utf-8")),
                         dict(pid=PID, phase="failed", release=d.ROOT.name, windows=0, mounted=0))
        events = [(r["stage"], r["code"]) for r in self.journal()]
        self.assertIn(("identity", "ok"), events)
        self.assertIn(("worker", "spawn-error"), events)
        self.assertIn(("launcher", "failed"), events)

    def test_exited_or_unverified_browser_never_receives_worker(self):
        d = self.d
        for ready in ([[8]], [[], [8]], [[]]):
            d.owned = Mock(return_value=len(ready) == 2)
            d.select.select.side_effect = [(row, [], []) for row in ready]
            d.time = SimpleNamespace(monotonic=Mock(side_effect=[0, 21]))
            update = Mock()
            d.follow(PID, 6, 5, self.config, object(), self.node, {}, update)
            d.subprocess.Popen.assert_not_called()
            if ready == [[]]:
                update.assert_called_once_with("unverified")
            else:
                update.assert_not_called()
        self.assertEqual(self.closed, [8, 8, 8])

    def test_client_requires_own_pid_lock_executable_and_both_pipe_endpoints(self):
        d = self.d
        d.PROC = PurePosixPath("/proc")
        config = PurePosixPath("/home/user/.config")
        lock = config / "Codex/SingletonLock"
        proc = d.PROC / str(PID)
        links = {d.PROC / "self/fd/5": "pipe:[55]", d.PROC / "self/fd/6": "pipe:[66]",
                 proc / "fd/3": "pipe:[55]", proc / "fd/4": "pipe:[66]", lock: "robot-111"}
        d.os.readlink = lambda p: links[p]
        d.os.uname = lambda: SimpleNamespace(nodename="robot")
        d.os.getsid = lambda pid: pid
        app = SimpleNamespace(st_uid=1000, st_ino=456, st_dev=30)
        ids = {proc / "exe": app}

        def checked():
            return d.owned(PID, 6, 5, config, app)

        with patch.object(PurePosixPath, "is_symlink", lambda p: p == lock, create=True), \
             patch.object(PurePosixPath, "stat", lambda p: ids.get(p, app), create=True), \
             patch.object(PurePosixPath, "lstat", lambda p: ids.get(p, app), create=True), \
             patch.object(PurePosixPath, "iterdir", lambda p: [p / "3", p / "4"], create=True):
            self.assertTrue(checked())
            for key, value in [(lock, "robot-112"), (lock, "other-111"), (proc / "fd/3", "pipe:[99]"),
                               (d.PROC / "self/fd/5", "pipe:[66]"), (d.PROC / "self/fd/6", "socket:[66]")]:
                with patch.dict(links, {key: value}):
                    self.assertFalse(checked())
            for key in [proc, proc / "exe", lock, lock.parent]:
                with patch.dict(ids, {key: SimpleNamespace(st_uid=1001, st_ino=457, st_dev=30)}):
                    self.assertFalse(checked())
            d.os.getsid = lambda pid: pid + 1
            self.assertFalse(checked())


if __name__ == "__main__":
    unittest.main()
