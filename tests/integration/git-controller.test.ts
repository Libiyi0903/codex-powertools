import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { appendFile, cp, realpath, rename, writeFile, unlink } from 'node:fs/promises';
import { GitController } from '../../src/backend/git/git-controller.ts';
import type { GitAction } from '../../src/backend/git/git-controller.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { SessionActivity, localPath } from '../../src/backend/session/session-activity.ts';
import { makeSession, tempdir, threadA } from '../fixtures/metrics-fixtures.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { resolveThread, verifyWorkspaceIndex } from '../../src/adapters/local-session/thread-index.ts';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';

const event = (type: string, turn_id?: string) => ({ type: 'event_msg', payload: { type, turn_id } });

test('lifecycle only proves idle after a complete matched task, and never infers it from elapsed time', () => {
  const cwd = process.cwd(), log = new SessionActivity(cwd);
  const task = () => log.snapshot(true).task;
  assert.equal(task(), 'unknown');
  log.add(event('task_complete', 'past'));
  assert.equal(task(), 'unknown');
  log.add(event('task_started', 'a'));
  log.add(event('token_count'));
  assert.equal(task(), 'busy');
  log.add(event('turn_aborted', 'b'));
  assert.equal(task(), 'unknown');
  log.add(event('task_started', 'b'));
  log.skipped();
  log.add(event('task_complete', 'b'));
  assert.equal(task(), 'unknown');
  log.add(event('task_started', 'c'));
  log.add(event('task_started', 'd'));
  log.add(event('task_complete', 'd'));
  assert.equal(task(), 'busy');
  log.add(event('turn_aborted', 'c'));
  assert.equal(task(), 'idle');
  assert.equal(log.snapshot(false).task, 'unknown');
  log.add(event('user_message'));
  assert.equal(task(), 'unknown');
  log.add({ type: 'session_meta', payload: { cwd, runtime_workspace_roots: [cwd, cwd, 5] } });
  assert.deepEqual(log.snapshot(true).roots, [cwd]);
  log.add({ type: 'turn_context', payload: { cwd: join(cwd, 'next') } });
  assert.equal(log.snapshot(true).cwd, join(cwd, 'next'));
  log.add({ type: 'turn_context', payload: { cwd: 'unsafe' } });
  assert.equal(log.snapshot(true).cwd, '');
  if (process.platform === 'win32') {
    assert.equal(localPath('\\\\example\\share'), undefined);
    assert.equal(localPath('C:\\a:stream'), undefined);
    assert.equal(localPath('\\\\?\\C:\\project'), 'C:\\project');
  }
});

test('a completed latest turn can corroborate desktop idle despite an older unresolved start', () => {
  const log = new SessionActivity(process.cwd());
  log.add(event('task_started', 'older'));
  log.add(event('task_started', 'latest'));
  log.add(event('task_complete', 'latest'));
  assert.equal(log.snapshot(true).latestTask, 'idle');
  assert.equal(log.snapshot(true).task, 'busy');
  assert.equal(log.snapshot(false).latestTask, 'unknown');

  log.add(event('task_started', 'new'));
  log.add(event('turn_aborted', 'older'));
  assert.equal(log.snapshot(true).latestTask, 'busy');
  log.add(event('turn_aborted', 'new'));
  assert.equal(log.snapshot(true).latestTask, 'idle');
});

test('workspace index must still point to the exact active rollout', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'repo');
  const bound = await resolveThread(threadA, home);
  assert.equal(bound.state, 'bound');
  if (bound.state !== 'bound') return;
  assert.equal(await verifyWorkspaceIndex(bound.workspace, home), false);

  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, file);
    assert.equal(await verifyWorkspaceIndex(bound.workspace, home), true);
    db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(threadA);
    assert.equal(await verifyWorkspaceIndex(bound.workspace, home), false);
    db.prepare('UPDATE threads SET archived=0, rollout_path=? WHERE id=?').run(join(home, 'other.jsonl'), threadA);
    assert.equal(await verifyWorkspaceIndex(bound.workspace, home), false);
  } finally { db.close(); }
});

