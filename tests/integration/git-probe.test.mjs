// Disposable local test only. No checkout, writes or hooks in the user's repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

test('Git exposes local branches, occupied worktrees and untracked changes', () => {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'codex-powertools-git-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Probe Fixture', '-c', 'user.email=probe@example.invalid', '-c', 'core.hooksPath=unused',
    ...args,
  ], { cwd: dir, windowsHide: true, encoding: 'utf8', env }).trim();
  try {
    git('init', '-q', '-b', 'main', 'repo');
    git('-C', 'repo', 'commit', '-qm', 'fixture', '--allow-empty');
    git('-C', 'repo', 'worktree', 'add', '-q', '-b', 'topic', '../worktree');
    assert.equal(git('-C', 'repo', 'branch', '--show-current'), 'main');
    assert.deepEqual(git('-C', 'repo', 'for-each-ref', '--format=%(refname:short)', 'refs/heads')
      .split(/\r?\n/), ['main', 'topic']);
    const trees = git('-C', 'repo', 'worktree', 'list', '--porcelain');
    assert.match(trees, /worktree [^\n]*[/\\]worktree\r?\nHEAD \w+\r?\nbranch refs\/heads\/topic/);
    const status = () => git('-C', 'repo', '--no-optional-locks', 'status', '--porcelain=v1', '-uall');
    assert.equal(status(), '');
    writeFileSync(join(dir, 'repo', 'draft'), 'test');
    assert.equal(status(), '?? draft');
  } finally {
    const target = realpathSync(dir);
    if (dirname(target) === parent && target === dir && basename(target).startsWith('codex-powertools-git-')) {
      rmSync(target, { recursive: true, force: true });
    }
  }
});
