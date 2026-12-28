import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkRuntime, snapshot } from '../../src/backend/maintenance/local-release-store.ts';
import { linuxLocalPath } from '../cli/linux-paths.ts';

type Status = 'offline' | 'paused' | 'watching' | 'invalid' | 'rejected';
type Feed = {
  schema: 1; branch: 'biyi'; generation: number; issuedAt: number;
  source: string; payload: string; signature: string;
};
type Ledger = { host: string; seen: Feed; accepted: Feed | null; rejected: string | null };
type Release = { entry: URL; hash: string };
const digest = /^[a-f0-9]{64}$/;
const limit = 16 * 1024 * 1024;
const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const offline = new Error('Unavailable feed');
const replaced = new Error('Update file replaced between stat and open');

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid update');
}

function base64(text: string) {
  requireValid(typeof text === 'string');
  const data = Buffer.from(text, 'base64');
  requireValid(data.toString('base64') === text);
  return data;
}

function signed(feed: Feed, key: KeyObject) {
  const { schema, branch, generation, issuedAt, source, payload, signature } = feed;
  requireValid(schema === 1 && branch === 'biyi' && Number.isSafeInteger(generation) && generation > 0 &&
    Number.isSafeInteger(issuedAt) && issuedAt > 0 && typeof source === 'string' && typeof payload === 'string' &&
    ((!source && !payload) || (digest.test(source) && digest.test(payload))));
  const bytes = Buffer.from(JSON.stringify([1, 'biyi', generation, issuedAt, source, payload]));
  requireValid(verify(null, bytes, key, base64(signature)));
  return { schema, branch, generation, issuedAt, source, payload, signature };
}

function live(bytes: Buffer, key: KeyObject) {
  const feed = signed(JSON.parse(bytes.toString('utf8')), key);
  requireValid(bytes.equals(Buffer.from(JSON.stringify(feed))));
  const age = Date.now() - feed.issuedAt;
  requireValid(age >= -4000);
  if (age > 15_000) throw offline;
  return feed;
}

function same(a: Feed, b: Feed) {
  return a.generation === b.generation && a.source === b.source && a.payload === b.payload;
}

// File IDs can exceed Number.MAX_SAFE_INTEGER. Distinct replacements of a
// same-size pointer must not compare equal after rounding.
function safeFile(s: BigIntStats, max: number) {
  requireValid(s.isFile() && s.nlink === 1n && s.size > 0 && s.size <= max);
}

function sameFile(before: BigIntStats, opened: BigIntStats) {
  if (before.dev !== opened.dev || before.ino !== opened.ino || before.size !== opened.size) throw replaced;
}

function privateItem(s: Stats | BigIntStats) {
  if (process.platform === 'linux') requireValid(Number(s.uid) === process.getuid!() && !(Number(s.mode) & 0o077));
}

function privateDir(path: string) {
  const s = lstatSync(path);
  requireValid(s.isDirectory() && realpathSync.native(path) === path);
  privateItem(s);
}

function separate(a: string, b: string) {
  const part = relative(a, b);
  return isAbsolute(part) || part === '..' || part.startsWith('..' + sep);
}

// Both pointers are tiny. Limit the actual read, even if a replacement
// races the size check. Never follow a link or open a FIFO for a blocking read.
function pointer(path: string, local = false) {
  const before = lstatSync(path, { bigint: true });
  safeFile(before, 4096);
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd, { bigint: true });
    safeFile(info, 4096);
    if (local) privateItem(info);
    sameFile(before, info);
    const data = Buffer.alloc(Number(info.size));
    requireValid(readSync(fd, data) === data.length && fstatSync(fd, { bigint: true }).size === info.size);
    return data;
  } finally { closeSync(fd); }
}

// The publisher atomically replaces feed.json on changes and lease renewals.
// Only retry a stat/open race once, after closing the original descriptor.
// Private ledgers and immutable payloads must not change under a reader.
function sharedPointer(path: string) {
  try { return pointer(path); }
  catch (err) {
    if (err !== replaced) throw err;
    return pointer(path);
  }
}

