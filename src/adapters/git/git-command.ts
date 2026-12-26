import { execFile } from 'node:child_process';
import { showExplorer } from './explorer.ts';
import { existsSync } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { basename, join, parse, relative } from 'node:path';
import { localPath } from '../../backend/session/session-activity.ts';
import { gitExecutable as git } from './git-executable.ts';

export type Repository = { root: string; dir: string; common: string; identity: string };
export type Discovery = { directory: string; repos: Repository[]; incomplete: boolean };
export type Branch = { name: string; oid: string; occupied?: string; unsafe?: boolean };
export type Inspection = {
  head: string; oid: string; branches: Branch[]; blocked?: string;
};

const windows = process.platform === 'win32';
function environment(name: string) {
  return Object.entries(process.env).find(([key]) => key.toUpperCase() === name)?.[1];
}
// Never inherit GIT_DIR / GIT_INDEX_FILE from another project.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
  GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1',
};
const options = [
  '--no-optional-locks', '--no-lazy-fetch', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never',
  '-c', 'color.ui=false',
];

function run(cwd: string, args: string[], allowEmpty = false, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (!git) return reject(new Error('Git unavailable'));
    const child = execFile(git, [...options, '-C', cwd, ...args],
      { windowsHide: true, shell: false, env, signal, timeout: args[0] === 'switch' ? 0 : 5000,
        encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, out, stderr) => {
        if (allowEmpty && error?.code === 1 && !out && !stderr) return resolve('');
        if (error || out.includes('\ufffd')) return reject(new Error('Git command failed'));
        resolve(out);
      });
    child.stdin?.end();
  });
}

async function directory(path: string | undefined) {
  const safe = localPath(path);
  if (!safe) throw new Error('Not a local path');
  const resolved = localPath(await realpath(safe));
  if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error('Directory unavailable');
  return resolved;
}

export async function openDirectory(path: string) {
  const system = localPath(environment('SYSTEMROOT'));
  if (!windows || !system || await directory(path) !== path) throw new Error('Directory changed');
  await showExplorer(system, path);
}

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function repository(path: string, signal?: AbortSignal): Promise<Repository> {
  const output = await run(path, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute',
    '--git-common-dir', '--is-inside-work-tree'], false, signal);
  const lines = output.trimEnd().split(/\r?\n/);
  if (lines.length !== 4 || lines[3] !== 'true') throw new Error('No working tree');
  const [root, dir, common] = await Promise.all([directory(lines[0]), directory(lines[1]), directory(lines[2])]);
  const rel = relative(root, path);
  if (rel.startsWith('..') || localPath(rel)) throw new Error('Unexpected worktree');
  const ids = await Promise.all([...new Set([root, dir, common])].map(async path => {
    const s = await stat(path, { bigint: true });
    return [s.dev, s.ino, s.birthtimeNs].join('/');
  }));
  return { root, dir, common, identity: ids.join('|') };
}

// The terminal's working directory is explicit. Do not discover or inspect
// unrelated child repositories when the user is in a plain parent directory.
export async function currentRepository(cwd: string, signal?: AbortSignal) {
  return repository(await directory(cwd), signal);
}

// Inspect explicit session roots. In a plain project parent, consider immediate
// .git children only. Never walk the whole disk or follow child junctions.
export async function discover(cwd: string, roots: string[]): Promise<Discovery> {
  const current = await directory(cwd);
  const repos = new Map<string, Repository>();
  let incomplete = false;
  const add = async (where: string) => {
    const repo = await repository(where);
    repos.set(repo.root, repo);
  };
  const paths = new Set([cwd, ...roots]);
  if (paths.size > 12) incomplete = true;
  for (const path of [...paths].slice(0, 12)) {
    try {
      const root = path === cwd ? current : await directory(path);
      try { await add(root); continue; }
      catch {
        if (await exists(join(root, '.git'))) { incomplete = true; continue; }
      }
      if (root === parse(root).root || path !== cwd || !git) continue;
      let scanned = 0;
      for await (const child of await opendir(root)) {
        if (!child.isDirectory() || child.name === '.git') continue;
        if (++scanned > 128 || repos.size >= 12) { incomplete = true; break; }
        const candidate = join(root, child.name);
        if (!await exists(join(candidate, '.git'))) continue;
        try { await add(candidate); }
        catch { incomplete = true; }
      }
    } catch { incomplete = true; }
  }
  return { directory: current, repos: [...repos.values()].sort((a, b) => a.root.localeCompare(b.root)), incomplete };
}

export function sameRepo(a: Repository, b: Repository) {
  return a.root === b.root && a.dir === b.dir && a.common === b.common && a.identity === b.identity;
}

export function folderName(path: string) { return basename(path) || path; }

export async function branchLabel(repo: Repository, signal?: AbortSignal) {
  const name = (await run(repo.root, ['symbolic-ref', '--quiet', 'HEAD'], true, signal)).trimEnd();
  return name.startsWith('refs/heads/') ? name.slice(11) : '分离 HEAD';
}

