import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function gitAt(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Powertools Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', '-C', cwd, ...args], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    windowsHide: true, stdio: 'pipe', encoding: 'utf8',
  }).trim();
}

// Callers own a new, empty temporary root. No production project paths here.
export async function makeRepo(root: string, linked?: string) {
  await mkdir(root, { recursive: true });
  const command = (...args: string[]) => gitAt(root, ...args);
  command('init', '--initial-branch=main');
  command('config', '--local', 'core.autocrlf', 'false');
  await writeFile(join(root, 'base.txt'), 'temporary fixture\n');
  await writeFile(join(root, '.gitignore'), 'ignored.txt\n');
  command('add', 'base.txt', '.gitignore');
  command('commit', '-m', 'fixture');
  command('branch', 'feature/search');
  command('branch', '修复/菜单');
  if (linked) command('worktree', 'add', '-b', 'occupied', linked, 'main');
  return command;
}
