import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { watchBranch } from './watch-branch.ts';

export const project = fileURLToPath(new URL('../../../', import.meta.url));

export function desktopStateDir(root: string) {
  return join(root, '.runtime', 'desktop-host');
}

const releasePattern = /^[a-f0-9]{64}-[a-f0-9]{8}$/;

const workerEntry = 'bootstrap/desktop-plugin-worker.ts';
const runtimeDirectories = new Set(['adapters', 'backend', 'bootstrap', 'contracts', 'frontend']);
const safeSegment = /^[a-z0-9-]+$/i;
const runtimeFile = /^[a-z0-9-]+\.(ts|css|html)$/i;

// Older hosts don't pass the project path to their worker. Accept only the
// layout produced by publish(), never a directory supplied by a page.
export function workerProject(entry: string) {
  const url = new URL(entry);
  if (url.protocol !== 'file:' || url.search || url.hash) return;
  const path = fileURLToPath(url);
  const release = dirname(dirname(path)), runtime = dirname(release);
  if (basename(runtime) === '.runtime' && releasePattern.test(basename(release)) &&
      path === join(release, workerEntry)) return dirname(runtime);
}

async function runtimeNames(dir: string, strict: boolean) {
  const names: string[] = [];
  async function collect(relative: string) {
    const current = join(dir, relative);
    for (const item of await readdir(current, { withFileTypes: true })) {
      const next = relative ? relative + '/' + item.name : item.name;
      if (!relative && !runtimeDirectories.has(item.name)) {
        if (strict) throw new Error('Unexpected release entry');
        continue;
      }
      if (item.isDirectory() && safeSegment.test(item.name)) {
        await collect(next);
      } else if (relative && item.isFile() && runtimeFile.test(item.name) &&
          (item.name.endsWith('.ts') || next.startsWith('frontend/'))) {
        names.push(next);
      } else {
        throw new Error('Unexpected runtime file');
      }
    }
  }
  await collect('');
  return names.sort();
}

