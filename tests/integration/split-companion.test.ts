import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import type { ComposerReading, Page, Presentation, Reading } from '../../src/contracts/desktop-bridge.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

function splitPage() {
  const panes: ComposerReading[] = [threadA, threadB].map((threadId, i) => ({
    paneId: i + 1, revision: i + 1, threadId, state: 'identified', desktopTask: { task: 'idle', epoch: 1 },
  }));
  const frames = new Map<number, Presentation>();
  const account: Pick<Reading, 'quotaEpoch' | 'quotaOwner' | 'refreshQuota'> = {};
  const find = (id: string | null, rev: number) => panes.find(p => p.threadId === id && p.revision === rev);
  const page: Page = {
    async sample() {
      const reading = structuredClone({ ...panes[0]!, ...account, panes: panes.slice(1) });
      for (const pane of panes) delete pane.gitAction;
      delete account.refreshQuota;
      return reading;
    },
    async present(frame) {
      const target = find(frame.threadId, frame.revision);
      if (target) frames.set(frame.revision, frame);
      return { accepted: !!target, visible: !!target && !!(frame.label || frame.quota) };
    },
    async dispose() { frames.clear(); },
  };
  return { panes, frames, account, page, find, desktop: { list: async () => ['one'], attach: async () => page } };
}

function row(type: string, fields = {}) {
  return JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 't', ...fields } }) + '\n';
}

test('two panes in one window keep their own rollout, speed and context through reorder and close', async t => {
  const home = await tempdir(t);
  const a = await makeSession(home, threadA, 'Alpha');
  const b = await makeSession(home, threadB, 'Bravo');
  const usage = (total_tokens: number, output_tokens: number) => row('token_count', {
    info: { model_context_window: 1000, last_token_usage: { input_tokens: total_tokens - output_tokens, output_tokens, total_tokens } },
  });
  const message = (tokens: number) => row('item_completed', { item: { type: 'AgentMessage', id: 'reply' },
    started_at_ms: 1000, completed_at_ms: 2000, content_token_count: tokens });
  await appendFile(a.file, row('task_started') + message(23) + usage(123, 23) + row('task_complete'));
  await appendFile(b.file, row('task_started') + message(67) + usage(567, 67));
  const { desktop, panes, frames } = splitPage();
  const lookups: string[] = [];
  const app = new Companion(desktop, id => { lookups.push(id); return resolveThread(id, home); });
  t.after(() => app.stop());
  const check = (revision: number, label: string, used: number, speed: number, turns: number) => {
    const frame = frames.get(revision);
    assert.equal(frame?.label, label);
    assert.ok(typeof frame.metrics === 'object');
    assert.deepEqual([frame.metrics.used, frame.metrics.speed, frame.metrics.turns], [used, speed, turns]);
  };
  const side = panes.pop()!;
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 } });
  panes.push(side);
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 }, split: { bound: 2 } });
  check(1, 'Alpha', 123, 23, 1);
  check(2, 'Bravo', 567, 67, 0);
  await appendFile(b.file, usage(777, 67) + row('task_complete'));
  panes.reverse();
  frames.clear();
  await app.tick();
  check(1, 'Alpha', 123, 23, 1);
  check(2, 'Bravo', 777, 67, 1);
  panes.pop();
  frames.clear();
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 } });
  assert.deepEqual([...frames.keys()], [2]);
  check(2, 'Bravo', 777, 67, 1);
  assert.deepEqual(lookups, [threadA, threadB]);
});

test('split only counts actual panes, including hidden or failed controls, without reporting their identities', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'Alpha');
  await makeSession(home, threadB, 'Bravo');
  const { desktop, panes, page, frames } = splitPage();
  panes.unshift({ paneId: 0, revision: 3, state: 'no-composer', threadId: null });
  const original = page.present;
  let fail = false;
  page.present = async frame => {
    if (frame.threadId !== threadB) return original(frame);
    if (fail) throw new Error('Side pane detached');
    return { accepted: true, visible: false };
  };
  const app = new Companion(desktop, id => resolveThread(id, home));
  t.after(() => app.stop());
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 }, split: { bound: 1, 'bound-hidden': 1 } });
  frames.clear();
  fail = true;
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 }, split: { bound: 1, reconnecting: 1 } });
  assert.equal(frames.get(1)?.label, 'Alpha');
  panes.pop();
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 } });
});

test('an empty main slot never hides a right-only composer binding error', async t => {
  const { desktop, panes } = splitPage();
  panes[0] = {paneId: 0, revision: 3, state: 'no-composer', threadId: null};
  const app = new Companion(desktop, async () => ({state:'unavailable'}));
  t.after(() => app.stop());
  assert.deepEqual((await app.tick()).counts, {unavailable: 1});
  panes[1] = {paneId: 1, revision: 4, state: 'ambiguous-thread', threadId: null};
  assert.deepEqual((await app.tick()).counts, {'ambiguous-thread': 1});
});

