import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Inspect this worktree without starting Git or taking a lock that would block
// checkout. Git replaces HEAD even when a round trip ends on the same branch.
export function watchBranch(root: string) {
  try {
    let dir = join(root, '.git');
    const entry = lstatSync(dir);
    if (entry.isFile()) {
      const path = /^gitdir: ([^\r\n]+)$/.exec(readFileSync(dir, 'utf8').trimEnd())?.[1];
      if (!path) return null;
      dir = resolve(root, path);
    } else if (!entry.isDirectory()) return null;
    const head = join(dir, 'HEAD');
    const stamp = () => {
      const file = lstatSync(head, { bigint: true });
      return file.isFile() ? [dir, file.ino, file.mtimeNs].join(':') : null;
    };
    const before = stamp();
    if (!before || readFileSync(head, 'utf8').trimEnd() !== 'ref: refs/heads/biyi') return null;
    // The working files can change before Git updates HEAD.
    for (const lock of ['index.lock', 'HEAD.lock']) {
      if (lstatSync(join(dir, lock), { throwIfNoEntry: false })) return null;
    }
    return before === stamp() ? before : null;
  } catch { return null; }
}
