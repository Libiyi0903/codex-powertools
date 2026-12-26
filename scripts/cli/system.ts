import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspectStatusline } from '../statusline/configure.ts';
import { currentRepository, inspect } from '../../src/adapters/git/git-command.ts';
import { ResetSources } from '../../src/adapters/reset-radar/radar-sources.ts';
import { localPath } from '../../src/backend/session/session-activity.ts';
import type { Installation } from './accounts.ts';
import { gitCapability, gitDescription, legacyBranch, localWorktree } from './git.ts';
import { count, plain, problem, ready, time } from './output.ts';

const desktopEntry = (root: string) => join(root, 'scripts', 'control-desktop-plugin.ps1');
const labels = { 'desktop-bundled': '桌面随附版', standalone: '独立版', npm: '独立 npm 版' };

export async function doctor(root: string, installation?: Installation) {
  const registered = await inspectStatusline(root);
  const windows = process.platform === 'win32';
  const mode = await gitCapability();
  const git = windows && mode === 'full' ? 'unverified' : mode;
  const registration = process.platform === 'linux' ? (await import('./linux-desktop.ts')).desktopRegistration() : undefined;
  const desktop = windows ? existsSync(desktopEntry(root)) : registration === 'installed';
  const data = {
    platform: process.platform, arch: process.arch, node: process.versions.node,
    runtime: Number(process.versions.node.split('.')[0]) >= 24 ? 'verified' : 'unsupported',
    cli: { state: installation ? 'unverified' : 'missing', kind: installation?.kind ?? null },
    desktop: desktop || registration === 'unknown' ? 'unverified' : windows || registration ? 'missing' : 'unsupported',
    git, statusline: registered.state,
  };
  return ready('environment', data, [
    '环境  ' + data.platform + ' ' + data.arch + '  Node.js ' + data.node + (data.runtime === 'verified' ? '（版本已验证）' : '（需 24 以上）'),
    'Codex CLI  ' + (installation ? labels[installation.kind] + '，协议未验证' : '未找到，请检查 PATH 或 POWERTOOLS_CLI_PATH'),
    '底栏  ' + registered.reason,
    '桌面  ' + (desktop ? '管理入口存在，客户端与挂载未验证' : windows ? '未找到管理入口' :
      registration === 'unknown' ? '无法确认用户菜单，请用 desktop status 复核' :
      registration ? '未登记原图标挂载入口，可用 desktop status 核对' : '当前平台暂不支持管理'),
    'Git  ' + (git === 'unverified' ? '已发现，仓库未验证' : gitDescription(git)),
  ]);
}

export async function gitStatus(signal: AbortSignal, cwd = process.cwd()) {
  try {
    signal.throwIfAborted();
    const mode = await gitCapability();
    if (mode === 'missing' || mode === 'unavailable') return problem('git', gitDescription(mode));
    if (mode === 'branch-only') {
      const info = await legacyBranch(cwd, signal).catch(() => undefined);
      if (!info) return problem('git', '当前 Git 功能受限，无法确认本地分支。');
      const head = plain(info.name), blocked = gitDescription(mode);
      return ready('git', { head, branches: null, blocked }, ['当前分支  ' + head + '（只读）'], blocked);
    }
    const tree = process.platform === 'linux' ? await localWorktree(cwd, signal) : undefined;
    const repo = tree !== null && await currentRepository(tree?.root ?? cwd, signal).catch(() => undefined);
    if (!repo || tree && (tree.root !== repo.root || tree.dir !== repo.dir || tree.common !== repo.common))
      return problem('git', '当前目录不在可读取的工作树中，请检查 Git 和工作目录。');
    const { head, branches, blocked } = await inspect(repo, signal);
    const rows = branches.map(b => ({ name: plain(b.name), occupied: !!b.occupied }));
    return ready('git', { head: plain(head), branches: rows, blocked: blocked ?? null },
      ['当前分支  ' + head + '（只读）', ...(blocked ? [blocked] : []),
        ...rows.map(b => (b.name === head ? '● ' : '  ') + b.name + (b.occupied ? '  其他工作树占用' : ''))]);
  } catch { return problem('git', '无法读取当前工作树。', 'failed'); }
}