const reserved = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'AUTO_MERGE', 'rebase-merge',
  'rebase-apply', 'sequencer', 'BISECT_START', 'BISECT_LOG', 'index.lock', 'HEAD.lock', 'REBASE_HEAD'];
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// A release on another local branch or tag need not be in this checkout.
// Use only local history, including in partial clones and linked worktrees.
export async function containsCommit(root: string, commit: string, signal?: AbortSignal) {
  if (!objectId.test(commit) || !existsSync(join(root, '.git'))) return false;
  await run(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, 'HEAD'], false, signal);
  return true;
}

const safeName = (name: string) => !!name && !/^[-]|^HEAD$|^@$|@\{|[\x00-\x20\x7f\u202a-\u202e\u2066-\u2069]/i.test(name);

async function occupied(repo: Repository, signal?: AbortSignal) {
  const raw = await run(repo.root, ['worktree', 'list', '--porcelain', '-z'], false, signal);
  const paths = new Map<string, string>();
  let own = false;
  for (const record of raw.split('\0\0')) {
    if (!record) continue;
    const fields = record.split('\0');
    const first = fields[0]!;
    const path = first.startsWith('worktree ') && localPath(first.slice(9));
    if (!path) throw new Error('Unknown worktree');
    if (!relative(repo.root, path)) { own = true; continue; }
    const branch = fields.find(item => item.startsWith('branch refs/heads/'));
    if (branch) paths.set(branch.slice('branch refs/heads/'.length), path);
  }
  if (!own) throw new Error('Worktree changed');
  return paths;
}

async function localBranches(repo: Repository, signal?: AbortSignal): Promise<Branch[]> {
  const text = await run(repo.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads/'], false, signal);
  if (!text) return [];
  return text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => {
    const [ref, oid, symref] = line.split('\0');
    if (!ref?.startsWith('refs/heads/') || !oid || !objectId.test(oid) || symref === undefined) {
      throw new Error('Invalid local reference');
    }
    const name = ref.slice(11);
    return { name, oid, unsafe: !!symref || !safeName(name) };
  });
}

export async function inspect(repo: Repository, signal?: AbortSignal): Promise<Inspection> {
  const [branches, usage, filters, markers] = await Promise.all([
    localBranches(repo, signal), occupied(repo, signal),
    run(repo.root, ['config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.'], true, signal),
    Promise.all(reserved.map(name => exists(join(repo.dir, name)))),
  ]);
  for (const item of branches) item.occupied = usage.get(item.name);
  // Repository-defined filters can execute commands even during a status read.
  if (filters.split(/\r?\n/).some(line => line && !/^(system|global)\s+filter\.lfs\./i.test(line))) {
    return { head: await branchLabel(repo, signal), oid: '', branches, blocked: '仓库使用自定义文件过滤器，仅可查看分支' };
  }
  const raw = await run(repo.root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal',
    '--ignore-submodules=none', '--no-ahead-behind'], false, signal);
  const rows = raw.split('\0').filter(Boolean);
  const oid = rows.find(line => line.startsWith('# branch.oid '))?.slice(13) ?? '';
  const head = rows.find(line => line.startsWith('# branch.head '))?.slice(14) ?? '';
  const current = branches.find(item => item.name === head);
  let blocked: string | undefined;
  if (markers.some(Boolean)) blocked = 'Git 操作进行中，完成后再切换';
  else if (oid === '(initial)') blocked = '当前分支还没有提交';
  else if (head === '(detached)') blocked = 'HEAD 已分离，仅可查看分支';
  else if (!objectId.test(oid) || current?.oid !== oid || current.unsafe || current.occupied) blocked = '无法确认当前分支';
  else if (rows.some(line => !line.startsWith('# '))) blocked = '有未提交或未跟踪的文件，暂不能切换';
  return { head: head === '(detached)' ? '分离 HEAD' : head, oid, branches, blocked };
}

// A reviewed local branch object is the only input. No shell, checkout of
// remote names, auto-creation, force, stash, or ignored-file overwrite.
export async function switchBranch(repo: Repository, branch: Branch) {
  if (!safeName(branch.name) || branch.unsafe || branch.occupied || !objectId.test(branch.oid)) {
    throw new Error('Branch unavailable');
  }
  await run(repo.root, ['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', '--', branch.name]);
  const [head, oid] = await Promise.all([branchLabel(repo), run(repo.root, ['rev-parse', '--verify', 'HEAD'])]);
  if (head !== branch.name || oid.trim() !== branch.oid) throw new Error('Branch verification failed');
}

// Only used for the explicit handoff preview. No hooks, submodule traversal,
// lazy downloads, optional locks or repository-defined clean filters.
export async function projectStatus(repo: Repository, signal?: AbortSignal): Promise<string> {
  const filters = await run(repo.root, ['config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.'], true, signal);
  if (filters.split(/\r?\n/).some(line => line && !/^(system|global)\s+filter\.lfs\./i.test(line))) {
    throw new Error('Custom filters prevent a read-only status');
  }
  return run(repo.root, ['-c', 'filter.lfs.process=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.required=false',
    'status', '--porcelain=v2', '--branch', '-z', '--no-renames', '--untracked-files=all',
    '--ignore-submodules=all', '--no-ahead-behind', '--', '.'], false, signal);
}
