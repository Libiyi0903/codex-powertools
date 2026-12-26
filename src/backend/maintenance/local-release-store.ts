import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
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

export class IsolatedSource extends Error {
  constructor() { super('Test instrumentation requires an isolated desktop driver'); }
}

// Desktop tests drive a disposable profile from tests/, outside the watched
// payload. Also recognise older, unlabelled drivers by their capabilities.
// The worker entry wires adapters together; only adapters issue desktop RPCs.
export function checkRuntime(name: string, bytes: Buffer) {
  const text = bytes.toString('utf8');
  if (/(?:\/\/|\/\*|<!--)\s*(?:@powertools-isolated-only\b|BEGIN\b[^\r\n]*\bQA\b)/i.test(text) ||
      (name === workerEntry && (/\brpc\s*(?:<|\()/.test(text) ||
        (/['"](?:node:)?fs(?:\/promises)?['"]/.test(text) && /\b(?:append|write)File(?:Sync)?\b/.test(text)))) ||
      /\b(?:from|import\s*\(?)\s*['"](?:node:test\b|(?:\.\.?\/)+(?:tests|output)\/)/.test(text) ||
      /\b(?:Page\.(?:captureScreenshot|startScreencast|close)|Target\.(?:createTarget|closeTarget)|Browser\.close)\b/.test(text) ||
      /\b(?:window\s*\.\s*close|openInNewWindow)\s*\(/.test(text)) throw new IsolatedSource();
}

export async function snapshot(dir: string, strict = false, check = true) {
  const entry = workerEntry;
  const files = new Map<string, Buffer>();
  const hash = createHash('sha256');
  const names = await runtimeNames(dir, strict);
  if (!names.includes(entry)) throw new Error('Missing entry point');
  for (const name of names) {
    const bytes = await readFile(join(dir, name));
    if (check) checkRuntime(name, bytes);
    files.set(name, bytes);
    hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return { files, hash: hash.digest('hex'), entry };
}

export class WatchInterrupted extends Error {}

type Pointer = 'ready' | 'accepted' | 'rejected' | 'previous' | 'rollback-pair' | `${string}.failed`;
type Receipt = readonly [Pointer, string];

function sameSource(key: string | null, other: string) {
  return !!key && releasePattern.test(key) && key.slice(0, 64) === other.slice(0, 64);
}

function supportsPipe(entry: URL) {
  return existsSync(new URL('../adapters/desktop/worker-pipe-client.ts', entry));
}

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

  async function put(name: Pointer, value: string) {
    const temp = join(output, randomUUID() + '.tmp');
    await writeFile(temp, value, { flag: 'wx' });
    try { await rename(temp, join(output, name)); }
    finally { await unlink(temp).catch(() => {}); }
  }

  // Only serialize pointer changes, never validation, worker startup or checkout.
  // Readers ignore provisional pointers until all receipts have been verified.
  async function exchange(name: Pointer, value: string, verify: (prior: string | null) => Promise<void>,
      receipts: Receipt[] = []) {
    const undo: { name: Pointer; value: string; prior: string | null }[] = [];
    let owned = false;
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
      for (const [side, next] of receipts) {
        const before = read(side);
        await put(side, next);
        undo.push({ name: side, value: next, prior: before });
      }
      await put(name, value);
      undo.push({ name, value, prior });
      await verify(prior);
      if (undo.some(item => read(item.name) !== item.value)) throw new WatchInterrupted();
      undo.length = 0;
    } finally {
      // A switch can land inside the rename itself. Never undo another writer.
      for (const item of undo.reverse()) {
        if (read(item.name) !== item.value) continue;
        if (item.prior === null) await unlink(join(output, item.name));
        else await put(item.name, item.prior);
      }
      // If even restoring the pointer failed, do not expose it to readers.
      if (owned) await rmdir(lock);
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
  const quarantine = (key: string): Pointer => `${hashOf(key)}.failed`;
  function isQuarantined(hash: string) {
    return /^[a-f0-9]{64}$/.test(hash) && read(quarantine(hash)) !== null;
  }
  function rejectedSource(hash: string) {
    return sameSource(read('rejected'), hash) || isQuarantined(hash);
  }
  // A manual retry must have a new release ID. The watcher cannot retry
  // identical bytes, even after a later rejection overwrites "rejected".
  function blocked(key: string, manual = read(key + '.manual') === key) {
    // A failed handover rejects that attempt, not a working acceptance of
    // the same bytes. A post-acceptance crash is quarantined separately.
    const failure = read(quarantine(key));
    return read('rejected') === key || (failure !== null && (!manual || failure === key));
  }

  // Support either legacy receipt on its own. Once both exist, never apply
  // a stale or malformed pair to a different accepted release.
  function previousFor(key: string) {
    const pair = read('rollback-pair'), previous = read('previous');
    const fallback = previous ?? pair?.split('\n')[1];
    if (!fallback || !releasePattern.test(fallback) || sameSource(fallback, key)) return;
    if (pair !== null && pair !== key + '\n' + fallback) return;
    return fallback;
  }

  async function restorePrevious(failed: string, allowed: () => boolean) {
    if (!releasePattern.test(failed) || busy() || read('accepted') !== failed) return false;
    const previous = previousFor(failed), ready = read('ready');
    if (!previous) return false;
    const valid = () => allowed() && read('ready') === ready &&
      previousFor(failed) === previous && !blocked(previous);
    if (!valid()) return false;
    const entries = await Promise.all([resolve(failed), resolve(previous)]);
    if (!entries.every(entry => entry && supportsPipe(entry))) return false;
    // A newer queued request keeps its own rejection state. Record the
    // failure by hash regardless, so it survives subsequent handovers.
    const receipts: Receipt[] = [[quarantine(failed), failed]];
    if (ready?.replace(/^biyi:/, '') === failed) receipts.push(['rejected', failed]);
    try {
      await exchange('accepted', previous, async prior => {
        if (prior !== failed || !valid()) throw new WatchInterrupted();
      }, receipts);
      return true;
    } catch (error) {
      if (error instanceof WatchInterrupted) return false;
      throw error;
    }
  }

  function readCandidate(failed?: string) {
    if (busy()) return null;
    const raw = read('ready');
    if (!raw) return null;
    const key = raw.replace(/^biyi:/, '');
    if (!releasePattern.test(key)) return null;
    // Old hosts only parse a bare ID. Only a matching explicit manual
    // publication may bypass the branch gate; unlabelled legacy IDs cannot.
    const manual = raw === key && read(key + '.manual') === key;
    const rejected = () => manual ? blocked(key, true) :
      rejectedSource(hashOf(key)) || sameSource(failed ?? null, key);
    if (rejected()) return null;
    const branch = manual ? null : watchBranch(root);
    if (!manual && !branch) return null;
    const current = () => read('ready') === raw &&
      (manual ? read(key + '.manual') === key : watchBranch(root) === branch);
    function valid() {
      try { return !busy() && !rejected() && current(); }
      catch { return false; }
    }
    async function finish(name: 'accepted' | 'rejected') {
      const accepted = read('accepted');
      const receipts: Receipt[] = [];
      if (name === 'accepted') {
        if (!await resolve(key)) throw new WatchInterrupted();
        if (failed) {
          // A repair can arrive before the first build ever had a healthy
          // predecessor. Never turn a known failure into a new fallback.
          if (!releasePattern.test(failed) || accepted !== failed) throw new WatchInterrupted();
          receipts.push(['rejected', failed], [quarantine(failed), failed]);
        }
        if (accepted && releasePattern.test(accepted) && accepted !== key) {
          const fallback = failed || sameSource(accepted, key) ? previousFor(accepted) : accepted;
          if (fallback && !sameSource(fallback, key) && !blocked(fallback)) {
            const old = await resolve(fallback);
            if (old && supportsPipe(old)) {
              receipts.push(['previous', fallback], ['rollback-pair', key + '\n' + fallback]);
            }
          }
        }
      }
      await exchange(name, key, async prior => {
        if (!current() || (name === 'accepted' && (prior !== accepted || rejected()))) throw new WatchInterrupted();
      }, receipts);
    }
    return { key, valid, accept: () => finish('accepted'), reject: () => finish('rejected') };
  }
  function candidate(failed?: string) {
    // A busy or unreadable mailbox must not bring down a healthy worker.
    try { return readCandidate(failed); } catch { return null; }
  }
  function requireCandidate(key: string) {
    const next = candidate();
    if (next?.key !== key) throw new WatchInterrupted();
    return next;
  }

  return {
    resolve, candidate, isQuarantined, restorePrevious, rejectedSource,
    rollback: (failedKey: string) => restorePrevious(failedKey, () => true),
    async skipAutomaticPublish(hash: string) {
      if (rejectedSource(hash)) return true;
      const key = candidate()?.key;
      return !!key && hashOf(key) === hash && !!await resolve(key);
    },
    request: async () => candidate()?.key ?? null,
    accept: async (key: string) => requireCandidate(key).accept(),
    reject: async (key: string) => requireCandidate(key).reject(),
    fingerprint: async (check = false) => (await snapshot(source, false, check)).hash,
    async publish(expected: string, beforeReady?: () => Promise<void>) {
      const branch = beforeReady && watchBranch(root);
      const previous = beforeReady && read('ready');
      const { files, hash } = await snapshot(source);
      if (hash !== expected) throw new Error('Source changed during validation');
      if (beforeReady && rejectedSource(hash)) throw new WatchInterrupted();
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
          if (previous !== prior || !branch || watchBranch(root) !== branch || rejectedSource(hash)) throw new WatchInterrupted();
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
    async initial(requirePipe = false, skipAcceptedKey?: string) {
      for (let i = 0; busy() && i < 50; i++) await wait(20);
      if (busy()) throw new Error('Local publication in progress');
      const accepted = read('accepted');
      const preferReady = !!accepted && releasePattern.test(accepted) && accepted === skipAcceptedKey;
      const order = preferReady ? ['ready', 'accepted'] : ['accepted', 'ready'];
      if (requirePipe) order.push('previous');
      for (const name of order) {
        const pending = name === 'ready' ? candidate(preferReady ? skipAcceptedKey : undefined) : null;
        const key = name === 'ready' ? pending?.key : read(name);
        if (!key || !releasePattern.test(key) || blocked(key) || (pending && accepted === key)) continue;
        const entry = await resolve(key);
        if (!entry || (requirePipe && !supportsPipe(entry))) continue;
        if (pending ? !pending.valid() : busy() || read('accepted') !== accepted ||
            read(name) !== key || blocked(key)) continue;
        return { entry, request: key, pending };
      }
      if (requirePipe || read('ready')) throw new Error('Publish a compatible build before using the private launcher');
      await snapshot(source);
      return { entry: pathToFileURL(join(source, workerEntry)), request: null, pending: null };
    },
  };
}
