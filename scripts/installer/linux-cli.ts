import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { resolveCli } from '../cli/accounts.ts';
import { gitCapability, gitDescription } from '../cli/git.ts';
import { linuxLocalPath, trustedParents } from '../cli/linux-paths.ts';
import { disableStatusline, enableStatusline, inspectStatusline } from '../statusline/index.ts';
import { atomic } from './state.ts';
import { approve } from './update-cli.ts';
import type { Options } from './setup.ts';

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
export function linuxLauncher(root: string, node: string) {
  return '#!/bin/sh\nexec ' + quote(node) + ' ' + quote(join(root, 'scripts', 'codex-pt.ts')) + ' "$@"\n';
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const uid = process.getuid?.();
class Conflict extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Conflict(reason);
}

function absolute(path: string) {
  check(isAbsolute(path) && !/[\p{Cc}\p{Bidi_Control}]/u.test(path) && resolve(path) === path,
    '请使用规范的本机绝对路径。');
  return path;
}

// Validate the nearest existing ancestor during --plan and the final location
// again after creation. Never chmod an existing user directory.
function checkDir(path: string, privateDir = false) {
  let p = absolute(path);
  while (!stat(p) && dirname(p) !== p) p = dirname(p);
  const s = stat(p);
  check(s && s.isDirectory(), '安装路径存在文件或链接，请检查 ' + p);
  if (uid !== undefined) {
    check(linuxLocalPath(p) === p && trustedParents(p) && s.uid === uid && !(s.mode & 0o022),
      '目录需在本机、属于当前用户且不能由他人写入，请检查 ' + p + ' 及其父目录。');
    check(!privateDir || p !== path || !(s.mode & 0o077), '安装状态目录仅限本人访问，请检查 ' + path);
  }
}

function contents(path: string, mode: number) {
  const s = stat(path);
  if (!s) return;
  check(s.isFile() && s.nlink === 1 && s.size <= 32768 &&
    (uid === undefined || s.uid === uid && (s.mode & 0o7777) === mode),
    '文件类型、归属或权限异常，保留 ' + path);
  return readFileSync(path, 'utf8');
}

function locations(root: string) {
  const home = absolute(homedir());
  const bin = join(home, '.local', 'bin');
  const state = join(absolute(process.env.XDG_STATE_HOME || join(home, '.local', 'state')), 'codex-powertools');
  const entry = join(bin, 'codex-pt');
  const receipt = join(state, 'linux-cli.json');
  const config = join(absolute(process.env.CODEX_HOME ?? join(home, '.codex')), 'config.toml');
  const launch = linuxLauncher(root, process.execPath);
  // All file operations use derived paths. The receipt is compared as data,
  // never interpreted as a list of arbitrary paths to write or remove.
  const record = (own: boolean) => JSON.stringify({ format: 'linux-cli-source-v1', root, node: process.execPath,
    entry, footer: own ? config : null });
  function inspect() {
    checkDir(bin);
    checkDir(state, true);
    const command = contents(entry, 0o700);
    const saved = contents(receipt, 0o600);
    if (command === undefined && saved === undefined) return { installed: false, footer: false };
    check(saved === record(false) || saved === record(true),
      '安装清单缺失或与当前源码、Node、HOME 或 CODEX_HOME 不符，已保留原入口。');
    check(command === launch, 'codex-pt 入口缺失或已修改，未覆盖或移除。');
    return { installed: true, footer: saved === record(true) };
  }
  return { bin, state, entry, receipt, config, launch, record, inspect };
}

type Files = ReturnType<typeof locations>;

type Action = 'remove' | 'command-only' | 'enable' | 'replace';

