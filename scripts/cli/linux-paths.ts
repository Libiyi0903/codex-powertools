import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';

// Check the mount table too. VMware shares can be mounted away from /mnt/hgfs
// or bind-mounted under a seemingly local session tree.
const localTypes = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'f2fs', 'tmpfs', 'overlay']);
const below = (path: string, root: string) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
const valid = (path: string) => path.startsWith('/') && !path.startsWith('//') &&
  !/[\p{Cc}\p{Bidi_Control}]/u.test(path) && !path.split('/').includes('..') && !below(posix.normalize(path), '/mnt/hgfs');

export function localMount(path: string, info: string, privateTree = false) {
  if (!valid(path)) return false;
  let seen = false;
  for (const line of info.split('\n')) {
    if (!line) continue;
    const [meta, fs] = line.split(' - ');
    const point = meta?.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
    if (!point || !fs) return false;
    if (below(path, point)) {
      if (!localTypes.has(fs.split(' ')[0]!)) return false;
      seen = true;
    } else if (privateTree && below(point, path)) return false;
  }
  return seen;
}

export function linuxLocalPath(raw: string, allowMissing = false, privateTree = false): string | undefined {
  if (process.platform !== 'linux' || !valid(raw)) return;
  try {
    const info = readFileSync('/proc/self/mountinfo', 'utf8');
    const path = posix.resolve(raw);
    if (!localMount(path, info)) return;
    // A dangling symlink is not a missing leaf. Never create its target.
    const real = allowMissing && !lstatSync(path, { throwIfNoEntry: false })
      ? posix.join(realpathSync.native(posix.dirname(path)), posix.basename(path))
      : realpathSync.native(path);
    if (localMount(real, info, privateTree)) return real;
  } catch { /* No local provenance, no fallback to another path. */ }
}

export function trustedMode(s: { uid: number; mode: number }): boolean {
  return (s.uid === 0 || s.uid === process.getuid!()) && !(s.mode & 0o022);
}

// Called on canonical parents. A sticky /tmp is OK for a private test HOME.
export function trustedParents(path: string): boolean {
  const uid = process.getuid!();
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const s = lstatSync(dir);
    const sticky = (s.uid === 0 || s.uid === uid) && (s.mode & 0o1000);
    if (!s.isDirectory() || !sticky && !trustedMode(s)) return false;
    if (dir === '/') return true;
  }
}

export function linuxCodexHome(raw: string, allowMissing = false): string | undefined {
  const home = linuxLocalPath(raw, allowMissing, true);
  if (!home || home === '/') return;
  try {
    if (!trustedParents(home)) return;
    const s = lstatSync(home, { throwIfNoEntry: false });
    if (!s) return allowMissing ? home : undefined;
    if (s.isDirectory() && s.uid === process.getuid!() && trustedMode(s)) return home;
  } catch { /* A missing or inaccessible parent cannot be trusted. */ }
}

// SQLite may open sidecars itself. Reject links at the data boundary before
// launching either the account CLI or the history worker. Nested rollout
// directories and files are independently checked by the local readers.
const privateFiles = ['auth.json', 'accounts.json', 'config.toml',
  ...['state_5.sqlite', 'thread_history_1.sqlite'].flatMap(db => [db, db + '-wal', db + '-shm', db + '-journal'])];

export function linuxPrivateHome(raw: string): string | undefined {
  const home = linuxCodexHome(raw);
  if (!home) return;
  try {
    for (const name of [...privateFiles, 'sessions', 'archived_sessions']) {
      const s = lstatSync(posix.join(home, name), { throwIfNoEntry: false });
      if (!s) continue;
      if (s.uid !== process.getuid!() || !trustedMode(s)) return;
      if (privateFiles.includes(name) ? !s.isFile() || s.nlink !== 1 : !s.isDirectory()) return;
    }
    return home;
  } catch { /* Missing permissions are not evidence of a safe home. */ }
}