// The share is untrusted. Bound reads even if a file grows after stat, and
// only use the bytes obtained from the original regular file descriptor.
async function shared(share: string, name: string, max: number) {
  requireValid(isAbsolute(share) && await realpath(share) === share);
  const path = join(share, name);
  const before = await lstat(path, { bigint: true });
  safeFile(before, max);
  const handle = await open(path, flags);
  try {
    const info = await handle.stat({ bigint: true });
    safeFile(info, max);
    sameFile(before, info);
    const data = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      requireValid(bytesRead > 0);
      offset += bytesRead;
    }
    const end = await handle.stat({ bigint: true });
    requireValid(end.size === info.size && end.mtimeNs === info.mtimeNs);
    return data;
  } finally { await handle.close(); }
}

function unpack(bytes: Buffer, feed: Feed) {
  requireValid(hash(bytes) === feed.payload);
  const { files } = JSON.parse(bytes.toString('utf8'));
  requireValid(Array.isArray(files) && files.length <= 2048 && bytes.equals(Buffer.from(JSON.stringify({ files }))));
  const result = new Map<string, Buffer>();
  const seen = new Set<string>();
  let previous = '';
  for (const pair of files) {
    requireValid(Array.isArray(pair) && pair.length === 2);
    const [name, raw] = pair;
    requireValid(typeof name === 'string' && name.length <= 256 && name > previous && !seen.has(name.toLowerCase()) &&
      /^(adapters|backend|bootstrap|contracts|frontend)\/(?:[a-zA-Z0-9-]+\/)*[a-zA-Z0-9-]+\.(ts|css|html)$/.test(name) &&
      (name.startsWith('frontend/') || name.endsWith('.ts')));
    const data = base64(raw);
    checkRuntime(name, data);
    result.set(name, data);
    previous = name;
    seen.add(name.toLowerCase());
  }
  requireValid(result.has('bootstrap/desktop-plugin-worker.ts') && result.has('adapters/desktop/worker-pipe-client.ts'));
  return result;
}

// Snapshot also checks the isolated-only guard and computes the same source
// hash as the Windows publisher. Reject hard links before reading any content.
async function inspect(dir: string, feed: Feed) {
  privateDir(dir);
  let total = 0, entries = 0;
  const stamps = new Map<string, string>();
  function stamp(path: string) {
    const s = lstatSync(path, { bigint: true });
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.mode, s.nlink].join(':');
  }
  async function visit(folder: string) {
    stamps.set(folder, stamp(folder));
    for (const item of await readdir(folder)) {
      requireValid(++entries <= 4096);
      const file = join(folder, item);
      const s = await lstat(file);
      privateItem(s);
      if (s.isDirectory()) await visit(file);
      else {
        requireValid(s.isFile() && s.nlink === 1 && (total += s.size) <= limit);
        stamps.set(file, stamp(file));
      }
    }
  }
  await visit(dir);
  const result = await snapshot(dir, true);
  requireValid(result.hash === feed.source && result.files.has('adapters/desktop/worker-pipe-client.ts'));
  const unchanged = () => {
    for (const [path, value] of stamps) requireValid(value === stamp(path));
  };
  unchanged();
  return { release: { entry: pathToFileURL(join(dir, result.entry)), hash: result.hash }, unchanged };
}

async function stage(root: string, feed: Feed, data: Buffer) {
  const files = unpack(data, feed);
  const target = join(root, feed.source);
  if (!lstatSync(target, { throwIfNoEntry: false })) {
    const tmp = await mkdtemp(join(root, '.candidate-'));
    try {
      for (const [name, content] of files) {
        const file = join(tmp, name);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, content, { flag: 'wx', mode: 0o600 });
      }
      await inspect(tmp, feed);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true, recursive: true });
      throw err;
    }
  }
  return inspect(target, feed);
}