async function apply(root: string, files: Files, action: Action) {
  const { state, bin, receipt, entry, launch, record } = files;
  if (action !== 'remove') {
    await mkdir(state, { recursive: true, mode: 0o700 });
    await mkdir(bin, { recursive: true, mode: 0o700 });
  }
  checkDir(state, true);
  const lock = join(state, 'cli-install.lock');
  await mkdir(lock, { mode: 0o700 }).catch(() => { throw new Conflict('无法取得安装锁，请检查安装状态目录或稍后重试。'); });
  try {
    const before = files.inspect();
    if (action === 'remove') {
      check(before.installed, '未找到本次源码安装的清单。');
      if (before.footer) {
        const result = await disableStatusline(root);
        check(result.state !== 'conflict', result.reason);
      }
      check(files.inspect().installed, '安装状态已改变。');
      await unlink(entry);
      await unlink(receipt);
      console.log('已移除本次安装的入口和清单，保留源码、官方程序、账号及会话。');
      return 0;
    }
    if (!before.installed) {
      await writeFile(entry, launch, { flag: 'wx', mode: 0o700 });
      try { await writeFile(receipt, record(false), { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if (contents(entry, 0o700) === launch) await unlink(entry);
        throw error;
      }
    }
    if (action === 'enable' || action === 'replace') {
      const current = await inspectStatusline(root);
      const replace = action === 'replace';
      if (current.state === 'available' || current.state === 'custom' && replace) {
        const selected = await enableStatusline(root, replace);
        console.log(selected.reason);
        if (selected.state !== 'registered') return 5;
        if (!before.footer) {
          try { await atomic(receipt, record(true)); }
          catch (error) { await disableStatusline(root); throw error; }
        }
      } else if (current.state !== 'registered') {
        console.error('命令已安装，底栏未更新。' + current.reason);
        return 5;
      }
    }
    check(files.inspect().installed, '无法核验安装入口。');
    console.log('已安装。运行 ' + quote(entry) + ' doctor 检查环境。');
    return 0;
  } finally { await rmdir(lock); }
}

export async function linuxSetup(root: string, command: string, o: Options): Promise<number> {
  const remove = command === 'uninstall';
  if (!remove && (!o.cli || o.desktop || o.archive || o.release || o.path || !o.auto)) {
    console.error('源码 CLI 请用 sh ./install.sh --cli [--plan|--apply] [--no-statusline|--replace-statusline]。Ubuntu 桌面请用 sh ./install.sh --desktop --plan。');
    return 2;
  }
  try {
    check(uid !== 0 && process.arch === 'x64' && Number(process.versions.node.split('.')[0]) >= 24,
      '请使用普通用户、Linux x64 和 Node.js 24 或更高版本。');
    checkDir(root);
    check(stat(join(root, 'install.sh'))?.isFile() && stat(join(root, 'scripts', 'codex-pt.ts'))?.isFile(),
      '请使用完整的本机 Linux 源码目录。');
    const files = locations(root);
    const before = files.inspect();
    console.log('Linux x64 · 本地源码 CLI · Node.js ' + process.version + '\n源码 ' + root);
    console.log('命令 ' + files.entry + '\n清单 ' + files.receipt);
    if (remove) {
      check(before.installed, '未找到本次源码安装的清单。');
      console.log('仅移除本次安装的命令和清单。保留源码、账号和会话。');
      if (before.footer) {
        const footer = await inspectStatusline(root);
        check(footer.state !== 'conflict', footer.reason);
        console.log('核对并恢复本次登记的底栏 ' + files.config);
      }
      if (o.apply) return await apply(root, files, 'remove');
    } else {
      const cli = resolveCli();
      const enable = o.statusline && !!cli;
      const footer = enable ? await inspectStatusline(root) : undefined;
      console.log('Git  ' + gitDescription(await gitCapability()));
      console.log(cli ? '已发现独立 Codex CLI，实际底栏渲染待验证。' :
        '未发现可信独立 Codex CLI，请自行安装或检查路径。保留独立查询，不启用底栏。');
      console.log('不修改 PATH、原 codex 命令或桌面，不安装依赖。请保留源码目录。');
      if (!(process.env.PATH ?? '').split(delimiter).includes(files.bin))
        console.log('命令目录不在 PATH 中，请用上方绝对路径。');
      if (footer) {
        console.log('底栏  ' + footer.reason);
        if (footer.state === 'available' || footer.state === 'custom') {
          console.log('启用时将在 ' + files.config + ' 登记 mcp_servers.codex_powertools 和 tui.status_line_provider。');
          console.log('共享此配置的 Codex 界面也可能受影响。可选 --no-statusline。');
          if (footer.state === 'custom') console.log(o.replace ? '已指定替换现有底栏。' : '未经确认会保留当前自定义底栏。');
        }
      } else console.log('底栏配置保持不变。');
      console.log('撤销可先用 codex-pt uninstall 预览。');
      if (o.apply) {
        if (footer?.state === 'conflict') throw new Conflict('底栏存在冲突。仅安装独立命令请加 --no-statusline。');
        const replace = footer?.state === 'custom' && (o.replace || await approve('确认改用 Powertools 并保留底栏恢复入口？'));
        return await apply(root, files, replace ? 'replace' : footer?.state === 'available' ? 'enable' : 'command-only');
      }
    }
    console.log('仅预检，未写入。核对后使用 --apply。');
    return 0;
  } catch (error) {
    console.error(error instanceof Conflict ? error.message : '无法完成 Linux CLI 操作。请核对本机目录、权限和安装记录。');
    return error instanceof Conflict ? 3 : 4;
  }
}
