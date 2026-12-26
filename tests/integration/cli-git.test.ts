import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { legacyBranch, localWorktree, probeGit } from '../../scripts/cli/git.ts';
import { render } from '../../scripts/statusline/render.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

test('legacy Git is detected by capability and does not receive worktree or switch probes', async () => {
  const calls: string[][] = [];
  const mode = await probeGit(async args => {
    calls.push(args);
    if (args.includes('--no-lazy-fetch')) throw new Error('unknown option');
    return 'git version 2.34.1\n';
  });
  assert.equal(mode, 'branch-only');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(args => args.at(-1)), ['--version', '--version']);
  assert.equal(await probeGit(async () => 'not git'), 'unavailable');
  assert.equal(await probeGit(async () => { throw new Error('timeout'); }), 'unavailable');
});

test('full status requires local-only fetch, NUL worktree records and protected switch options', async () => {
  const tree = 'or: git worktree list [-v | --porcelain [-z]]';
  const branch = 'usage: git switch\n--[no-]guess\n--[no-]overwrite-ignore\n--[no-]recurse-submodules';
  const mode = (trees: string, switches: string) => probeGit(async args => {
    if (args.at(-1) === '--version') return 'git version 2.49.1\n';
    assert.equal(args[0], '--no-lazy-fetch');
    assert.equal(args.at(-1), '-h');
    return args.includes('worktree') ? trees : switches;
  });
  assert.equal(await mode(tree, branch), 'full');
  assert.equal(await mode(tree.replace('-z', ''), branch), 'branch-only');
  assert.equal(await mode(tree, branch.replace('overwrite-ignore', 'force')), 'branch-only');
});

test('restricted symbolic-ref resolves nested and linked worktrees and never reports clean or detached status', async t => {
  const base = await tempdir(t), root = join(base, 'repo'), linked = join(base, 'other tree');
  const git = await makeRepo(root, linked);
  const nested = join(root, 'nested');
  await mkdir(nested);
  await writeFile(join(nested, 'untracked'), 'fixture');
  const { signal } = new AbortController();
  assert.equal(await legacyBranch(base, signal), null);
  assert.equal((await legacyBranch(linked, signal))?.name, 'occupied');
  const info = await legacyBranch(nested, signal);
  assert.deepEqual(info, { dir: join(root, '.git'), root, name: 'main' });
  const input = { thread: { id: 'test' } };
  assert.match(JSON.stringify(render(input, { kind: 'branch', name: info!.name })), /⎇ main —/);
  git('switch', 'feature/search');
  assert.equal((await legacyBranch(root, signal))?.name, 'feature/search');
  git('switch', '--detach');
  await assert.rejects(legacyBranch(root, signal), /Unknown branch/);
  await assert.rejects(legacyBranch(root, AbortSignal.abort()), { name: 'AbortError' });
});

test('restricted lookup rejects malformed worktree backlinks and metadata outside the checked tree', async t => {
  const base = await tempdir(t), root = join(base, 'worktree'), other = join(base, 'other');
  await mkdir(root);
  await mkdir(other);
  await writeFile(join(root, '.git'), 'gitdir: ' + other + '\n');
  await writeFile(join(other, 'gitdir'), join(base, 'wrong') + '\n');
  await writeFile(join(other, 'commondir'), '../..\n');
  await assert.rejects(legacyBranch(root, new AbortController().signal), /Unexpected worktree backlink/);
});

test('Linux explicit Git path rejects missing, relative, non-executable and shared paths without PATH fallback',
  { skip: process.platform !== 'linux' }, async t => {
    const base = await tempdir(t), tool = join(base, 'git'), cwd = join(base, 'worktree');
    await mkdir(cwd);
    await writeFile(tool, '#!/bin/sh\nexit 99\n');
    await chmod(tool, 0o600);
    const entry = new URL('../../scripts/cli/git.ts', import.meta.url).href;
    for (const path of [tool, 'git', join(base, 'missing', 'git'), '/mnt/hgfs/Robot/git']) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        'import { gitCapability } from ' + JSON.stringify(entry) + ';console.log(await gitCapability())'],
        { cwd, encoding: 'utf8', env: { ...process.env, POWERTOOLS_GIT_PATH: path }, timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'unavailable');
    }
    await symlink(base, join(cwd, '.git'));
    await assert.rejects(legacyBranch(cwd, new AbortController().signal), /Untrusted Git worktree/);
  });

test('Linux refuses shared gitfiles, symlinked HEAD and linked configuration before dispatching Git',
  { skip: process.platform !== 'linux' }, async t => {
    const base = await tempdir(t), branch = join(base, 'local'), other = join(base, 'other');
    const { signal } = new AbortController();
    await mkdir(other);
    await writeFile(join(other, '.git'), 'gitdir: /mnt/hgfs/Robot/repo/.git\n');
    await assert.rejects(localWorktree(other, signal), /Unverified Git path/);
    await mkdir(join(branch, '.git'), { recursive: true });
    await symlink('/mnt/hgfs/Robot/HEAD', join(branch, '.git', 'HEAD'));
    await assert.rejects(localWorktree(branch, signal), { code: 'ELOOP' });
    await symlink('/mnt/hgfs/Robot/config', join(branch, '.git', 'config'));
    await assert.rejects(localWorktree(branch, signal), /Unexpected metadata link/);
  });
