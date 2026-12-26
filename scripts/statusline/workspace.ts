import { execFile } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { relative, sep } from 'node:path';
import { gitExecutable as git } from '../../src/adapters/git/git-executable.ts';
import { localPath } from '../../src/backend/session/session-activity.ts';
import { gitCapability, gitEnv, gitGuards, legacyBranch, localGitPath, localWorktree } from '../cli/git.ts';

export type BranchInfo = { kind: 'branch'; name: string; changed?: number } |
  { kind: 'detached'; oid: string } | { kind: 'unknown' } | null;
const unknown = { kind: 'unknown' } as const;
const windows = process.platform === 'win32';
const flags = ['--no-lazy-fetch', ...gitGuards];

function readGit(cwd: string, args: string[], signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (!git || signal.aborted) return reject(new Error('Unavailable'));
    const child = execFile(git, [...flags, '-C', cwd, ...args], {
      shell: false, windowsHide: true, encoding: 'utf8', env: gitEnv, signal, timeout: 1000, maxBuffer: 2 * 1024 * 1024,
    }, (error, out, stderr) => {
      if (error?.code === 128 && args[0] === 'rev-parse' && /^fatal: not a git repository\b/.test(stderr)) return resolve(null);
      if (error?.code === 1 && ['config', 'symbolic-ref'].includes(args[0]!) && !out && !stderr) return resolve('');
      if (error || stderr.trim() || out.includes('\ufffd')) return reject(new Error('Git read failed'));
      resolve(out);
    });
    child.stdin?.end();
  });
}

// With --porcelain=v1 -z, a rename/copy consumes two paths but counts once.
export function changedFiles(raw: string): number | undefined {
  if (raw === '') return 0;
  if (!raw.endsWith('\0')) return;
  const entries = raw.slice(0, -1).split('\0'), names = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const row = entries[i]!;
    if (!/^[ MADRCUT?]{2} [\s\S]+$/.test(row)) return;
    if (/[RC]/.test(row.slice(0, 2)) && !entries[++i]) return;
    names.add(row.slice(3));
  }
  return names.size;
}

type Tree = { root: string; dir: string };
async function lookup(cwd: string, signal: AbortSignal): Promise<Tree | null> {
  const tree = process.platform === 'linux' ? await localWorktree(cwd, signal) : undefined;
  if (tree === null) return null;
  cwd = tree?.root ?? await localGitPath(cwd);
  const raw = await readGit(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--is-inside-work-tree'], signal);
  if (raw === null) return null;
  const fields = raw.trimEnd().split(/\r?\n/);
  const root = localPath(fields[0]), dir = localPath(fields[1]);
  if (!root || !dir || fields.length !== 3 || fields[2] !== 'true') throw new Error('Not a local working tree');
  if (tree && (tree.root !== root || tree.dir !== dir)) throw new Error('Git worktree changed');
  const sub = relative(root, cwd);
  if (sub === '..' || sub.startsWith('..' + sep) || localPath(sub)) throw new Error('Different working tree');
  return { root, dir };
}

async function inspect(tree: Tree, signal: AbortSignal): Promise<BranchInfo> {
  const run = (...args: string[]) => readGit(tree.root, args, signal);
  const ref = (await run('symbolic-ref', '--quiet', 'HEAD'))?.trimEnd();
  if (ref === '') {
    const oid = (await run('rev-parse', '--verify', 'HEAD'))?.trimEnd();
    return oid && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(oid) ? { kind: 'detached', oid: oid.slice(0, 8) } : unknown;
  }
  if (!ref?.startsWith('refs/heads/') || /[\p{Cc}\p{Bidi_Control}]/u.test(ref)) return unknown;
  const info: BranchInfo = { kind: 'branch', name: ref.slice(11) };
  try {
    // Reading status can invoke clean filters. Never execute a project-supplied filter.
    const filters = await run('config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.');
    if (filters === null || filters.split(/\r?\n/).some(line => line && !/^(system|global)\s+filter\.lfs\./i.test(line))) return info;
    const raw = await run('status', '--porcelain=v1', '-z', '--ignore-submodules=all', '--no-ahead-behind',
      '--untracked-files=normal');
    if (raw !== null) info.changed = changedFiles(raw);
  } catch { /* A slow or unsafe status read must not be presented as a clean tree. */ }
  return info;
}

/** One displayed thread at a time. Only watch while the provider is running. */
export class Workspace {
  #key = '';
  #tree?: Tree;
  #watchers: FSWatcher[] = [];
  #cache?: { value: BranchInfo; expires: number };
  #pending?: Promise<BranchInfo>;
  #revision = 0;
  #abort?: AbortController;

  #invalidate() {
    this.#cache = undefined;
    this.#revision++;
  }

  #observe(tree: Tree) {
    if (tree.dir === this.#tree?.dir && tree.root === this.#tree.root) return;
    this.#disconnect();
    this.#tree = tree;
    const attach = (dir: string, metadata: boolean) => {
      try {
        const handle = watch(dir, { persistent: false, recursive: !metadata && windows }, (_, filename) => {
          const file = filename?.toLowerCase();
          if (file && (metadata ? !['head', 'index', 'commondir'].includes(file) :
            file.startsWith('.git' + sep) || file.startsWith('.runtime' + sep))) return;
          this.#invalidate();
        });
        handle.on('error', () => { this.#invalidate(); handle.close(); });
        this.#watchers.push(handle);
      } catch { /* Fall back to read-driven revalidation. */ }
    };
    // HEAD/index can be atomically replaced. Watching the directory survives that.
    attach(tree.dir, true);
    attach(tree.root, false);
  }

  #disconnect() {
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    this.#tree = undefined;
  }

  close() {
    this.#abort?.abort();
    this.#pending = undefined;
    this.#key = '';
    this.#invalidate();
    this.#disconnect();
  }

  async read(thread: string, path: string | undefined): Promise<BranchInfo> {
    const cwd = localPath(path);
    if (!cwd || !git) { this.close(); return unknown; }
    const key = JSON.stringify([thread, cwd]);
    if (key !== this.#key) { this.close(); this.#key = key; }
    if (this.#cache && Date.now() < this.#cache.expires) return this.#cache.value;
    if (this.#pending) return this.#pending;
    const abort = new AbortController();
    this.#abort = abort;
    const deadline = setTimeout(() => abort.abort(), 1800);
    const revision = this.#revision;
    const task = async (): Promise<BranchInfo> => {
      try {
        const mode = await gitCapability();
        if (mode !== 'full' && mode !== 'branch-only') return unknown;
        const tree: (Tree & { name?: string }) | null = mode === 'branch-only' ? await legacyBranch(cwd, abort.signal)
          : await lookup(cwd, abort.signal);
        if (revision !== this.#revision || abort.signal.aborted) return unknown;
        if (tree) this.#observe(tree);
        else this.#disconnect();
        const info: BranchInfo = !tree ? null : tree.name ? { kind: 'branch', name: tree.name }
          : await inspect(tree, abort.signal);
        if (revision !== this.#revision || abort.signal.aborted) return unknown;
        // A non-recursive inotify watch cannot see nested file changes. Bound
        // the stale interval without installing a watch per project folder.
        const reliable = windows && info && info.kind !== 'unknown' && this.#watchers.length === 2;
        this.#cache = { value: info, expires: Date.now() + (reliable ? 12_000 : 2500) };
        return info;
      } catch { return unknown; }
      finally {
        clearTimeout(deadline);
        if (this.#abort === abort) this.#pending = undefined;
      }
    };
    this.#pending = task();
    return this.#pending;
  }
}