test('freshness guard rejects appends before the next poll, partial lines, corrupt records and a replaced rollout', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'Alpha');
  const match = await resolveThread(threadA, home);
  assert.ok(match.state === 'bound');
  const reader = new MetricsReader(match.workspace);
  const start = JSON.stringify(event('task_started', 'a'));
  const turn = start + '\n' + JSON.stringify(event('task_complete', 'a')) + '\n';
  await appendFile(file, turn);
  await reader.read();
  assert.equal(reader.activity().task, 'idle');
  assert.equal(await reader.isCurrent(), true);
  await appendFile(file, start.slice(0, 10));
  assert.equal(await reader.isCurrent(), false);
  await reader.read();
  assert.equal(reader.activity().task, 'unknown');
  assert.equal(await reader.isCurrent(), false);
  await appendFile(file, start.slice(10) + '\n');
  await reader.read();
  assert.equal(reader.activity().task, 'busy');
  await appendFile(file, 'broken\n');
  await reader.read();
  assert.equal(reader.activity().task, 'unknown');
  const generation = reader.activity().generation;
  await writeFile(file, 'broken\n');
  assert.equal(await reader.isCurrent(), false);
  assert.equal(await reader.read(), 'unavailable');
  assert.notEqual(reader.activity().generation, generation);
});

async function scenario(t: TestContext, multi = false) {
  const parent = await tempdir(t), cwd = join(parent, 'workspace');
  const path = multi ? join(cwd, 'repo-a') : cwd;
  const git = await makeRepo(path);
  if (multi) await makeRepo(join(cwd, 'repo-b'));
  const state: Parameters<GitController['sample']>[0] = { cwd, roots: [], task: 'idle', desktopEpoch: 1, generation: 1, epoch: 1 };
  let seq = 0;
  const opened: string[] = [];
  const gate = { check: async (_seq: number, _path?: string) => true };
  const ctl = new GitController((seq, path) => gate.check(seq, path), async p => { opened.push(p); });
  t.after(() => ctl.stop());
  async function act(kind?: GitAction['kind'], id?: string) {
    ctl.sample({ ...state }, kind && { kind, id, seq: ++seq });
    await ctl.settled();
    return ctl.view()!;
  }
  async function prepare() {
    const menu = await act('list');
    const item = menu.branches?.find(b => b.name === 'feature/search');
    assert.ok(item);
    const view = await act('prepare', item.id);
    assert.ok(view.review);
    assert.deepEqual([view.review.root, view.review.from, view.review.to], [path, 'main', item.name]);
    assert.equal(git('branch', '--show-current'), 'main');
    return view.review.id;
  }
  await act();
  return { git, opened, state, ctl, act, prepare, gate, path, parent };
}

test('an idle repository with only the current branch explains why there is no target', async t => {
  const s = await scenario(t);
  s.git('branch', '-d', 'feature/search', '修复/菜单');
  const menu = await s.act('list');
  assert.deepEqual(menu.branches?.map(branch => branch.name), ['main']);
  assert.equal(menu.blocked, '没有其他本地分支可切换');
});

