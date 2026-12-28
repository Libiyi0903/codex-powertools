"""One-command Robot trial. Do not install or execute the runtime from a shared mount."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

DIGEST = "@ARCHIVE_SHA256@"
BASE = Path(__file__).absolute().parent
APP = "/usr/lib/chatgpt/ChatGPT"
ACTIONS = ("--plan", "--apply", "--status", "--uninstall")


def prediction_support():
    """Optional compatibility check of packaged UI assets, never the user's page."""
    import mmap
    resources = Path(APP).parent / "resources"
    for filename in ("webview.asar", "app.asar"):
        path = resources / filename
        try:
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or
                    not 0 < info.st_size <= 1024**3 or path.resolve(strict=True) != path):
                continue
            with path.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
                if all(data.find(marker) >= 0 for marker in (
                        b"data-codex-composer", b"dataset.cumberbatch", b"cumberbatch-content",
                        b"ProseMirror-widget", b"pmViewDesc")):
                    return "present"
        except (OSError, ValueError, OverflowError):
            pass
    return "unknown"


def unpack(dest):
    path = BASE / ("desktop-" + DIGEST[:12] + ".tar.gz")
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 8 * 1024 * 1024:
        raise ValueError()
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != DIGEST:
        raise ValueError()
    total = 0
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as package:
        for row in package:
            total += row.size
            if (not row.isfile() or total > 24 * 1024 * 1024 or not re.fullmatch(
                    r"package\.json|(?:src|scripts)/(?:[\w-]+/)*[\w-]+\.(?:ts|css|html|py)", row.name)):
                raise ValueError()
            target = dest / row.name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with target.open("xb") as out:
                out.write(package.extractfile(row).read())


def check_modules(lib, src, tmp):
    node = lib["select_node"]()
    # Load the actual snapshot and prepare its real worker on a synthetic
    # empty target list. No desktop connection, login or external requests.
    js = """
      import './scripts/launchers/linux-session.ts';
      import {linuxInbox} from './scripts/launchers/linux-inbox.ts';
      import {pairedUpdates,robotShare} from './scripts/launchers/linux-updates.ts';
      import {readDiagnostic} from './scripts/launchers/linux-diagnostics.ts';
      import {surfaceIssue} from './scripts/launchers/linux-session-pages.ts';
      import {runInNewContext} from 'node:vm';
      import {mkdirSync,writeFileSync} from 'node:fs';
      import {setTimeout as wait} from 'node:timers/promises';
      import {snapshot} from './src/backend/maintenance/local-release-store.ts';
      import {readFileSync} from 'node:fs';
      import {join} from 'node:path';
      import {workerRuntime} from './scripts/worker-supervisor.ts';
      const pipe={signal:new AbortController().signal,close(){},async rpc(method) {
        if (method==='Target.getTargets') return {targetInfos:[]};
        throw Error();
      }};
      async function check(entry) {
        const w=workerRuntime(entry, {pipe,home:process.env.HOME});
        try { await w.prepare(); if ((await w.tick()).windows!==0) throw Error(); }
        finally {await w.close();}
      }
      await check(new URL('./src/bootstrap/desktop-plugin-worker.ts',import.meta.url));
      const pin=JSON.parse(readFileSync('package.json','utf8')).powertoolsUbuntu;
      if (pin) {
        if ((await snapshot(join(process.cwd(),'src'),true)).hash!==pin.source) throw Error();
        // Exercise logging on the real guest filesystem, with a synthetic
        // page and a private scratch exchange. Never emit a live heartbeat.
        const scratch=join(process.env.HOME,'diagnostics');
        const root=join(scratch,'f'.repeat(64)), state=join(scratch,'state'), share=join(scratch,'share');
        for(const dir of [root,state,share])mkdirSync(dir,{recursive:true,mode:0o700});
        writeFileSync(join(root,'package.json'),JSON.stringify({powertoolsUbuntu:pin}));
        const guest=pairedUpdates(root,state,share);
        const menu={closest:()=>null,matches:s=>s==='[role=menu]'};
        const document={readyState:'complete',querySelector:()=>null,
          querySelectorAll:s=>s.includes('[role=menu]')?[menu]:[]};
        const reason=runInNewContext('('+surfaceIssue.toString()+')()',{document});
        if(reason!=='popup-menu')throw Error();
        async function receipt(phase) {
          for(let i=0;i<100;i++){
            await wait(20);
            try {
              const row=JSON.parse(readFileSync(join(share,'ubuntu.json'),'utf8'));
              const log=readFileSync(join(state,'hot-updates.jsonl'),'utf8').trim().split(String.fromCharCode(10));
              if (row.phase===phase && JSON.parse(log.at(-1)).phase===phase) return row;
            } catch {}
          }
          throw Error();
        }
        guest.report(pin.source,'busy',1,1,{stage:'initial',reason,target:'e'.repeat(64)});
        const busy=await receipt('busy');
        if (readDiagnostic('busy',busy.diagnostic,busy.heartbeat)?.reason!==reason) throw Error();
        guest.report(pin.source,'mounted',1,1);
        if ((await receipt('mounted')).diagnostic) throw Error();
        const inbox=linuxInbox(process.env.HOME,robotShare,pin.publicKey,'0'.repeat(64));
        const next=await inbox.candidate('');
        if (next) {
          await check(next.entry);
          if (next.valid()) {
            await next.accept();
            if ((await inbox.accepted())?.hash!==next.hash) throw Error();
            console.log('verified '+next.hash);
          } else console.log('changed');
        } else console.log(inbox.status());
      }
    """
    fixture = tmp / "empty"
    fixture.mkdir(mode=0o700)
    entry = tmp / "check.mjs"
    # Resolve imports relative to the snapshot, without adding files to it.
    entry.write_text(js.replace("'./", "'./src/"), encoding="ascii")
    result = subprocess.run([node, entry], cwd=src, env={"HOME":str(fixture),"CODEX_HOME":str(fixture),
                            "PATH":"/usr/bin:/bin","LANG":"C.UTF-8"}, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45)
    if result.returncode != 0:
        raise ValueError()
    line = result.stdout.decode("ascii").strip()
    if re.fullmatch(r"verified [a-f0-9]{64}|changed|offline|paused|invalid|rejected|watching", line):
        return line


