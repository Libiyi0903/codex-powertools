"""Local Ubuntu desktop installation from a trusted source checkout."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
LIB = runpy.run_path(str(Path(__file__).with_name("linux-desktop.py")))
RUNTIME = runpy.run_path(str(Path(__file__).with_name("ubuntu-runtime.py")))
Blocked = LIB["Blocked"]
require = LIB["require"]


def options(argv):
    parser = argparse.ArgumentParser(prog="sh ./install.sh --desktop", allow_abbrev=False)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--status", action="store_true", help="核对当前用户的入口和运行状态")
    action.add_argument("--update", action="store_true", help="从本机源码更新已安装的桌面插件")
    action.add_argument("--uninstall", action="store_true", help="移除本用户的插件入口，恢复系统图标")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--plan", action="store_true", help="预检，不改变安装状态（默认）")
    mode.add_argument("--apply", action="store_true", help="应用变更，不启动或关闭 ChatGPT")
    parser.add_argument("--standalone", action="store_true", help="更新时明确取消已有的开发配对")
    args = parser.parse_args(argv)
    if args.status and (args.apply or args.plan):
        parser.error("--status 请单独使用")
    if args.standalone and not args.update:
        parser.error("--standalone 仅与 --update 一起使用")
    return args


def installed_files(root):
    """Bind the menu receipt, pinned Node path and exact bytes to the directory ID."""
    require(re.fullmatch(r"[0-9a-f]{64}", root.name), "release")
    receipt = LIB["read_owned"](root / LIB["RECEIPT"])
    prefix = b'Exec=/usr/bin/python3 -I -B "' + (root / LIB["DAILY"]).as_posix().encode() + b'" --node "'
    lines = [line for line in receipt.splitlines() if line.startswith(b"Exec=")]
    require(len(lines) == 1 and lines[0].startswith(prefix) and lines[0].endswith(b'" -- %U') and
            receipt.endswith(b"\nX-Codex-Powertools-Release=" + root.name.encode() + b"\n"), "receipt")
    node = Path(lines[0][len(prefix):-len(b'" -- %U')].decode())
    files = LIB["snapshot"](root, True)
    require(node.is_absolute() and LIB["release_id"](files, node) == root.name, "release-conflict")
    return files


def pairing(files):
    meta = json.loads(files["package.json"])
    if "powertoolsUbuntu" not in meta:
        return None
    pin = meta["powertoolsUbuntu"]
    require(isinstance(pin, dict) and pin.get("schema") == 1 and isinstance(pin.get("publicKey"), str)
            and re.fullmatch(r"MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=", pin["publicKey"]), "pairing")
    return pin["publicKey"]


def check_modules(node, folder):
    # Exercise the installed import graph, templates and worker with a private
    # empty HOME and synthetic empty desktop. Never start a browser or poll a feed.
    home = folder / "empty"
    home.mkdir(mode=0o700)
    entry = folder / "verify.mjs"
    entry.write_text("""
        import './runtime/scripts/launchers/linux-session.ts';
        import {workerRuntime} from './runtime/scripts/worker-supervisor.ts';
        import {snapshot} from './runtime/src/backend/maintenance/local-release-store.ts';
        import {fileURLToPath} from 'node:url';
        const source = new URL('./runtime/src/', import.meta.url);
        const data = await snapshot(fileURLToPath(source), true);
        const pipe = {signal:new AbortController().signal, close(){}, async rpc(method) {
          if (method === 'Target.getTargets') return {targetInfos:[]};
          throw Error();
        }};
        const worker = workerRuntime(new URL(data.entry,source), {home:process.env.HOME,pipe});
        try {
          await worker.prepare();
          if ((await worker.tick()).windows !== 0) throw Error();
        } finally { await worker.close(); }
    """, encoding="ascii")
    result = subprocess.run([node, entry], cwd=folder / "runtime", timeout=45,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env={"HOME": str(home), "CODEX_HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    require(result.returncode == 0, "worker-check")


def prepare(source, folder, public_key):
    LIB["user_directory"](source)
    original = dict(RUNTIME["files"](source))
    members = RUNTIME["package"](original, public_key)
    stage = folder / "runtime"
    stage.mkdir(mode=0o700)
    for name, content in members.items():
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with path.open("xb") as f:
            f.write(content)
    node = LIB["select_node"]()
    check_modules(node, folder)
    require(original == dict(RUNTIME["files"](source)) and LIB["snapshot"](stage) == members and
            LIB["select_node"]() == node, "changed")
    return stage


def clean_releases(menu, releases):
    # Preserve every potentially live snapshot. No cache, profile or shared
    # directory belongs to this operation. Unknown or modified files stay put.
    if not releases.is_dir():
        return
    running = runpy.run_path(str(ROOT / LIB["DAILY"]))["running"]
    with LIB["exclusive"](releases):
        if LIB["current"](menu, releases) or running():
            print("仍有客户端或其他入口，保留版本文件。程序自然退出后可再次执行卸载清理。")
            return
        for root in releases.iterdir():
            if not re.fullmatch(r"[0-9a-f]{64}", root.name):
                continue
            try:
                files = installed_files(root)
            except (Blocked, ValueError, OSError):
                print("保留无法核验的版本", root.name[:12])
                continue
            # Remove only the verified inventory. Never recursively remove a
            # tree that may have acquired new files since its last inspection.
            dirs = set()
            for name in [*files, LIB["RECEIPT"]]:
                path = root / name
                path.unlink()
                while path.parent != root:
                    path = path.parent
                    dirs.add(path)
            for folder in sorted(dirs, key=lambda d: len(d.parts), reverse=True) + [root]:
                try:
                    folder.rmdir()
                except OSError:
                    print("保留非空或正在使用的目录", root.name[:12])
                    break


def manage(args, source=ROOT):
    menu, releases = LIB["locations"]()
    old = LIB["current"](menu, releases)
    print("当前用户入口", menu)
    if args.uninstall:
        print("将移除 Powertools 用户入口和未使用的可核验版本，保留官方应用、登录、会话及个人配置。")
        if args.apply:
            result = LIB["install"]("--uninstall", source, expected_old=old)
            print("Powertools", result["stage"])
            clean_releases(menu, releases)
        else:
            print("仅预检，执行卸载请加 --apply。")
        return

    if args.update:
        require(old, "not-installed")
    key = pairing(installed_files(releases / old)) if old else None
    if args.status:
        state = RUNTIME["runtime"](LIB, old)
        print("Powertools", "installed" if old else "absent", (old or "")[:12], "· 挂载", state["phase"])
        if old:
            print("模式", "双端开发" if key else "独立")
        return

    if args.standalone:
        key = None
    print("模式", "双端开发，保留已有配对" if key else "独立")
    with tempfile.TemporaryDirectory(prefix="powertools-", dir="/tmp") as work:
        staged = prepare(source, Path(work), key)
        action = "--apply" if args.apply else "--plan"
        result = LIB["install"](action, staged, expected_old=old)
    print("Powertools", result["stage"], result["release"][:12])
    if args.apply:
        print("挂载", RUNTIME["runtime"](LIB, result["release"])["phase"],
              "· 保留当前窗口，下次正常从原 ChatGPT 图标打开时使用已安装版本。")
    else:
        print("仅预检，核对后请用 --apply。")


def main(argv):
    args = options(argv)
    try:
        require(sys.platform == "linux" and os.uname().machine == "x86_64" and os.getuid() != 0 and
                sys.version_info >= (3, 10) and sys.flags.isolated and sys.dont_write_bytecode, "platform")
        os.umask(0o077)
        manage(args)
        return 0
    except Blocked as error:
        print("Ubuntu 桌面操作未完成", error, file=sys.stderr)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        print("Ubuntu 桌面操作未完成，请检查源码完整性、安装记录和本地权限。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
