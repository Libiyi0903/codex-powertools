import legacy from './legacy-desktop.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
          ['connected', 'paused'].includes(state.phase)) return state;
    } catch { /* No live host. */ }
  }
  async function preference() {
    try {
      const value = await readFile(setting, 'utf8');
      return /^[a-f0-9-]{36}$/.test(value) ? value : null;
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
    const token = randomUUID();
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
  async function gate(run: string, token: string) {
    if (!token || await watcherToken(run) !== token) return 'stop';
    const current = await host();
    if (!current || current.run !== run) return 'stop';
    return current.phase === 'connected' && current.summary?.windows > 0 ? 'active' : 'wait';
  }
  async function report(run: string, token: string, phase: string) {
    const tmp = status + '.' + process.pid + '.tmp';
    await writeFile(tmp, JSON.stringify({ run, token, phase, heartbeat: Date.now(), pid: process.pid }));
    await rename(tmp, status);
  }
  async function inspect() {
    const value = await preference(), current = await host();
    const token = value === undefined ? current?.run : value;
    const state = JSON.parse(await read(status) || '{}');
    const live = !!token && !!current && state.token === token && state.run === current.run &&
      Math.abs(Date.now() - state.heartbeat) < 45_000;
    return { enabled: value !== null, watching: live, phase: live ? state.phase : null,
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
    console.log(host ? '已请求启动本项目的热更新监听。' : '已启用，下次 Powertools 连接时开始监听。');
  } else if (process.argv[2] === 'off') {
    await control.disable();
    console.log('已关闭本项目的后台热更新监听。');
  } else console.log(JSON.stringify(await control.inspect()));
}
