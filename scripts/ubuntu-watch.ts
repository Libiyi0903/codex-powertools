import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { isPhase, readDiagnostic } from './launchers/linux-diagnostics.ts';
import { IsolatedSource, project, releases, snapshot, WatchInterrupted } from './local-release-store.ts';
import { publisher } from './ubuntu-feed.ts';
import { watchBranch } from './watch-branch.ts';
import { checkInputs, localChecks, runLocalCheck, watchControl } from './watch-local-updates.ts';

const local = join(project, '.runtime/ubuntu-dev');
const share = 'D:\\Robot\\powertools-dev';
const setting = join(local, 'enabled.json'), status = join(local, 'status.json');
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function read(path: string) {
  try {
    const s = lstatSync(path);
    if (s.isFile() && s.nlink === 1 && s.size <= 2048) return JSON.parse(readFileSync(path, 'utf8'));
  } catch { /* Missing, incomplete or untrusted receipt. */ }
}
async function put(path: string, data: object) {
  const tmp = join(dirname(path), randomUUID() + '.tmp');
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  try { await rename(tmp, path); }
  finally { await unlink(tmp).catch(() => {}); }
}

// Guest reports are display-only. Never accept paths, commands, credentials
// or a publication decision from the shared directory.
export function guestStatus(dir: string, now = Date.now()) {
  const row = read(join(dir, 'ubuntu.json'));
  if (!row) return;
  const { session, source, phase, windows, mounted, feed, heartbeat } = row;
  if (typeof session !== 'string' || !uuid.test(session) || typeof source !== 'string' || !digest.test(source) ||
      !isPhase(phase) ||
      !['offline','paused','invalid','watching','rejected'].includes(feed) ||
      !Number.isInteger(windows) || !Number.isInteger(mounted) || windows > 1024 || mounted < 0 || windows < mounted ||
      !Number.isSafeInteger(heartbeat) || now - heartbeat > 15000 || now - heartbeat < -4000) return;
  const diagnostic = readDiagnostic(phase, row.diagnostic, heartbeat);
  return { session: session.slice(0, 8), source: source.slice(0, 10), phase, windows, mounted, feed,
    ...(diagnostic ? { diagnostic } : {}) };
}

async function run(root: string, args: readonly string[]) {
  const failure = await runLocalCheck(root, args, 'silent');
  if (failure) await put(join(root, '.runtime/ubuntu-dev/last-failure.json'),
    { at: Date.now(), ...failure }).catch(() => {});
  return !failure;
}

// This channel does not own Windows' ready/accepted pointers. Reuse a
// validated Windows build when possible, even if its host has since exited.
export function ubuntuChannel(root: string, sink: Pick<Awaited<ReturnType<typeof publisher>>, 'publish'>,
    owner: () => boolean, report: (phase: string, hash?: string) => void, check = run) {
  const control = watchControl(root), builds = releases(root);
  type Live = { data: Awaited<ReturnType<typeof snapshot>>; branch: string; preference?: string };
  let live: Live | null | undefined;
  let checked = '', failed = '', failedInputs = '', renewed = 0;
  function accepted(key: string) {
    const path = join(root, '.runtime/accepted');
    try {
      const s = lstatSync(path);
      return s.isFile() && s.nlink === 1 && s.size === key.length && readFileSync(path, 'utf8') === key;
    } catch { return false; }
  }
  async function pause(phase: string) {
    if (!owner()) return;
    if (live !== null || Date.now() - renewed >= 3000) {
      await sink.publish(null, owner);
      renewed = Date.now();
      live = null;
    }
    report(phase);
  }
  async function tick() {
    if (!owner()) return;
    const branch = watchBranch(root);
    if (!branch) return pause('branch-paused');
    const preference = await control.preference();
    if (preference === null || await control.gate() !== 'active') return pause('paused');
    const data = await snapshot(join(root, 'src')), hash = data.hash;
    const valid = () => owner() && watchBranch(root) === branch && !builds.rejectedSource(hash);
    async function stable() {
      return valid() && await control.preference() === preference && await control.gate() === 'active' &&
        await builds.fingerprint(true) === hash && valid();
    }
    // Keep the last accepted release available during Windows checks.
    // Avoid switching between short pause and full pointers on HGFS.
    // An unaccepted offer or a guest receipt cannot authorize renewal.
    async function keepAccepted(ready: ReturnType<typeof builds.candidate>) {
      if (!live || live.branch !== branch || live.preference !== preference) return false;
      const prior = live.data;
      if (prior.hash !== checked || !ready || !ready.key.startsWith(prior.hash + '-')) return false;
      const host = await control.host();
      if (host?.phase !== 'connected' || !(host.summary?.windows > 0 && host.summary?.counts?.bound > 0) ||
          host.release !== prior.hash.slice(0, 10)) return false;
      const eligible = () => valid() && ready.valid() && accepted(ready.key) && !builds.rejectedSource(prior.hash);
      if (await control.preference() !== preference || await control.gate() !== 'active' || !eligible()) return false;
      if (Date.now() - renewed >= 3000) {
        if (!await builds.resolve(ready.key) || !eligible()) return false;
        await sink.publish(prior, eligible);
        renewed = Date.now();
      }
      return true;
    }
    async function windowsBuild() {
      const windows = await control.inspect();
      // Both ready and accepted are exchanged under release.lock. A reader
      // can briefly see no candidate, or lose it while verifying the files.
      // Never renew or publish from an incomplete view of that exchange.
      for (const delay of [0, 40, 100, 160]) {
        if (delay) await wait(delay);
        const ready = builds.candidate();
        if (ready?.key.startsWith(hash + '-') && await builds.resolve(ready.key) && ready.valid()) return 'ready';
        if (!windows.watching) return 'local';
        if (windows.phase === 'check-failed') return 'check-failed';
        if (!live || !valid() || (windows.phase !== 'checking' && windows.phase !== 'watching')) break;
        if (await keepAccepted(ready)) return 'held';
        if (ready?.valid() && !ready.key.startsWith(hash + '-')) break;
      }
      return 'waiting-windows';
    }
    if (builds.rejectedSource(hash)) return pause('rejected');
    if (checked !== hash) {
      const result = await windowsBuild();
      if (result === 'held') return report('waiting-windows', checked);
      if (result === 'waiting-windows' || result === 'check-failed') return pause(result);
      if (result === 'local') {
        await pause('pending');
        const inputs = await checkInputs(root);
        if (failed === hash && failedInputs === inputs) return pause('check-failed');
        await wait(600);
        if (!await stable()) return;
        report('checking');
        for (const args of localChecks(root)) {
          const ok = await check(root, args);
          if (!await stable() || inputs !== await checkInputs(root)) return;
          if (!ok) {
            failed = hash;
            failedInputs = inputs;
            return pause('check-failed');
          }
        }
      }
      if (!await stable()) return pause('pending');
      checked = hash;
      failed = failedInputs = '';
    }
    if (!valid() || await control.preference() !== preference || await control.gate() !== 'active')
      return pause('paused');
    if (live?.data.hash !== hash || Date.now() - renewed >= 3000) {
      await sink.publish(data, valid);
      live = { data, branch, preference };
      renewed = Date.now();
    }
    report('watching', hash);
  }
  return async () => {
    try { await tick(); }
    catch (error) {
      live = undefined;
      const phase = error instanceof IsolatedSource ? 'isolated-source' :
        error instanceof WatchInterrupted ? 'paused' : 'watch-error';
      await pause(phase).catch(() => report(phase));
    }
  };
}