export async function radar(signal: AbortSignal, request = fetch) {
  const source = new ResetSources(request, Date.now);
  try {
    const { latest, scheduled, watch } = await source.status(signal).catch(() => {
      signal.throwIfAborted();
      return source.forecast(signal);
    }).then(read => read.value);
    const pending = scheduled && (!scheduled.deadline || scheduled.deadline > Date.now()) ? scheduled : null;
    const active = watch && watch.expiresAt > Date.now() ? watch : null;
    const data = {
      latest: latest && { at: latest.at, kind: latest.kind, text: plain(latest.text), observed: latest.observed },
      scheduled: pending && { deadline: pending.deadline, text: plain(pending.text) },
      watch: active && { expiresAt: active.expiresAt, text: plain(active.text) },
    };
    return ready('radar', data, [
      '公共重置公告（个人额度请查 quota）',
      '最近  ' + (data.latest ? time(data.latest.at) + (data.latest.observed ? '  观测 ' : '  公告 ') + data.latest.text : '—'),
      '预告  ' + (data.scheduled ? time(data.scheduled.deadline) + '  ' + data.scheduled.text : '—'),
      '关注  ' + (data.watch?.text ?? '—'),
    ]);
  } catch { return problem('radar', '公共公告暂时不可用。', 'failed'); }
}

const phases = {
  connected: '已连接', partial: '部分客户端已连接', paused: '已暂停', starting: '正在启动', legacy: '旧版连接',
  protected: '插件服务不可用，保留客户端窗口', stopped: '插件已停止，保留客户端窗口',
  ordinary: '原厂窗口已打开，未挂载', detached: '已断开', inactive: '未运行', failed: '助手启动失败',
  'publish-required': '缺少可挂载的本地版本',
};
const integer = (v: unknown) => typeof v === 'number' && v >= 0 && Number.isSafeInteger(v) ? v : null;
const bool = (v: unknown) => typeof v === 'boolean' ? v : null;

export function desktopStatus(raw: string) {
  const row = JSON.parse(raw) as Record<string, unknown>;
  if (typeof row.phase !== 'string' || !Object.hasOwn(phases, row.phase)) throw new Error('Unknown desktop status');
  const phase = row.phase as keyof typeof phases;
  const data = {
    phase, instances: integer(row.instances), privatePipe: bool(row.privatePipe), assistantRunning: bool(row.assistantRunning),
    bound: integer(row.bound), quotaOnly: integer(row.quotaOnly), followRunning: bool(row.followRunning),
    contextVisible: integer(row.contextVisible), speedVisible: integer(row.speedVisible),
    release: typeof row.release === 'string' && /^[a-f0-9]{10}$/.test(row.release) ? row.release : null,
  };
  const lines = ['桌面  ' + phases[phase] + '  版本 ' + (data.release ?? '—'),
    '客户端实例 ' + count(data.instances) + '  自动挂载助手 ' + (data.followRunning === null ? '—' : data.followRunning ? '运行中' : '未运行')];
  if (data.bound !== null) lines.push('已绑定 ' + count(data.bound) + '  仅额度 ' + count(data.quotaOnly) +
    '  上下文可见 ' + count(data.contextVisible) + '  速度可见 ' + count(data.speedVisible));
  return ready('desktop', data, lines, phase === 'partial' ? '只显示已连接客户端的读数。' : undefined);
}

const actions = { status: 'Status', start: 'Start', pause: 'Pause', resume: 'Resume', stop: 'Stop' };
export function isAction(action: string): action is keyof typeof actions { return Object.hasOwn(actions, action); }

export async function desktop(root: string, action: keyof typeof actions) {
  if (process.platform === 'linux') {
    const linux = await import('./linux-desktop.ts');
    if (action === 'status') return linux.linuxDesktopStatus();
    return problem('desktop', linux.desktopRegistration() === 'not-installed'
      ? '未安装 Powertools 桌面组件，可使用 desktop status 只读检查。'
      : '请从 ChatGPT 原图标启动。此 Linux CLI 仅提供 desktop status 只读检查。');
  }
  const system = localPath(process.env.SystemRoot);
  const script = desktopEntry(root);
  if (process.platform !== 'win32' || !system || !existsSync(script))
    return problem('desktop', '需要 Windows 本机桌面管理入口。');
  const shell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await new Promise<{ code: number; out: string }>(resolve => {
    const child = execFile(shell, ['-NoProfile', '-NonInteractive', '-File', script, '-Action', actions[action]],
      { cwd: root, windowsHide: true, shell: false, timeout: 60_000, maxBuffer: 128 * 1024, encoding: 'utf8' },
      (err, out, stderr) => resolve({ code: err ? err.code === 2 || /SecurityException/.test(stderr) ? 2 : 1 : 0, out }));
    child.stdin?.end();
  });
  if (result.code === 2) return problem('desktop', '管理条件未满足，请检查本机脚本权限、原厂窗口和助手连接。');
  if (result.code) return problem('desktop', '未能确认操作结果，请检查桌面安装和连接状态。', 'failed');
  if (action === 'status') return desktopStatus(result.out);
  const messages = { start: '启动命令已完成，可用 desktop status 确认挂载。', pause: '已暂停，客户端保持打开。',
    resume: '已恢复插件。', stop: '已停止助手，客户端保持打开。下次完全启动时可重新连接。' };
  return ready('desktop', { action }, [messages[action]]);
}