export function linuxInbox(state: string, share: string, publicKey: string, host: string) {
  let status: Status = 'offline';
  let pinned: KeyObject | undefined;
  const root = join(state, 'hot', host);
  const record = join(root, 'ledger.json');

  function key() {
    if (!pinned) {
      const k = createPublicKey({ key: base64(publicKey), format: 'der', type: 'spki' });
      requireValid(k.asymmetricKeyType === 'ed25519' &&
        k.export({ format: 'der', type: 'spki' }).toString('base64') === publicKey);
      pinned = k;
    }
    return pinned;
  }

  function ledger() {
    requireValid(digest.test(host) && isAbsolute(state) && separate(state, share) && separate(share, state) &&
      (process.platform !== 'linux' || linuxLocalPath(state, false, true) === state));
    privateDir(state);
    for (const folder of [dirname(root), root]) {
      if (!lstatSync(folder, { throwIfNoEntry: false })) mkdirSync(folder, { mode: 0o700 });
      privateDir(folder);
    }
    if (!lstatSync(record, { throwIfNoEntry: false })) return;
    const raw = pointer(record, true).toString('utf8');
    const value: Ledger = JSON.parse(raw);
    const { seen, accepted, rejected } = value;
    requireValid(raw === JSON.stringify({ host, seen, accepted, rejected }) &&
      (rejected === null || (typeof rejected === 'string' && digest.test(rejected))));
    signed(seen, key());
    if (accepted !== null) {
      signed(accepted, key());
      requireValid(accepted.source && (accepted.generation < seen.generation || same(accepted, seen)));
    }
    return value;
  }

  function commit(value: Ledger) {
    const temp = join(root, randomUUID() + '.tmp');
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, record); }
    catch (err) { unlinkSync(temp); throw err; }
  }

  function failed(err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code ?? '';
    status = err === offline || /^E(ACCES|IO|NOENT|NODEV|STALE|TIMEDOUT|NOTCONN|HOSTDOWN)$/.test(code)
      ? 'offline' : 'invalid';
  }

  // Only one outstanding operation on a disconnected VMware mount. Late
  // completions cannot change local state or supersede a newer publication.
  let reading = false;
  async function read(name: string, max: number) {
    if (reading) throw offline;
    reading = true;
    let timer: NodeJS.Timeout | undefined;
    // The retry shares the original 450 ms budget and the one-reader guard.
    let expired = false;
    const pending = shared(share, name, max).catch(err => {
      if (expired || name !== 'feed.json' || err !== replaced) throw err;
      return shared(share, name, max);
    });
    try {
      return await Promise.race([
        pending.finally(() => { reading = false; }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(offline), 450); }),
      ]);
    } finally { expired = true; clearTimeout(timer); }
  }

  async function accepted(): Promise<Release | undefined> {
    try {
      const feed = ledger()?.accepted;
      if (feed) return (await inspect(join(root, feed.source), feed)).release;
    } catch { status = 'invalid'; }
  }

  // Commit a higher generation even when the publisher pauses while the
  // worker is being tested. An old, still fresh signature cannot undo it.
  function observe(feed: Feed): Ledger {
    const previous = ledger();
    if (previous && feed.generation <= previous.seen.generation) {
      requireValid(same(feed, previous.seen) && feed.issuedAt >= previous.seen.issuedAt);
      return previous;
    }
    const rejected = previous?.rejected ?? null;
    const value = { host, seen: feed, accepted: previous?.accepted ?? null,
      rejected: feed.source && feed.source !== rejected ? null : rejected };
    commit(value);
    return value;
  }

  let cached: { feed: Feed; checked: Awaited<ReturnType<typeof stage>> } | undefined;
  async function candidate(current: string) {
    try {
      const feed = live(await read('feed.json', 2048), key());
      const previous = observe(feed);
      if (!feed.source) { status = 'paused'; return; }
      if (feed.source === previous.rejected) { status = 'rejected'; return; }
      status = 'watching';
      if (feed.source === current) return;

      // During a long turn or draft many polls can see the same offer.
      // Only the signed pointer is reread from HGFS until the source changes.
      if (!cached || !same(feed, cached.feed)) {
        const data = await read('payload-' + feed.payload + '.json', limit);
        cached = { feed, checked: await stage(root, feed, data) };
      }
      const { release, unchanged } = cached.checked;
      function currentState() {
        requireValid(realpathSync.native(share) === share);
        const now = live(sharedPointer(join(share, 'feed.json')), key());
        const state = observe(now);
        requireValid(same(feed, now) && now.issuedAt >= feed.issuedAt && state.rejected !== feed.source);
        unchanged();
        return state;
      }
      function valid() {
        try { currentState(); return true; }
        catch (err) { failed(err); return false; }
      }
      if (!valid()) return;
      return {
        ...release, valid,
        async accept() {
          await inspect(join(root, feed.source), feed);
          commit({ ...currentState(), accepted: feed });
          status = 'watching';
        },
        async reject() {
          commit({ ...currentState(), rejected: feed.source });
          status = 'rejected';
        },
      };
    } catch (err) { failed(err); }
  }

  return { accepted, candidate, status: () => status };
}
