import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkRuntime, WatchInterrupted } from './local-release-store.ts';

type Snapshot = { hash: string; files: Map<string, Buffer> };
type State = { key: string; generation: number; source: string; payload: string };
const limit = 16 * 1024 * 1024;
const digest = /^[0-9a-f]{64}$/;
const namePattern = /^(adapters|backend|bootstrap|contracts|frontend)\/(?:[a-zA-Z0-9-]+\/)*[a-zA-Z0-9-]+\.(ts|css|html)$/;

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid Ubuntu development feed');
}

function directory(path: string) {
  ensure(isAbsolute(path) && resolve(path) === path && dirname(path) !== path);
  if (process.platform === 'win32') ensure(/^[a-z]:\\/i.test(path) && !path.slice(2).includes(':'));
  for (let p = path; dirname(p) !== p; p = dirname(p)) ensure(lstatSync(p).isDirectory());
  ensure(relative(realpathSync.native(path), path) === '');
  const { dev, ino } = lstatSync(path, { bigint: true });
  return () => {
    const now = lstatSync(path, { bigint: true });
    ensure(now.isDirectory() && now.dev === dev && now.ino === ino && relative(realpathSync.native(path), path) === '');
  };
}

function separate(a: string, b: string) {
  const path = relative(a, b);
  return isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
}

function file(path: string, max: number) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return;
  ensure(st.isFile() && st.nlink === 1n && st.size <= BigInt(max));
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

// Stage beside the destination, never in the other filesystem. Only a file
// exclusively created by this invocation may be removed after a failed write.
function replace(path: string, bytes: Buffer | string, check: () => void) {
  const tmp = join(dirname(path), randomUUID() + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    check();
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* No other path is ours. */ }
    throw err;
  }
}

function validate({ hash, files }: Snapshot) {
  ensure(typeof hash === 'string' && digest.test(hash) && files.has('bootstrap/desktop-plugin-worker.ts'));
  const source = createHash('sha256');
  let previous = '', size = '{"files":[]}'.length;
  for (const [name, bytes] of files) {
    ensure(typeof name === 'string' && namePattern.test(name) && name > previous && Buffer.isBuffer(bytes) &&
      (name.endsWith('.ts') || name.startsWith('frontend/')));
    // Names are restricted to ASCII, so account for JSON framing before encoding.
    size += name.length + 7 + (previous ? 1 : 0) + 4 * Math.ceil(bytes.length / 3);
    ensure(size <= limit);
    source.update(name + '\0' + bytes.length + '\0').update(bytes);
    previous = name;
  }
  ensure(source.digest('hex') === hash);
}

// Called by the opt-in watcher only. Nothing in the shared directory is used
// to select a key, a generation, the branch, or a local path.
export async function publisher(local: string, share: string) {
  ensure(basename(local) === 'ubuntu-dev' && basename(dirname(local)) === '.runtime');
  const workspace = dirname(dirname(local));
  ensure(separate(workspace, share) && separate(share, workspace));
  const localOK = directory(local), shareOK = directory(share);
  const state = join(local, 'signer.json'), lock = join(local, 'signer.lock'), feed = join(share, 'feed.json');

  function exclusive<T>(run: () => T) {
    localOK();
    shareOK();
    mkdirSync(lock, { mode: 0o700 });
    try { return run(); }
    finally { rmdirSync(lock); }
  }
  function save(data: State) {
    localOK();
    replace(state, JSON.stringify(data), () => { localOK(); file(state, 2048); });
  }
  function load(): State {
    ensure(file(state, 2048));
    // Parse failures must not surface any portion of the private key in diagnostics.
    try {
      const data = JSON.parse(readFileSync(state, 'utf8'));
      ensure(typeof data.key === 'string' && Number.isSafeInteger(data.generation) && data.generation >= 0 &&
        ((data.source === '' && data.payload === '') ||
         (data.generation > 0 && digest.test(data.source) && digest.test(data.payload))));
      return data;
    } catch { throw new Error('Invalid local Ubuntu signing state'); }
  }
  const key = exclusive(() => {
    if (!file(state, 2048)) {
      ensure(!file(feed, 4096));
      const privateKey = generateKeyPairSync('ed25519').privateKey;
      save({ key: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        generation: 0, source: '', payload: '' });
    }
    return load().key;
  });
  const signing = createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' });
  ensure(signing.asymmetricKeyType === 'ed25519' &&
    signing.export({ type: 'pkcs8', format: 'der' }).toString('base64') === key);
  const publicKey = createPublicKey(signing).export({ type: 'spki', format: 'der' }).toString('base64');
  let cached: { source: string; payload: string; stamp: string } | undefined;
  function packageFile(snapshot: Snapshot) {
    validate(snapshot);
    const path = (id: string) => join(share, 'payload-' + id + '.json');
    if (cached && cached.source === snapshot.hash && file(path(cached.payload), limit) === cached.stamp)
      return cached.payload;
    const files = [...snapshot.files].map(([name, bytes]) => {
      checkRuntime(name, bytes);
      return [name, bytes.toString('base64')];
    });
    const bytes = Buffer.from(JSON.stringify({ files }));
    ensure(bytes.length <= limit);
    const payload = createHash('sha256').update(bytes).digest('hex');
    const target = path(payload);
    if (!file(target, limit) || !bytes.equals(readFileSync(target))) {
      replace(target, bytes, () => { shareOK(); file(target, limit); });
    }
    const stamp = file(target, limit);
    ensure(stamp);
    cached = { source: snapshot.hash, payload, stamp };
    return payload;
  }
  async function publish(snapshot: Snapshot | null, valid: () => boolean) {
    exclusive(() => {
      let data = load();
      ensure(data.key === key);
      function emit(source: string, payload: string) {
        if (!data.generation || data.source !== source || data.payload !== payload) {
          const generation = data.generation + 1;
          ensure(Number.isSafeInteger(generation));
          data = { key, generation, source, payload };
          save(data);
        }
        const { generation } = data;
        const issuedAt = Date.now();
        const message = JSON.stringify([1, 'biyi', generation, issuedAt, source, payload]);
        const signature = sign(null, Buffer.from(message), signing).toString('base64');
        const row = { schema: 1, branch: 'biyi', generation, issuedAt, source, payload, signature };
        replace(feed, JSON.stringify(row), () => {
          shareOK();
          file(feed, 4096);
          if (source && !valid()) throw new WatchInterrupted();
        });
        if (source && !valid()) throw new WatchInterrupted();
      }
      if (!snapshot) return emit('', '');
      try {
        if (!valid()) throw new WatchInterrupted();
        emit(snapshot.hash, packageFile(snapshot));
      } catch (err) {
        emit('', '');
        throw err;
      }
    });
  }
  return { publicKey, publish };
}