async function snapshot(dir: string, strict = false) {
  const entry = workerEntry;
  const files = new Map<string, Buffer>();
  const hash = createHash('sha256');
  const names = await runtimeNames(dir, strict);
  if (!names.includes(entry)) throw new Error('Missing entry point');
  for (const name of names) {
    const bytes = await readFile(join(dir, name));
    files.set(name, bytes);
    hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return { files, hash: hash.digest('hex'), entry };
}

export class WatchInterrupted extends Error {}

type Pointer = 'ready' | 'accepted' | 'rejected';
type Receipt = { name: string; value: string };

export function releases(root = project) {
  const source = join(root, 'src');
  const output = join(root, '.runtime');
  const lock = join(output, 'release.lock');
  const busy = () => !!lstatSync(lock, { throwIfNoEntry: false });
  function read(name: string) {
    try { return readFileSync(join(output, name), 'utf8').trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  // Only serialize the pointer exchange, never validation, worker startup or
  // checkout. Readers ignore provisional pointers while rollback is possible.
  async function exchange(name: Pointer, value: string, verify: (prior: string | null) => Promise<void>,
      receipt?: (prior: string | null) => Receipt | undefined) {
    const target = join(output, name);
    const temp = join(output, randomUUID() + '.tmp');
    await writeFile(temp, value, { flag: 'wx' });
    let owned = false, provisional = false, staged: string | undefined;
    try {
      for (let i = 0; ; i++) {
        try { await mkdir(lock); owned = true; break; }
        catch (error) {
          if (i >= 50 || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          await wait(20);
        }
      }
      const prior = read(name);
      await verify(prior);
      const companion = receipt?.(prior);
      if (companion) {
        staged = temp + '.receipt';
        await writeFile(staged, companion.value, { flag: 'wx' });
      }
      await rename(temp, target);
      provisional = true;
      try {
        await verify(prior);
        // The receipt is bound to this exact transition. Keep readers out
        // until both files agree, restoring the old pointer on any error.
        if (companion && staged) {
          if (read(name) !== value) throw new WatchInterrupted();
          renameSync(staged, join(output, companion.name));
        }
        provisional = false;
      } catch (error) {
        // A switch can land inside the rename itself. Never undo another writer.
        if (read(name) === value) {
          if (prior === null) await unlink(target);
          else {
            await writeFile(temp, prior, { flag: 'wx' });
            await rename(temp, target);
          }
        }
        provisional = false;
        throw error;
      }
    } finally {
      await unlink(temp).catch(() => {});
      if (staged) await unlink(staged).catch(() => {});
      // If even restoring the pointer failed, do not expose it to readers.
      if (owned && !provisional) await rmdir(lock);
    }
  }

  async function resolve(key: string) {
    if (!releasePattern.test(key)) return null;
    const dir = join(output, key);
    try {
      if (!(await lstat(dir)).isDirectory()) return null;
      const { hash, entry } = await snapshot(dir, true);
      return hash === key.slice(0, 64) ? pathToFileURL(join(dir, entry)) : null;
    } catch { return null; }
  }

  const hashOf = (key: string) => key.slice(0, 64);
  const quarantine = (key: string) => hashOf(key) + '.failed';
  function isQuarantined(hash: string) {
    return /^[a-f0-9]{64}$/.test(hash) && read(quarantine(hash)) !== null;
  }
  function blocked(key: string, manual: boolean) {
    if (read('rejected') === key) return true;
    const failed = read(quarantine(key));
    // An intentional manual publication has a new ID. A watcher restart
    // must not retry the same bytes under a different random suffix.
    return failed !== null && (!manual || failed === key);
  }

  function previousFor(key: string) {
    const pair = read('rollback-pair');
    const [current, previous] = pair?.split('\n') ?? [];
    if (current !== key || !previous || !releasePattern.test(previous) ||
        pair !== key + '\n' + previous || hashOf(previous) === hashOf(key)) return;
    return previous;
  }

  async function restorePrevious(failed: string, allowed: () => boolean) {
    if (!releasePattern.test(failed) || busy() || read('accepted') !== failed) return false;
    const previous = previousFor(failed);
    if (!previous) return false;
    const ready = read('ready');
    const valid = () => allowed() && read('ready') === ready && previousFor(failed) === previous &&
      !blocked(previous, read(previous + '.manual') === previous);
    if (!valid()) return false;
    const entries = await Promise.all([resolve(failed), resolve(previous)]);
    if (!entries.every(entry => entry && existsSync(new URL('../adapters/desktop/worker-pipe-client.ts', entry)))) {
      return false;
    }
    // Leave ready/rejected intact. An unrelated newer request will go
    // through the usual branch and mount checks after the host recovers.
    await exchange('accepted', previous, async prior => {
      if (prior !== failed || !valid()) throw new WatchInterrupted();
    }, () => ({ name: quarantine(failed), value: failed }));
    return true;
  }

  function readCandidate() {
    if (busy()) return null;
    const raw = read('ready');
    if (!raw) return null;
    const key = raw.replace(/^biyi:/, '');
    if (!releasePattern.test(key)) return null;
    // Old hosts only parse a bare ID. Only a matching explicit manual
    // publication may bypass the branch gate; unlabelled legacy IDs cannot.
    const manual = raw === key && read(key + '.manual') === key;
    if (blocked(key, manual)) return null;
    const branch = manual ? null : watchBranch(root);
    if (!manual && !branch) return null;
    const current = () => read('ready') === raw &&
      (manual ? read(key + '.manual') === key : watchBranch(root) === branch);
    function valid() {
      try { return !busy() && !blocked(key, manual) && current(); }
      catch { return false; }
    }
    async function finish(name: 'accepted' | 'rejected') {
      await exchange(name, key, async () => {
        if (!current() || (name === 'accepted' && blocked(key, manual))) throw new WatchInterrupted();
      }, prior => {
        if (name !== 'accepted' || !prior || !releasePattern.test(prior) || prior === key) return;
        // A repeated manual publish gives identical bytes a new ID. Rolling
        // back to those same bytes would immediately repeat the crash.
        const fallback = hashOf(prior) === hashOf(key) ? previousFor(prior) : prior;
        if (fallback) return { name: 'rollback-pair', value: key + '\n' + fallback };
      });
    }
    return { key, valid, accept: () => finish('accepted'), reject: () => finish('rejected') };
  }
  function candidate() {
    // A busy or unreadable mailbox must not bring down a healthy worker.
    try { return readCandidate(); } catch { return null; }
  }
  function requireCandidate(key: string) {
    const next = candidate();
    if (next?.key !== key) throw new WatchInterrupted();
    return next;
  }

  return {
    resolve, candidate, isQuarantined, restorePrevious,
    async skipAutomaticPublish(hash: string) {
      if (isQuarantined(hash)) return true;
      const key = candidate()?.key;
      return !!key && hashOf(key) === hash && !!await resolve(key);
    },
    request: async () => candidate()?.key ?? null,
    accept: async (key: string) => requireCandidate(key).accept(),
    reject: async (key: string) => requireCandidate(key).reject(),
    fingerprint: async () => (await snapshot(source)).hash,
    async publish(expected: string, beforeReady?: () => Promise<void>) {
      if (beforeReady && isQuarantined(expected)) throw new WatchInterrupted();
      const branch = beforeReady && watchBranch(root);
      const previous = beforeReady && read('ready');
      const { files, hash } = await snapshot(source);
      if (hash !== expected) throw new Error('Source changed during validation');
      const key = hash + '-' + randomUUID().slice(0, 8);
      await mkdir(output, { recursive: true });
      const dir = join(output, key);
      const marker = join(output, key + '.manual');
      await mkdir(dir);
      try {
        for (const [name, bytes] of files) {
          const target = join(dir, name);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, bytes, { flag: 'wx' });
        }
        if (!beforeReady) await writeFile(marker, key, { flag: 'wx' });
        await exchange('ready', beforeReady ? 'biyi:' + key : key, async prior => {
          if (!beforeReady) return;
          await beforeReady();
          if (previous !== prior || !branch || watchBranch(root) !== branch || isQuarantined(hash)) {
            throw new WatchInterrupted();
          }
        });
      } catch (error) {
        // Only this call's newly created, unpublished directory is disposable.
        if (read('ready')?.endsWith(key)) throw error;
        await unlink(marker).catch(() => {});
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return key;
    },
    async initial(requirePipe = false) {
      for (let i = 0; busy() && i < 50; i++) await wait(20);
      if (busy()) throw new Error('Local publication in progress');
      const accepted = read('accepted');
      for (const name of ['accepted', 'ready'] as const) {
        const pending = name === 'ready' ? candidate() : null;
        const key = name === 'accepted' ? accepted : pending?.key;
        if (!key) continue;
        const entry = await resolve(key);
        if (!entry || (requirePipe && !existsSync(new URL('../adapters/desktop/worker-pipe-client.ts', entry)))) continue;
        if (pending ? !pending.valid() : busy() || read('accepted') !== key) continue;
        return { entry, request: key, pending };
      }
      if (requirePipe || read('ready')) throw new Error('Publish a compatible build before using the private launcher');
      return { entry: pathToFileURL(join(source, workerEntry)), request: null, pending: null };
    },
  };
}
