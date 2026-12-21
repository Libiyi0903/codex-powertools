import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { project, releases } from './releases.ts';

// Opt-in applies to this checkout. A background watcher belongs to one P5 run.
export function watchControl(root = project) {
  const runtime = join(root, '.runtime');
  const enabled = join(runtime, 'watch.enabled');
  const status = join(runtime, 'watch.json');
  const read = (path: string) => readFile(path, 'utf8').catch(() => '');
  async function host() {
    try {
      const state = JSON.parse(await read(join(runtime, 'p5', 'state.json')));
      if (typeof state.run === 'string' && Math.abs(Date.now() - state.heartbeat) < 45_000 &&
          ['connected', 'paused'].includes(state.phase)) return state;
    } catch { /* No live host. */ }
  }
  async function enable() {
    await mkdir(runtime, { recursive: true });
    const token = randomUUID();
    await writeFile(enabled, token);
    return token;
  }
  async function start(run: string) {
    const token = await read(enabled);
    if (!/^[a-f0-9-]{36}$/.test(token)) return;
    const child = spawn(process.execPath, [join(root, 'scripts', 'update.ts'), '--watch-connected', run, token],
      { cwd: root, windowsHide: true, detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  }
  async function gate(run: string, token: string) {
    if (!token || await read(enabled) !== token) return 'stop';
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
    const token = await read(enabled), current = await host();
    const state = JSON.parse(await read(status) || '{}');
    const live = !!token && !!current && state.token === token && state.run === current.run &&
      Math.abs(Date.now() - state.heartbeat) < 45_000;
    return { enabled: !!token, watching: live, phase: live ? state.phase : null,
      source: (await releases(root).fingerprint()).slice(0, 10), release: current?.release, update: current?.update };
  }
  return { enable, start, host, gate, report, inspect, disable: () => unlink(enabled).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }) };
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