async function serve(id: string) {
  const owner = () => read(setting)?.id === id;
  if (!uuid.test(id) || !owner()) return;
  const sink = await publisher(local, share);
  if (read(setting)?.publicKey !== sink.publicKey) return;
  let phase = 'starting', source = '';
  const beat = async () => {
    if (owner()) await put(status, { id, phase, source, pid: process.pid, heartbeat: Date.now() });
  };
  const timer = setInterval(() => { void beat().catch(() => {}); }, 3000);
  try {
    const tick = ubuntuChannel(project, sink, owner, (mode, hash) => { phase = mode; source = hash ?? ''; });
    await beat();
    while (owner()) {
      const previous = phase;
      await tick();
      if (previous !== phase) await beat().catch(() => {});
      await wait(900);
    }
  } finally { clearInterval(timer); }
}

function inspect() {
  const config = read(setting), row = read(status);
  const enabled = uuid.test(config?.id);
  const live = enabled && row?.id === config.id && Math.abs(Date.now() - row.heartbeat) < 15000;
  const active = live && !!watchBranch(project) && row.phase === 'watching' && digest.test(row.source);
  return { enabled, watching: active, phase: live ? row.phase : null,
    published: active ? row.source.slice(0, 10) : undefined, guest: guestStatus(share) ?? null };
}

export async function ubuntuWatch(action: string) {
  if (process.platform !== 'win32') throw new Error('Windows only');
  if (action === 'status') return inspect();
  if (action === 'off') {
    if (read(setting)) {
      await put(setting, { disabled: true });
      await (await publisher(local, share)).publish(null, () => true);
    }
    return inspect();
  }
  if (!['on', 'resume'].includes(action)) throw new Error('Unknown action');
  if (action === 'resume' && !inspect().enabled) return;
  const phase = inspect().phase;
  if (phase && !(action === 'on' && ['watch-error','check-failed'].includes(phase))) return inspect();
  if (action === 'on' && !watchBranch(project)) throw new Error('Expected biyi');
  if (relative(realpathSync.native(dirname(share)), dirname(share))) throw new Error('Invalid share');
  await mkdir(local, { recursive: true, mode: 0o700 });
  await mkdir(share, { recursive: true });
  const { publicKey } = await publisher(local, share);
  const id = randomUUID();
  await put(setting, { id, publicKey });
  const child = spawn(process.execPath, [join(project, 'scripts/ubuntu-watch.ts'), '--serve', id],
    { cwd: project, windowsHide: true, stdio: 'ignore', detached: true });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await wait(100);
    if (inspect().phase) return inspect();
  }
  throw new Error('No Ubuntu watcher heartbeat');
}

if (import.meta.main) {
  try {
    const [, , action = 'status', id = ''] = process.argv;
    if (action === '--serve') await serve(id);
    else console.log(JSON.stringify(await ubuntuWatch(action)));
  } catch {
    console.error('Ubuntu 热更新未启动。请核对 biyi 分支、共享目录和本地签名配置。');
    process.exitCode = 1;
  }
}
