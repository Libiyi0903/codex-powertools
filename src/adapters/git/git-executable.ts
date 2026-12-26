import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, sep } from 'node:path';
import { localPath } from '../../backend/session/session-activity.ts';

function linuxGit(path: string) {
  if (!localPath(path) || basename(path) !== 'git' || path.split('/').includes('..')) return;
  try {
    const real = realpathSync.native(path);
    if (!localPath(real) || real.startsWith('/mnt/hgfs/') || basename(real) !== 'git') return;
    const sub = relative(process.cwd(), dirname(real));
    if (process.cwd() !== '/' && sub !== '..' && !sub.startsWith('..' + sep)) return;
    const file = statSync(real);
    if (!file.isFile() || file.mode & 0o022 || file.uid !== 0 && file.uid !== process.getuid!()) return;
    accessSync(real, constants.X_OK);
    return real;
  } catch { return; }
}

// Resolve once, before handling any workspace supplied by the displayed thread.
// An invalid explicit path must not silently select a different Git.
function resolveGit() {
  const linux = process.platform === 'linux';
  if (linux && process.env.POWERTOOLS_GIT_PATH !== undefined) return linuxGit(process.env.POWERTOOLS_GIT_PATH);
  const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
  for (const entry of (path ?? '').split(delimiter)) {
    const dir = localPath(entry.replace(/^"|"$/g, ''));
    if (!dir) continue;
    const file = join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    if (!existsSync(file)) continue;
    if (!linux) return file;
    const found = linuxGit(file);
    if (found) return found;
  }
}

export const gitExecutable = resolveGit();
