import { lstat, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { currentRepository, projectStatus, sameRepo } from '../../adapters/git/git-command.ts';
import { codexHome, resolveThread, type Workspace } from '../../adapters/local-session/thread-index.ts';
import { ownedRollout } from '../../adapters/local-session/usage-index.ts';
import type { QuotaOwner } from '../../contracts/quota.ts';
import type { ProjectFacts } from '../session-handoff/content.ts';
import { localPath } from './session-activity.ts';

function status(raw: string): Pick<ProjectFacts, 'branch' | 'commit' | 'changes'> {
  if (!raw.endsWith('\0')) return {};
  const paths = new Set<string>();
  let branch: string | undefined, commit: string | undefined;
  for (const line of raw.slice(0, -1).split('\0')) {
    if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(line)) return {};
    if (line.startsWith('# branch.head ')) {
      branch = line.slice(14);
      if (branch === '(detached)') branch = undefined;
    } else if (line.startsWith('# branch.oid ')) {
      const value = line.slice(13);
      if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) commit = value;
    } else if (!line.startsWith('# ')) {
      const file = /^(?:\? |1 (?:\S+ ){7}|u (?:\S+ ){9})(.+)$/.exec(line)?.[1];
      if (!file || file.includes('\\') || file.includes(':') ||
          file.split('/').some(part => !part || part === '.' || part === '..')) return {};
      paths.add(file);
    }
  }
  // No shortened list can be mistaken for the complete set.
  return { branch, commit, changes: paths.size <= 256 ? [...paths] : undefined };
}

// Only the verified project root qualifies. Never try sibling/child repos,
// a stale caller-supplied path, a parent checkout or a network share.
export async function readExtensionProjectFacts(workspace: Workspace, salt: string, owner: QuotaOwner | undefined,
    isCurrent: () => boolean, home = codexHome(), signal?: AbortSignal): Promise<ProjectFacts | null> {
  try {
    if (!salt || !owner?.binding || !owner.member || !isCurrent() || signal?.aborted) return null;
    const { threadId, rollout, cwd } = workspace;
    const { binding, member } = owner;
    const base = await realpath(home);
    const valid = () => !signal?.aborted && isCurrent() === true && binding === owner.binding &&
      member === owner.member && workspace.threadId === threadId && workspace.rollout === rollout && workspace.cwd === cwd;
    async function bound() {
      if (!valid()) return false;
      const resolved = await resolveThread(threadId, base);
      return valid() && resolved.state === 'bound' && resolved.workspace.cwd === cwd &&
        resolved.workspace.rollout === rollout && ownedRollout(base, salt, { binding, member }, threadId, rollout);
    }
    if (!localPath(cwd) || !await bound() || await realpath(cwd) !== cwd || !valid()) return null;
    const facts: ProjectFacts = { root: cwd, name: basename(cwd),
      environment: '插件宿主 ' + process.platform + ' ' + process.arch + ' · Node.js ' + process.versions.node +
        '，项目运行环境待核实' };
    try {
      const entry = await lstat(join(cwd, '.git'));
      if (!valid() || (!entry.isFile() && !entry.isDirectory())) return null;
      const repo = await currentRepository(cwd, signal);
      if (repo.root !== cwd || !valid()) return null;
      const git = status(await projectStatus(repo, signal));
      if (!valid() || !sameRepo(repo, await currentRepository(cwd, signal))) return null;
      // Submodule contents were deliberately not inspected.
      try { await lstat(join(cwd, '.gitmodules')); delete git.changes; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') delete git.changes; }
      Object.assign(facts, git);
    } catch {
      // Non-Git projects, unsupported filters and unavailable Git retain only
      // the verified project identity. Never include command errors or output.
    }
    if (!await bound() || !valid() || await realpath(cwd) !== cwd || !valid()) return null;
    return { ...facts, checkedAt: new Date().toISOString() };
  } catch { return null; }
}
