import legacy from './legacy-desktop.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { watchBranch } from './watch-branch.ts';
import { desktopStateDir, project, releases } from './local-release-store.ts';

// 监听默认随客户端连接开启，关闭状态只保存在本项目。
export function watchControl(root = project) {
  const runtime = join(root, '.runtime');
  const setting = join(runtime, 'watch.enabled');
  const status = join(runtime, 'watch.json');
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  async function host() {
    try {
      // An already-connected host keeps its mailbox until its next natural start.
      const current = await readFile(join(desktopStateDir(root), 'state.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return read(join(runtime, legacy.stateDirectory, 'state.json'));
      });
      const state = JSON.parse(current);
      if (typeof state.run === 'string' && Math.abs(Date.now() - state.heartbeat) < 45_000 &&
          (['connected', 'paused'].includes(state.phase) ||
            (state.phase === 'starting' && state.recovery?.result === 'retrying'))) return state;
    } catch { /* No live host. */ }
  }
  async function preference() {
    try {
      const value = await readFile(setting, 'utf8');
      return /^(?:biyi:)?[a-f0-9-]{36}$/.test(value) ? value : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  }
  // 没有设置时用本次宿主的运行标识，显式开启会换发标识，让旧监听退出。
  async function watcherToken(run: string) {
    const value = await preference();
    return value === undefined ? run : value;
  }
  async function setPreference(value: string) {
    await mkdir(runtime, { recursive: true });
    const temporary = setting + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, value, { flag: 'wx' });
    try {
      await rename(temporary, setting);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
  async function enable() {
    // Older, unrestricted watchers must treat the new opt-in as disabled.
    const token = 'biyi:' + randomUUID();
    await setPreference(token);
    return token;
  }
  async function start(run: string) {
    const token = await watcherToken(run);
    if (!token) return;
    const child = spawn(process.execPath, [join(root, 'scripts', 'publish-local-update.ts'), '--watch-connected', run, token],
      { cwd: root, windowsHide: true, detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  }
  async function gate(...connection: [] | [run: string, token: string]) {
    if (connection.length) {
      const [run, token] = connection;
      if (!token || await watcherToken(run) !== token) return 'stop';
      const current = await host();
      if (!current || current.run !== run) return 'stop';
      // A live transport retrying a failed worker can still accept a fix.
      // A normal startup, a paused host and a missing desktop cannot.
      const autoSuspended = current.phase === 'paused' && current.update === 'suspended' &&
        current.recovery?.waitingForFix === true;
      const retrying = (current.phase === 'starting' || autoSuspended) && current.recovery?.result === 'retrying' &&
        current.recovery.stage !== 'desktop';
      if (!retrying && (current.phase !== 'connected' || !(current.summary?.windows > 0))) return 'wait';
    }
    try {
      const selected = JSON.parse(await readFile(join(runtime, 'powertools', 'state.json'), 'utf8'));
      if (selected.active !== 'source' || selected.pending) return 'wait';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'wait';
    }
    return watchBranch(root) ? 'active' : 'branch-paused';
  }
  async function report(run: string, token: string, phase: string) {
    // A Windows reader can briefly block replacement. Keep the last complete
    // heartbeat visible and never turn a status I/O error into a failed check.
    for (const delay of [0, 30, 60, 120]) {
      if (delay) await wait(delay);
      const tmp = status + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify({ run, token, phase, heartbeat: Date.now(), pid: process.pid }), { flag: 'wx' });
        await rename(tmp, status);
        return true;
      } catch (error) {
        await unlink(tmp).catch(() => {});
        if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) break;
      }
    }
    return false;
  }
  async function inspect() {
    const value = await preference(), current = await host();
    const token = value === undefined ? current?.run : value;
    const state = JSON.parse(await read(status) || '{}');
    const live = !!token && !!current && state.token === token && state.run === current.run &&
      Math.abs(Date.now() - state.heartbeat) < 45_000;
    const branchAllowed = !!watchBranch(root);
    return { enabled: value !== null, branchAllowed, watching: live && branchAllowed && state.phase !== 'branch-paused' && await gate()==='active',
      phase: live ? state.phase : null,
      source: (await releases(root).fingerprint()).slice(0, 10), release: current?.release, update: current?.update };
  }
  return { enable, start, host, gate, report, inspect, disable: () => setPreference('off') };
}

if (import.meta.main) {
  const control = watchControl();
  if (process.argv[2] === 'on') {
    await control.enable();
    const host = await control.host();
    if (host) await control.start(host.run);
    console.log(host ? '已请求启动监听，仅在 biyi 分支自动热更新。' : '已启用，下次 Powertools 连接时仅在 biyi 分支自动热更新。');
  } else if (process.argv[2] === 'off') {
    await control.disable();
    console.log('已关闭本项目的后台热更新监听。');
  } else console.log(JSON.stringify(await control.inspect()));
}