def selection(menu):
    try:
        from gi.repository import Gio
        item = Gio.DesktopAppInfo.new("chatgpt.desktop")
        return "user" if item and item.get_filename() == str(menu) else "other"
    except (ImportError, ValueError, AttributeError, RuntimeError):
        return "unknown"


def send(data):
    # Installer receipts are separate from the opt-in development heartbeat.
    target = BASE / ("daily-" + str(time.time_ns()) + ".json")
    try:
        with target.open("x", encoding="ascii") as f:
            json.dump(data, f, ensure_ascii=True, indent=2)
    except OSError:
        print("共享目录未写入，检查结果", json.dumps(data))


def main(action):
    os.umask(0o077)
    report = dict(scope="robot-daily", bundle=DIGEST[:12], action=action[2:], stage="unpack")
    lib = None
    try:
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="pt-daily-") as directory:
            root = Path(directory)
            src = root / "src"
            src.mkdir(mode=0o700)
            unpack(src)
            lib = runpy.run_path(str(src / "scripts/installer/linux-desktop.py"))
            runtime = runpy.run_path(str(src / "scripts/installer/ubuntu-runtime.py"))["runtime"]
            if action in ("--plan", "--apply"):
                report["stage"] = "preflight"
                plan = lib["install"]("--plan", src)
                report["stage"] = "worker-test"
                feed = check_modules(lib, src, root)
                if feed:
                    report["feed_check"] = feed
                    report["diagnostic_check"] = "isolated"
                    report["prediction_support"] = prediction_support()
                    print("Ubuntu 临时目录诊断自检通过，未连接当前窗口。", flush=True)
                    print("Ubuntu 热更新预检", feed[:19], flush=True)
                report["worker_check"] = True
                if action == "--apply":
                    print("预检通过。仅为当前用户设置 ChatGPT 原图标入口，保留官方程序和登录目录。", flush=True)
            report["stage"] = "install"
            result = plan if action == "--plan" else lib["install"](action, src)
            menu, _ = lib["locations"]()
            release = result["release"]
            report.update(stage=result["stage"], installed=result["installed"], selection=selection(menu))
            if action != "--plan":
                report["runtime"] = runtime(lib, release if result["installed"] else None)
            send(report)
            print("Powertools", result["stage"], "· 原图标", report["selection"],
                  "· 挂载", report.get("runtime", {}).get("phase", "未测试"), flush=True)
            if action != "--apply" or report["runtime"]["phase"] == "mounted":
                return 0
            if "powertoolsUbuntu" in json.loads((src / "package.json").read_bytes()):
                print("热更新已配置。保留当前窗口，下次正常从原图标启动时接入。")
                return 0
            print("请先保存草稿并等待任务结束。若 ChatGPT 正在运行，按 Ctrl+Q 完全退出应用，不要退出账号。"
                  "\n再从应用菜单点击原来的 ChatGPT 图标，进入 Codex，展开左栏。"
                  "\n本终端最多等 150 秒，不会关闭客户端。超时后仍可正常使用。", flush=True)
            deadline = time.monotonic()+150
            last = report["runtime"]
            while time.monotonic() < deadline:
                row = runtime(lib, release)
                if row != last:
                    last = report["runtime"] = row
                    send(report)
                    print("Powertools", row["phase"], flush=True)
                if row["phase"] in ("mounted", "failed", "disconnected", "unverified"):
                    break
                time.sleep(1)
            if last["phase"] == "mounted":
                print("已检测到 Powertools 入口。请点开核对面板，再返回原对话。")
            else:
                print("已安装。尚未确认入口可见，可用 --status 复查，当前窗口已保留。")
            return 0
    except KeyboardInterrupt:
        print("已停止等待。未关闭客户端。")
        return 130
    except Exception as error:
        if lib and isinstance(error, lib["Blocked"]) and re.fullmatch(r"[a-z-]{1,40}", str(error)):
            report["stage"] = str(error)
        report["blocked"] = True
        send(report)
        print("Powertools 检查未完成", report["stage"])
        return 1


if __name__ == "__main__":
    if (sys.platform != "linux" or os.getuid() == 0 or os.uname().machine != "x86_64" or
            not sys.flags.isolated or not sys.dont_write_bytecode or len(sys.argv) != 2 or sys.argv[1] not in ACTIONS):
        sys.exit("请在 Ubuntu 普通用户终端使用 /usr/bin/python3 -I -B，勿用 sudo。")
    sys.exit(main(sys.argv[1]))
