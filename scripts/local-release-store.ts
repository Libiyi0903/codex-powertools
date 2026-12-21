import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const project = fileURLToPath(new URL('../', import.meta.url));

// Match control-desktop-plugin.ps1 so an upgrade can still talk to a running host.
export function desktopStateDir(root: string) {
  const current = join(root, '.runtime', 'desktop-host');
  const legacy = join(root, '.runtime', 'p5');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

const releasePattern = /^[a-f0-9]{64}-[a-f0-9]{8}$/;

const workerEntry = 'bootstrap/desktop-plugin-worker.ts';
const runtimeDirectories = new Set(['adapters', 'backend', 'bootstrap', 'contracts', 'frontend']);
const safeSegment = /^[a-z0-9-]+$/i;
const runtimeFile = /^[a-z0-9-]+\.(ts|css|html)$/i;

async function hasLayout(dir: string) {
  try {
    // A partial new tree must fail validation instead of falling back.
    await lstat(join(dir, 'bootstrap'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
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
  const nested = await hasLayout(dir);
  const entry = nested ? workerEntry : 'worker.ts';
  const files = new Map<string, Buffer>();
  const hash = createHash('sha256');
  const names = nested ? await runtimeNames(dir, strict) :
    (await readdir(dir, { withFileTypes: true }))
      .filter(item => item.isFile() && /^[a-z0-9-]+\.ts$/i.test(item.name))
      .map(item => item.name).sort();
  if (!names.includes(entry)) throw new Error('Missing entry point');
  for (const name of names) {
    const bytes = await readFile(join(dir, name));
    files.set(name, bytes);
    hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return { files, hash: hash.digest('hex'), entry };
}

export function releases(root = project) {
  const source = join(root, 'src');
  const output = join(root, '.runtime');
  async function pointer(name: 'ready' | 'accepted' | 'rejected') {
    try {
      const value = (await readFile(join(output, name), 'utf8')).trim();
      return releasePattern.test(value) ? value : null;
    } catch { return null; }
  }
  async function setPointer(name: 'ready' | 'accepted' | 'rejected', key: string) {
    if (!releasePattern.test(key)) throw new Error('Invalid build id');
    const temp = join(output, randomUUID() + '.tmp');
    await writeFile(temp, key, { flag: 'wx' });
    await rename(temp, join(output, name));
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
  async function request() {
    const ready = await pointer('ready');
    return ready && ready !== await pointer('rejected') ? ready : null;
  }
  return {
    resolve,
    request,
    accept: (key: string) => setPointer('accepted', key),
    reject: (key: string) => setPointer('rejected', key),
    fingerprint: async () => (await snapshot(source)).hash,
    async publish(expected: string) {
      const { files, hash } = await snapshot(source);
      if (hash !== expected) throw new Error('Source changed during validation');
      const key = hash + '-' + randomUUID().slice(0, 8);
      await mkdir(output, { recursive: true });
      const dir = join(output, key);
      await mkdir(dir);
      for (const [name, bytes] of files) {
        const target = join(dir, name);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: 'wx' });
      }
      await setPointer('ready', key);
      return key;
    },
    async initial(requirePipe = false) {
      for (const name of ['accepted', 'ready'] as const) {
        const key = name === 'accepted' ? await pointer(name) : await request();
        if (!key) continue;
        const entry = await resolve(key);
        if (!entry) continue;
        const nested = entry.pathname.endsWith('/' + workerEntry);
        const pipe = nested ? '../adapters/desktop/worker-pipe-client.ts' : 'pipe-client.ts';
        if (!requirePipe || existsSync(new URL(pipe, entry))) return { entry, request: key };
      }
      if (requirePipe) throw new Error('Publish a compatible build before using the private launcher');
      return { entry: pathToFileURL(join(source, await hasLayout(source) ? workerEntry : 'worker.ts')), request: null };
    },
  };
}