test('multiple repositories require an explicit choice and opener only receives the verified folder', async t => {
  const s = await scenario(t, true);
  let view = await s.act('list');
  assert.equal(view.choices.length, 2);
  assert.equal(view.selected, undefined);
  assert.equal(view.branches, undefined);
  view = await s.act('choose', s.path);
  assert.equal(view.selected, undefined);
  view = await s.act('choose', view.choices.find(c => c.path === s.path)!.id);
  assert.equal(view.head, 'main');
  assert.equal(view.branches?.length, 3);
  await s.act('open', 'C:\\not-from-renderer');
  assert.deepEqual(s.opened, [s.state.cwd]);
  const ticket = await s.prepare();
  await makeRepo(join(s.state.cwd, 'repo-c'));
  view = await s.act('confirm', ticket);
  assert.equal(view.selected, undefined);
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('one-time confirmation handles cancel, replay, missing tokens and checks the exact active page', async t => {
  const s = await scenario(t);
  const first = await s.prepare();
  await s.act('close');
  await s.act('confirm', first);
  await s.act('confirm', 'feature/search');
  const second = await s.prepare();
  s.gate.check = async () => false;
  assert.match((await s.act('confirm', second)).notice!, /变化/);
  s.gate.check = async () => true;
  await s.act('confirm', second);
  const valid = await s.prepare();
  const switched = await s.act('confirm', valid);
  assert.equal(switched.head, 'feature/search');
  assert.equal(switched.review, undefined);
  assert.match(switched.notice!, /已切换/);
  s.git('switch', 'main');
  await s.act('confirm', valid);
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('unknown tasks, active tasks, a new completed turn and expired confirmations never switch', async t => {
  const s = await scenario(t);
  s.state.task = 'unknown';
  let menu = await s.act('list');
  assert.match(menu.blocked!, /无法确认任务/);
  assert.equal((await s.act('prepare', menu.branches![0]!.id)).review, undefined);
  s.state.task = 'busy';
  assert.match((await s.act('list')).blocked!, /执行中/);
  s.state.task = 'idle';
  const first = await s.prepare();
  s.state.epoch += 2;
  await s.act('confirm', first);
  const second = await s.prepare();
  const time = Date.now() + 46000;
  const mock = t.mock.method(Date, 'now', () => time);
  try { await s.act('confirm', second); } finally { mock.mock.restore(); }
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('confirmation rechecks dirt, target commit, source commit and occupancy', async t => {
  const s = await scenario(t);
  let ticket = await s.prepare();
  const file = join(s.path, 'local-file');
  await writeFile(file, 'new');
  assert.match((await s.act('confirm', ticket)).blocked!, /未跟踪/);
  await unlink(file);
  ticket = await s.prepare();
  s.git('commit', '--allow-empty', '-m', 'advance');
  assert.match((await s.act('confirm', ticket)).notice!, /变化/);
  ticket = await s.prepare();
  s.git('branch', '-f', 'feature/search', 'HEAD');
  assert.match((await s.act('confirm', ticket)).notice!, /变化/);
  ticket = await s.prepare();
  s.git('worktree', 'add', join(s.parent, 'other tree'), 'feature/search');
  assert.match((await s.act('confirm', ticket)).notice!, /占用/);
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('lost window or assistant disposal during the final asynchronous guard invalidates the request', async t => {
  const s = await scenario(t);
  const ticket = await s.prepare();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  s.gate.check = async () => { entered.resolve(); return release.promise; };
  const operation = s.act('confirm', ticket);
  await entered.promise;
  await s.ctl.stop();
  release.resolve(true);
  await operation;
  assert.equal(s.ctl.view(), undefined);
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('replacing repository metadata at the same path invalidates confirmation even with identical refs', async t => {
  const s = await scenario(t);
  const ticket = await s.prepare();
  const original = join(s.path, '.git'), copy = join(s.parent, 'original-metadata');
  assert.equal(await realpath(original), join(s.parent, 'workspace', '.git'));
  assert.equal(await realpath(s.parent), s.parent);
  await rename(original, copy);
  await cp(copy, original, { recursive: true });
  assert.match((await s.act('confirm', ticket)).notice!, /变化/);
  assert.equal(s.git('branch', '--show-current'), 'main');
});

test('a new working directory or reader generation cannot carry over a prior approval', async t => {
  const s = await scenario(t);
  const ticket = await s.prepare();
  const before = s.ctl.view()!.scope;
  s.state.generation++;
  const reset = await s.act('confirm', ticket);
  assert.notEqual(reset.scope, before);
  assert.equal(reset.review, undefined);
  const another = await s.prepare();
  s.state.cwd = join(s.parent, 'another');
  const git2 = await makeRepo(s.state.cwd);
  assert.equal((await s.act('confirm', another)).review, undefined);
  assert.equal(s.git('branch', '--show-current'), 'main');
  assert.equal(git2('branch', '--show-current'), 'main');
});
