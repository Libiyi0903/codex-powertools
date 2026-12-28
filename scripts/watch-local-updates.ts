import legacy from './legacy-desktop.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { watchBranch } from './watch-branch.ts';
import { desktopStateDir, project, releases } from './local-release-store.ts';

export const localChecks = (root = project) => [
  [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'],
  ['--test', 'tests/unit/*.test.ts', 'tests/integration/*.test.ts', 'tests/integration/*.test.mjs'],
] as const;

export type CheckFailure = { check: 'tsc' | 'tests'; exitCode: number | null; failures: string[] };

// Both publishers run the same checks. Only persist compiler codes and
// repository-relative test locations, never the output of the test itself.
export async function runLocalCheck(root: string, args: readonly string[],
    output: 'inherit' | 'watch' | 'silent'): Promise<CheckFailure | undefined> {
  const tests = args[0] === '--test';
  const command = tests && output !== 'inherit' ? ['--test', '--test-reporter=tap', ...args.slice(1)] : args;
  const child = spawn(process.execPath, command, {
    cwd: root, windowsHide: true,
    stdio: output === 'inherit' ? 'inherit' : ['ignore', 'pipe', output === 'watch' ? 'inherit' : 'ignore'],
  });
  const failures = new Set<string>();
  if (child.stdout) {
    if (output === 'watch') child.stdout.pipe(process.stdout, { end: false });
    createInterface({ input: child.stdout }).on('line', line => {
      if (failures.size >= 8) return;
      const match = tests
        ? /^\s+location: ['"](?:.*\/)?(tests\/(?:unit|integration)\/[\w.-]+\.test\.(?:ts|mjs):\d+):\d+['"]/.exec(line.replace(/\\+/g, '/'))
        : /\berror (TS\d+):/.exec(line);
      if (match?.[1]) failures.add(match[1]);
    });
  }
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (exitCode !== 0) return { check: tests ? 'tests' : 'tsc', exitCode, failures: [...failures] };
}

// A failing check may be fixed without touching a watched plugin file.
export async function checkInputs(root = project) {
  const paths = ['package.json', 'tsconfig.json'];
  for (const folder of ['scripts', 'tests']) {
    for (const item of await readdir(join(root, folder), { recursive: true, withFileTypes: true })) {
      if (item.isFile() && /\.(ts|mjs|ps1|cmd)$/.test(item.name)) {
        paths.push(relative(root, join(item.parentPath, item.name)));
      }
    }
  }
  return JSON.stringify(await Promise.all(paths.sort().map(async path =>
    [path, (await stat(join(root, path))).mtimeMs])));
}

async function ubuntu(action: 'resume' | 'status') {
  try {
    await stat(join(project, '.runtime/ubuntu-dev/enabled.json'));
    return await (await import('./ubuntu-watch.ts')).ubuntuWatch(action);
  } catch { return undefined; }
}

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
    if (root === project) await ubuntu('resume');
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
  async function report(run: string, token: string, phase: string, failure?: CheckFailure) {
    // A Windows reader can briefly block replacement. Keep the last complete
    // heartbeat visible and never turn a status I/O error into a failed check.
    for (const delay of [0, 30, 60, 120]) {
      if (delay) await wait(delay);
      const tmp = status + '.' + randomUUID() + '.tmp';
      try {
        const row = { run, token, phase, heartbeat: Date.now(), pid: process.pid,
          failure: phase === 'check-failed' ? failure : undefined };
        await writeFile(tmp, JSON.stringify(row), { flag: 'wx' });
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
      ...(live && state.phase === 'check-failed' && state.failure ? { failure: state.failure as CheckFailure } : {}),
      source: (await releases(root).fingerprint()).slice(0, 10), release: current?.release, update: current?.update };
  }
  return { enable, start, host, gate, report, inspect, preference, disable: () => setPreference('off') };
}

async function watchCommand() {
  const control = watchControl();
  if (process.argv[2] === 'on') {
    await control.enable();
    const host = await control.host();
    if (host) await control.start(host.run);
    else await ubuntu('resume');
    console.log(host ? '已请求启动监听，仅在 biyi 分支自动热更新。' : '已启用，下次 Powertools 连接时仅在 biyi 分支自动热更新。');
  } else if (process.argv[2] === 'off') {
    await control.disable();
    console.log('已关闭本项目的后台热更新监听。');
  } else console.log(JSON.stringify({ ...await control.inspect(), ubuntu: await ubuntu('status') }));
}

if (import.meta.main) void watchCommand();
