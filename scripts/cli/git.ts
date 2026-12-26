import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { gitExecutable } from '../../src/adapters/git/git-executable.ts';
import { localPath } from '../../src/backend/session/session-activity.ts';
import { linuxLocalPath, trustedParents } from './linux-paths.ts';

export type GitCapability = 'full' | 'branch-only' | 'missing' | 'unavailable';
export function gitDescription(mode: GitCapability) {
  return {
    full: '支持完整查询，仓库状态需单独核对',
    'branch-only': '仅显示当前分支，改动与占用状态未知，禁止切换',
    missing: '未找到 Git',
    unavailable: '无法验证 Git，请检查权限或 POWERTOOLS_GIT_PATH',
  }[mode];
}

export const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1',
};
export const gitGuards = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', '-c', 'color.ui=false', '-c', 'core.untrackedCache=false'];

function read(args: string[], signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    if (!gitExecutable || signal?.aborted) return reject(new Error('Git unavailable'));
    const child = execFile(gitExecutable, args, {
      cwd: dirname(gitExecutable), windowsHide: true, shell: false, signal, timeout: 700, maxBuffer: 32768,
      encoding: 'utf8', env: { ...gitEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    }, (error, out, stderr) => {
      if (args.at(-1) === '-h' && (error?.code === 129 || !error)) return resolve(out + stderr);
      if (error || stderr || out.includes('\ufffd')) return reject(new Error('Git query failed'));
      resolve(out);
    });
    child.stdin?.end();
  });
}

// Probe help only, from outside the project. No status, network, checkout or repository writes.
export async function probeGit(run: (args: string[]) => Promise<string>): Promise<GitCapability> {
  try {
    const version = await run([...gitGuards, '--version']);
    if (!/^git version \d+\.\d+/.test(version)) return 'unavailable';
    const guarded = await run(['--no-lazy-fetch', '--version']).catch(() => '');
    if (guarded !== version) return 'branch-only';
    const [trees, branch] = await Promise.all([run(['--no-lazy-fetch', 'worktree', '-h']),
      run(['--no-lazy-fetch', 'switch', '-h'])]);
    if (!/worktree list[^\n]*--porcelain[^\n]*-z/.test(trees)) return 'branch-only';
    const options = branch.replaceAll('[no-]', '');
    return ['guess', 'overwrite-ignore', 'recurse-submodules'].every(name =>
      options.includes('--' + name) || options.includes('--no-' + name)) ? 'full' : 'branch-only';
  } catch { return 'unavailable'; }
}

let checked: Promise<GitCapability> | undefined;
export async function gitCapability(): Promise<GitCapability> {
  if (!gitExecutable) return process.platform === 'linux' && process.env.POWERTOOLS_GIT_PATH !== undefined
    ? 'unavailable' : 'missing';
  if (process.platform !== 'linux') return 'full';
  if (!checked) {
    try {
      if (linuxLocalPath(gitExecutable) !== gitExecutable || !trustedParents(gitExecutable)) return 'unavailable';
    } catch { return 'unavailable'; }
    checked = probeGit(read);
  }
  return checked;
}

export async function localGitPath(raw: string, metadataTree = false) {
  const absolute = process.platform === 'linux' ? linuxLocalPath(raw, false, metadataTree) : localPath(await realpath(raw));
  if (!absolute) throw new Error('Unverified Git path');
  return absolute;
}

function owned(file: Stats) {
  return process.platform !== 'linux' || file.uid === process.getuid!() && !(file.mode & 0o002);
}

async function metadata(path: string) {
  const flags = process.platform === 'linux' ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : 'r';
  const handle = await open(path, flags);
  try {
    const file = await handle.stat();
    if (!file.isFile() || !owned(file) || file.size > 4096) throw new Error('Unsafe Git metadata');
    const data = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(data);
    if (bytesRead !== file.size) throw new Error('Git metadata changed');
    return data.toString('utf8', 0, bytesRead).replace(/\r?\n$/, '');
  } finally { await handle.close(); }
}

function optional(path: string) {
  return lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

// Check the metadata before Git can follow a gitfile into a mounted share.
// Only a regular repository or a reciprocal linked worktree is supported.
export async function localWorktree(cwd: string, signal: AbortSignal) {
  let root = await localGitPath(cwd);
  if (root.split(sep).includes('.git')) throw new Error('Not a worktree');
  for (let depth = 0; depth < 64; depth++) {
    signal.throwIfAborted();
    const marker = join(root, '.git');
    const entry = await optional(marker);
    if (!entry) {
      if (root === dirname(root)) return null;
      root = dirname(root);
      continue;
    }
    if (!owned(entry) || !owned(await lstat(root)) || await localGitPath(marker, true) !== marker)
      throw new Error('Untrusted Git worktree');
    let dir = marker, common = marker;
    if (entry.isFile()) {
      const match = /^gitdir: (.+)$/.exec(await metadata(marker));
      const path = match?.[1];
      if (!path || !isAbsolute(path) || await localGitPath(path, true) !== normalize(path)) throw new Error('Invalid worktree link');
      dir = normalize(path);
      common = dirname(dirname(dir));
      if (normalize(await metadata(join(dir, 'gitdir'))) !== marker || await metadata(join(dir, 'commondir')) !== '../..')
        throw new Error('Unexpected worktree backlink');
      if (!dirname(dir).endsWith(sep + '.git' + sep + 'worktrees') || await localGitPath(common, true) !== common ||
          !owned(await lstat(common))) throw new Error('Unexpected common directory');
    } else if (await optional(join(dir, 'commondir'))) {
      throw new Error('Unexpected common directory');
    }
    const folder = await lstat(dir);
    if (!folder.isDirectory() || !owned(folder)) throw new Error('Not a local Git directory');
    for (const file of [join(common, 'config'), join(dir, 'config.worktree'), join(dir, 'index'), join(common, 'refs')]) {
      if ((await optional(file))?.isSymbolicLink()) throw new Error('Unexpected metadata link');
    }
    const head = await metadata(join(dir, 'HEAD'));
    return { root, dir, common, head };
  }
  throw new Error('Worktree not verified');
}

// Older Git cannot suppress lazy object fetches. Allow one symbolic-ref
// query, never status, rev-parse or worktree.
export async function legacyBranch(cwd: string, signal: AbortSignal) {
  const tree = await localWorktree(cwd, signal);
  if (!tree) return null;
  const name = /^ref: refs\/heads\/([^\s\p{Cc}\p{Bidi_Control}\ufffd]+)$/u.exec(tree.head)?.[1];
  if (!name) throw new Error('Unknown branch');
  const { root, dir } = tree;
  const raw = await read([...gitGuards, '-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'], signal);
  if (raw.replace(/\r?\n$/, '') !== name) throw new Error('Branch changed');
  return { root, dir, name };
}