test('one failed lookup or stale side reply does not detach the other pane', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'Alpha');
  await makeSession(home, threadB, 'Bravo');
  const { desktop, panes, frames } = splitPage();
  const side = panes[1]!;
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const app = new Companion(desktop, async id => {
    if (id === threadB) {
      if (side.revision === 2) throw new Error('unavailable side rollout');
      started.resolve();
      await finish.promise;
    }
    return resolveThread(id, home);
  });
  t.after(() => app.stop());
  assert.deepEqual((await app.tick()).split, { bound: 1, unavailable: 1 });
  assert.equal(frames.get(1)?.label, 'Alpha');
  assert.equal(frames.get(2)?.metrics, undefined);
  side.revision = 3;
  frames.clear();
  const pending = app.tick();
  await Promise.race([started.promise, pending.then(() => assert.fail('side lookup missing'))]);
  // The same thread reopened before its old reader finished.
  side.revision = 4;
  finish.resolve();
  assert.deepEqual((await pending).split, { bound: 1, switching: 1 });
  assert.equal(frames.get(1)?.label, 'Alpha');
  assert.equal(frames.has(3), false);
  assert.equal(frames.has(4), false);
  await app.tick();
  assert.equal(frames.get(4)?.label, 'Bravo');
});

test('an unverified main draft never borrows the side session or prevents it from binding', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadB, 'Bravo');
  const { desktop, frames, panes } = splitPage();
  panes[0] = { paneId: 1, revision: 3, state: 'no-thread', threadId: null };
  const lookups: string[] = [];
  const app = new Companion(desktop, id => { lookups.push(id); return resolveThread(id, home); },
    { sample: () => ({ state: 'loading' }), clear() {} });
  t.after(() => app.stop());
  assert.deepEqual(await app.tick(), { windows: 1, counts: { bound: 1 }, split: { bound: 1, 'quota-only': 1 } });
  assert.equal(frames.get(3)?.label, null);
  assert.equal(frames.get(3)?.metrics, undefined);
  assert.equal(frames.get(3)?.quota?.state, 'loading');
  assert.equal(frames.get(2)?.label, 'Bravo');
  assert.deepEqual(lookups, [threadB]);
});

test('a manual refresh and account revocation each reach the document once and apply to both panes', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'Alpha');
  await makeSession(home, threadB, 'Bravo');
  const { desktop, frames, account } = splitPage();
  account.quotaOwner = { binding: 'workspace', member: 'first' };
  account.refreshQuota = true;
  let manual = 0, revocations = 0;
  const app = new Companion(desktop, id => resolveThread(id, home), {
    permits: owner => owner?.member === 'first',
    observe(changed) { if (changed) revocations++; },
    sample(refresh) {
      if (refresh) manual++;
      return { state: 'ready', checkedAt: 1, windows: [{ minutes: 300, remaining: 42, resetsAt: null }] };
    },
    clear() {},
  });
  t.after(() => app.stop());
  await app.tick();
  assert.equal(manual, 1);
  for (const rev of [1, 2]) assert.equal(frames.get(rev)?.quota?.state, 'ready');
  account.quotaEpoch = 1;
  account.quotaOwner = { binding: 'workspace', member: 'second' };
  frames.clear();
  await app.tick();
  assert.equal(revocations, 1);
  for (const rev of [1, 2]) assert.equal(frames.get(rev)?.quota?.state, 'identity');
});

test('Git checks the other pane in the same worktree before authorizing a branch review', async t => {
  const home = await tempdir(t);
  const a = await makeSession(home, threadA, 'shared');
  const b = await makeSession(home, threadB, 'shared');
  const git = await makeRepo(a.cwd);
  await appendFile(a.file, row('task_started') + row('task_complete'));
  await appendFile(b.file, row('task_started'));
  const { desktop, panes, page, find, frames } = splitPage();
  page.taskStatus = async (id, rev) => find(id, rev)?.desktopTask ?? null;
  page.validGit = async (id, rev, seq, epoch) => id === threadA && rev === 1 && seq === current && epoch === 1;
  const app = new Companion(desktop, id => resolveThread(id, home));
  t.after(() => app.stop());
  let current = 0;
  async function sync(kind?: 'list' | 'prepare', id?: string) {
    if (kind) panes[0]!.gitAction = { seq: ++current, kind, id };
    for (let i = 0; i < 60; i++) {
      await app.tick();
      const first = frames.get(1)?.git, second = frames.get(2)?.git;
      if (first?.seq === current && !first.waiting && second) {
        assert.notEqual(first.scope, second.scope);
        assert.equal(second.seq, 0);
        return first;
      }
      await wait(50);
    }
    return assert.fail('missing Git response');
  }
  await sync();
  const branch = (await sync('list')).branches?.find(item => item.name === 'feature/search');
  assert.ok(branch);
  const blocked = await sync('prepare', branch.id);
  assert.equal(blocked.review, undefined);
  assert.match(blocked.notice!, /另一对话/);
  await appendFile(b.file, row('task_complete'));
  await sync();
  assert.ok((await sync('prepare', branch.id)).review);
  assert.equal(git('branch', '--show-current'), 'main');
});
