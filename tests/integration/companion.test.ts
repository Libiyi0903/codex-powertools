import test from 'node:test';
import assert from 'node:assert/strict';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import type { Page, Presentation, Reading } from '../../src/contracts/desktop-bridge.ts';
import { resolveThread, verifyCompletedTurn, verifyWorkspaceIndex } from '../../src/adapters/local-session/thread-index.ts';
import type { Resolution } from '../../src/adapters/local-session/thread-index.ts';
import { localEndpoint } from '../../src/adapters/desktop/desktop-debug-transport.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { appendFile, copyFile, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import type { GitAction } from '../../src/contracts/git.ts';
import { QuotaService } from '../../src/backend/quota/quota-controller.ts';

const owner = { binding: 'workspace', member: 'user' };
const verified = { member: owner.member, subject: 'demo', personal: {
  availableCount: null, ordinaryUsageAllowed: null, details: 'missing' as const, credits: [],
} };
const resolve = async (threadId: string): Promise<Resolution> => ({
  state: 'bound', workspace: { threadId, label: threadId === threadA ? 'Alpha' : 'Bravo', cwd: 'not-for-output', rollout: '' },
});

class FakePage implements Page {
  reading: Reading = { state: 'identified', revision: 1, threadId: threadA };
  marker: string | null = null;
  metrics: Presentation['metrics'];
  quota: Presentation['quota'];
  disposed = 0;
  calls = 0;
  failure = false;
  hidden = false;
  switchTo(id: string | null) {
    this.reading = { state: id ? 'identified' : 'no-thread', revision: this.reading.revision + 1, threadId: id };
    this.marker = null;
    this.metrics = undefined;
    this.quota = undefined;
  }
  async sample() {
    if (this.failure) throw new Error('document reloaded');
    return this.reading;
  }
  async present(value: Presentation) {
    this.calls++;
    const accepted = value.revision === this.reading.revision && value.threadId === this.reading.threadId;
    if (accepted) { this.marker = value.label; this.metrics = value.metrics; this.quota = value.quota; }
    return { accepted, visible: accepted && !this.hidden && !!(this.marker || this.quota) };
  }
  async dispose() { this.marker = null; this.disposed++; }
}

test('a manual refresh during first binding cannot be replaced by desktop prefetch', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'Alpha');
  const page = new FakePage();
  page.reading.quotaOwner = owner;
  page.reading.refreshQuota = true;
  const requests: boolean[] = [];
  const quota = new QuotaService({
    binding: () => owner.binding,
    stamp: () => 'one',
    async read(_signal, desktop) {
      requests.push(!!desktop);
      return { state: 'ready', verified, windows: [{ minutes: 300, remaining: 37, resetsAt: null }] };
    },
  });
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => resolveThread(id, home), quota);
  t.after(() => app.stop());
  await app.tick();
  assert.deepEqual(requests, [false]);
});

test('quota survives a draft but never a login change, and thread readings stay separate', async t => {
  const home = await tempdir(t);
  await makeSession(home, threadA, 'Alpha');
  await makeSession(home, threadB, 'Bravo');
  let calls = 0, stamp = 'first';
  const quota = new QuotaService({
    binding: () => owner.binding,
    stamp: () => stamp,
    async read() {
      calls++;
      return { state: 'ready', verified, windows: [{ minutes: 300, remaining: 70, resetsAt: null },
        { minutes: 10080, remaining: 50, resetsAt: null }] };
    },
  });
  const page = new FakePage();
  page.reading.quotaOwner = owner;
  const lookups: string[] = [];
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => {
    lookups.push(id);
    return resolveThread(id, home);
  }, quota);
  t.after(() => app.stop());
  await app.tick();
  await app.tick();
  const first = page.quota;
  assert.equal(first?.state, 'ready');
  assert.ok(page.metrics);
  page.switchTo(null);
  assert.deepEqual((await app.tick()).counts, { 'quota-only': 1 });
  assert.equal(page.quota, first);
  assert.equal(page.marker, null);
  assert.equal(page.metrics, undefined);
  assert.deepEqual(lookups, [threadA]);
  page.switchTo(threadB);
  await app.tick();
  assert.equal(calls, 1);
  assert.equal(page.quota, first);
  assert.equal(page.marker, 'Bravo');
  page.switchTo(null);
  await app.tick();
  stamp = 'second';
  assert.deepEqual((await app.tick()).counts, { 'quota-only': 1 });
  assert.deepEqual(page.quota, { state: 'loading' });
  assert.equal(calls, 2);
  assert.deepEqual(lookups, [threadA, threadB]);
  await app.tick();
  const second = page.quota;
  assert.equal(second?.state, 'ready');
  assert.notEqual(second, first);
  page.switchTo(threadA);
  await app.tick();
  assert.equal(page.quota, second);
  assert.equal(calls, 2);
});

test('missing or conflicting composers and invalid thread IDs never request or display quota', async t => {
  const page = new FakePage();
  let samples = 0;
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, resolve, {
    sample: () => { samples++; return { state: 'loading' }; }, clear: () => {},
  });
  t.after(() => app.stop());
  for (const state of ['no-composer', 'ambiguous-composer', 'ambiguous-thread', 'unsupported-id'] as const) {
    page.reading = { state, revision: page.reading.revision + 1, threadId: null };
    assert.deepEqual((await app.tick()).counts, { [state]: 1 });
  }
  assert.equal(samples, 0);
  assert.equal(page.calls, 0);
});

test('a lost composer document clears quota even if a utility page stays open', async t => {
  const primary = new FakePage(), utility = new FakePage();
  utility.reading = { state: 'no-composer', revision: 1, threadId: null };
  let clears = 0;
  const app = new Companion({ list: async () => ['primary', 'utility'],
    attach: async id => id === 'primary' ? primary : utility }, resolve, {
      sample: () => ({ state: 'loading' }), clear: () => { clears++; },
    });
  t.after(() => app.stop());
  await app.tick();
  utility.failure = true;
  await app.tick();
  assert.equal(clears, 0);
  primary.failure = true;
  await app.tick();
  assert.equal(clears, 1);
});

test('quota stays visible while the first rollout is missing and binding retries without a host poll', async t => {
  const home = await tempdir(t);
  const page = new FakePage();
  const quota = { state: 'ready' as const, windows: [{ minutes: 300, remaining: 31, resetsAt: null }], checkedAt: 1 };
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => resolveThread(id, home),
    { sample: () => quota, clear: () => {} });
  t.after(() => app.stop());
  page.switchTo(null);
  assert.equal((await app.tick()).counts['quota-only'], 1);
  assert.equal(page.quota, quota);
  page.switchTo(threadA);
  assert.equal((await app.tick()).counts['not-found'], 1);
  assert.equal(page.quota, quota);
  assert.equal(page.marker, null);
  assert.equal(page.metrics, undefined);
  await makeSession(home, threadA, 'Alpha');
  for (let i = 0; i < 25 && !page.marker; i++) await wait(20);
  assert.equal(page.marker, 'Alpha');
  assert.equal(page.quota, quota);
});

class GitPage extends FakePage {
  git: Presentation['git'];
  seq = 0;
  desktopTask: NonNullable<Reading['desktopTask']> = { task: 'idle', epoch: 1 };
  action(kind: GitAction['kind'], id?: string) {
    this.reading.gitAction = { kind, id, seq: ++this.seq };
  }
  override async sample() {
    const reading = { ...await super.sample(), desktopTask: this.desktopTask };
    delete this.reading.gitAction;
    return reading;
  }
  override async present(value: Presentation) {
    const result = await super.present(value);
    if (result.accepted) this.git = value.git;
    return result;
  }
  async taskStatus(id: string, revision: number) {
    return id === this.reading.threadId && revision === this.reading.revision ? this.desktopTask : null;
  }
  async validGit(id: string, revision: number, seq: number, taskEpoch?: number, historyVerified?: boolean) {
    const status = await this.taskStatus(id, revision);
    return !!status && this.seq === seq && (taskEpoch === undefined || (status.epoch === taskEpoch &&
      (status.task === 'idle' || (historyVerified === true && status.task === 'unknown' && status.historyTurn !== undefined))));
  }
}

test('without an idle notification only an indexed, current completion can unlock a branch switch', async t => {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'recovery');
  const git = await makeRepo(cwd);
  const row = (type: string, turn_id: string) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id } }) + '\n';
  await appendFile(file, row('task_started', 'one') + row('task_complete', 'one'));
  const size = (await stat(file)).size;
  const index = new DatabaseSync(join(home, 'state_5.sqlite'));
  index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
  index.prepare('INSERT INTO threads VALUES (?, ?, 0)').run(threadA, file);
  index.close();
  function history(write: (db: DatabaseSync) => void) {
    const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
    try { write(db); } finally { db.close(); }
  }
  history(db => {
    db.exec('CREATE TABLE thread_turns(thread_id, turn_id, status, completed_at, rollout_end_byte_offset, rollout_ordinal);' +
      'CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
    db.prepare("INSERT INTO thread_turns VALUES (?, 'one', 'completed', 1, ?, 1)").run(threadA, size);
    db.prepare('INSERT INTO thread_history_projection_state VALUES (?, ?)').run(threadA, size - 1);
  });
  const page = new GitPage();
  page.desktopTask = { task: 'unknown', epoch: 1, historyTurn: null };
  let checks = 0;
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => resolveThread(id, home),
    undefined, undefined, undefined, undefined, w => verifyWorkspaceIndex(w, home), (w, turn, bytes) => {
      checks++;
      return verifyCompletedTurn(w, turn, bytes, home);
    });
  t.after(() => app.stop());
  async function sync() {
    for (let i = 0; i < 40; i++) {
      await app.tick();
      if (page.git?.seq === page.seq && !page.git.waiting) return page.git;
      await wait(50);
    }
    return assert.fail('No Git response');
  }
  await sync();
  assert.equal(checks, 0);
  page.action('list');
  assert.match((await sync()).blocked!, /无法确认/);
  history(db => db.prepare('UPDATE thread_history_projection_state SET next_rollout_byte_offset=?').run(size));
  assert.equal((await sync()).blocked, undefined);
  page.desktopTask = { task: 'unknown', epoch: 2 };
  assert.match((await sync()).blocked!, /无法确认/);
  page.desktopTask = { task: 'unknown', epoch: 3, historyTurn: 'other' };
  assert.match((await sync()).blocked!, /无法确认/);
  page.desktopTask = { task: 'unknown', epoch: 4, historyTurn: 'one' };
  const item = (await sync()).branches?.find(b => b.name === 'feature/search');
  assert.ok(item);
  page.action('prepare', item.id);
  const review = (await sync()).review;
  assert.ok(review);
  history(db => db.prepare("INSERT INTO thread_turns VALUES (?, 'two', 'inProgress', NULL, NULL, 2)").run(threadA));
  page.action('confirm', review.id);
  assert.match((await sync()).blocked!, /无法确认/);
  assert.equal(git('branch', '--show-current'), 'main');
  history(db => db.exec('DELETE FROM thread_turns WHERE rollout_ordinal=2'));
  page.action('prepare', item.id);
  const next = (await sync()).review;
  assert.ok(next);
  page.desktopTask = { task: 'busy', epoch: 5 };
  page.action('confirm', next.id);
  assert.match((await sync()).blocked!, /执行中/);
  assert.equal(git('branch', '--show-current'), 'main');
  page.desktopTask = { task: 'unknown', epoch: 6, historyTurn: null };
  page.action('prepare', item.id);
  const fresh = (await sync()).review;
  assert.ok(fresh);
  page.action('confirm', fresh.id);
  await sync();
  assert.equal(git('branch', '--show-current'), 'feature/search');
  await appendFile(file, row('task_started', 'two'));
  assert.match((await sync()).blocked!, /执行中/);
});

test('a cold draft can refresh account quota without resolving a session or mounting Git', async t => {
  const page = new GitPage();
  page.switchTo(null);
  page.reading.quotaOwner = owner;
  let reads = 0, lookups = 0;
  const quota = new QuotaService({
    binding: () => owner.binding,
    stamp: () => 'one',
    async read() {
      reads++;
      return { state: 'ready', verified, windows: [{ minutes: 300, remaining: 80 - reads, resetsAt: null }] };
    },
  }, () => 100);
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => {
    lookups++;
    return resolve(id);
  }, quota);
  t.after(() => app.stop());
  assert.deepEqual((await app.tick()).counts, { 'quota-only': 1 });
  assert.deepEqual(page.quota, { state: 'loading' });
  page.hidden = true;
  assert.deepEqual((await app.tick()).counts, { 'quota-hidden': 1 });
  assert.deepEqual(page.quota, { state: 'ready', checkedAt: 100, windows: [{ minutes: 300, remaining: 79, resetsAt: null }] });
  assert.equal(reads, 1);
  page.hidden = false;
  page.reading.refreshQuota = true;
  assert.deepEqual((await app.tick()).counts, { 'quota-only': 1 });
  delete page.reading.refreshQuota;
  assert.deepEqual(page.quota, { state: 'ready', checkedAt: 100, refreshing: true,
    windows: [{ minutes: 300, remaining: 79, resetsAt: null }] });
  await app.tick();
  assert.deepEqual(page.quota, { state: 'ready', checkedAt: 100, windows: [{ minutes: 300, remaining: 78, resetsAt: null }] });
  assert.equal(reads, 2);
  assert.equal(lookups, 0);
  assert.equal(page.marker, null);
  assert.equal(page.metrics, undefined);
  assert.equal(page.git, undefined);
});

test('a pending local composer only gets metrics for the matching latest turn and never gets Git', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadB, 'Bravo');
  const page = new GitPage();
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => resolveThread(id, home),
    { sample: () => ({ state: 'loading' }), clear: () => {} });
  t.after(() => app.stop());
  const started = (turn_id: string) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id } }) + '\n';
  const turn = '019cf000-0000-7000-8000-000000000078';
  page.switchTo(null);
  page.reading.pending = { threadId: threadB, turnId: turn };
  assert.equal((await app.tick()).counts['quota-only'], 1);
  assert.equal(page.metrics, undefined);
  await appendFile(file, started(turn));
  assert.equal((await app.tick()).counts.bound, 1);
  assert.equal(typeof page.metrics, 'object');
  assert.equal(page.marker, null);
  assert.equal(page.git, undefined);
  await appendFile(file, started(threadA));
  assert.equal((await app.tick()).counts['quota-only'], 1);
  assert.equal(page.metrics, undefined);
  assert.equal(page.git, undefined);
  page.switchTo(threadB);
  assert.equal((await app.tick()).counts.bound, 1);
  assert.equal(page.marker, 'Bravo');
});

test('two bound conversations in one worktree prevent switching while either is busy', async t => {
  const home = await tempdir(t);
  const a = await makeSession(home, threadA, 'shared');
  const b = await makeSession(home, threadB, 'shared');
  const git = await makeRepo(a.cwd);
  const row = (type: string) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 'x' } }) + '\n';
  const olderStart = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'older' } }) + '\n';
  await appendFile(a.file, olderStart + row('task_started') + row('task_complete'));
  await appendFile(b.file, row('task_started'));
  const first = new GitPage(), other = new GitPage();
  other.switchTo(threadB);
  let currentVersion = true;
  const app = new Companion({
    list: async () => ['a', 'b'], attach: async id => id === 'a' ? first : other,
  }, id => resolveThread(id, home), undefined, undefined, undefined, undefined,
  async workspace => workspace.threadId !== threadB || currentVersion);
  t.after(() => app.stop());
  async function sync() {
    for (let i = 0; i < 40; i++) {
      const summary = await app.tick();
      const open = !!other.reading.tracker?.open;
      assert.deepEqual(summary, { windows: 2, counts: open ? { bound: 1, 'no-composer': 1 } : { bound: 2 } });
      if (first.git && (open || other.git) && first.git.seq === first.seq && !first.git.waiting) return first.git;
      await wait(50);
    }
    return assert.fail('No Git response');
  }
  await sync();
  first.action('list');
  const item = (await sync()).branches?.find(b => b.name === 'feature/search');
  assert.ok(item);
  first.action('prepare', item.id);
  assert.match((await sync()).notice!, /另一窗口/);
  await appendFile(b.file, row('task_complete'));
  await sync();
  currentVersion = false; // The old file is still idle but is no longer active.
  first.action('prepare', item.id);
  assert.match((await sync()).notice!, /另一窗口/);
  currentVersion = true;
  first.action('prepare', item.id);
  const review = (await sync()).review;
  assert.ok(review);
  await appendFile(b.file, row('task_started'));
  first.action('confirm', review.id);
  assert.match((await sync()).notice!, /另一窗口/);
  // An independent page stops reading the other session. Its last known
  // worktree must still be protected until the window can verify idle again.
  other.switchTo(null);
  other.reading.state = 'no-composer';
  other.reading.tracker = { open: true, page: 'overview', serial: 1 };
  await sync();
  assert.equal(other.git, undefined);
  first.action('prepare', item.id);
  assert.match((await sync()).notice!, /另一窗口/);
  await appendFile(b.file, row('task_complete'));
  other.switchTo(threadB);
  await sync();
  first.action('prepare', item.id);
  assert.ok((await sync()).review);
  assert.equal(git('branch', '--show-current'), 'main');
});

test('multiple windows bind independently, reuse metadata, clear on close and emit only counts', async t => {
  const home = await tempdir(t);
  const first = await makeSession(home, threadA, 'Alpha');
  await makeSession(home, threadB, 'Bravo');
  await appendFile(first.file, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count',
    info: { model_context_window: 100, last_token_usage: { input_tokens: 20, output_tokens: 2, total_tokens: 22 } } } }) + '\n');
  const pages = new Map([['win1', new FakePage()], ['win2', new FakePage()]]);
  const a = pages.get('win1')!, b = pages.get('win2')!;
  b.switchTo(threadB);
  let reads = 0;
  const app = new Companion({
    list: async () => [...pages.keys()], attach: async id => pages.get(id)!,
  }, async id => { reads++; return resolveThread(id, home); });
  assert.deepEqual(await app.tick(), { windows: 2, counts: { bound: 2 } });
  assert.equal(a.marker, 'Alpha');
  assert.equal(b.marker, 'Bravo');
  assert.ok(a.metrics && typeof a.metrics === 'object' && a.metrics.used === 22);
  assert.ok(b.metrics && typeof b.metrics === 'object' && b.metrics.used === null);
  await app.tick();
  assert.equal(reads, 2);
  a.switchTo(threadB);
  await app.tick();
  assert.deepEqual(a.metrics, b.metrics);
  a.switchTo(null);
  assert.deepEqual((await app.tick()).counts, { 'no-thread': 1, bound: 1 });
  pages.delete('win1');
  await app.tick();
  assert.equal(a.disposed, 1);
  assert.equal(b.marker, 'Bravo');
  await app.stop();
  assert.equal(b.marker, null);
  assert.equal(b.disposed, 1);
});

test('an open page follows a new rollout version even if the original is still readable', async t => {
  const home = await tempdir(t);
  const { file } = await makeSession(home, threadA, 'project');
  const reading = (input: number, output: number) => JSON.stringify({ type: 'event_msg', payload: {
    type: 'token_count', info: { model_context_window: 1000, last_token_usage: {
      input_tokens: input, output_tokens: output, total_tokens: input + output,
    } },
  } }) + '\n';
  await appendFile(file, reading(580, 1));
  const page = new FakePage();
  const app = new Companion({ list: async () => ['p'], attach: async () => page }, id => resolveThread(id, home));
  t.after(() => app.stop());
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const index = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    index.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER)');
    const point = index.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,0)');
    point.run(threadA, file);
    await app.tick();
    const used = () => typeof page.metrics === 'object' ? page.metrics.used : null;
    assert.equal(used(), 581);
    const next = file.replace('.jsonl', '_' + threadB + '.jsonl');
    point.run(threadA, next);
    now += 2100;
    await app.tick();
    assert.equal(used(), null);
    await copyFile(file, next);
    await appendFile(next, reading(938, 5));
    now += 1000;
    await app.tick();
    assert.equal(used(), 943);
    point.run(threadA, file);
    now += 2100;
    await app.tick();
    assert.equal(used(), 581);
  } finally { index.close(); }
});

test('a delayed result cannot overwrite a newer A → B → A navigation', async () => {
  const page = new FakePage();
  const start = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const app = new Companion({ list: async () => ['id'], attach: async () => page }, async id => {
    start.resolve();
    await gate.promise;
    return resolve(id);
  });
  const first = app.tick();
  await start.promise;
  assert.equal(first, app.tick());
  page.switchTo(threadB);
  page.switchTo(threadA);
  gate.resolve();
  assert.equal((await first).counts.switching, 1);
  assert.equal(page.marker, null);
  await app.tick();
  assert.equal(page.marker, 'Alpha');
  await app.stop();
});

test('a page reload detaches the old binding and attaches on the next poll', async () => {
  const page = new FakePage(), other = new FakePage();
  other.switchTo(threadB);
  let attachCount = 0;
  const app = new Companion({ list: async () => ['id'], attach: async () => attachCount++ ? other : page }, resolve);
  await app.tick();
  page.failure = true;
  assert.equal((await app.tick()).counts.reconnecting, 1);
  assert.equal(page.disposed, 1);
  assert.equal((await app.tick()).counts.bound, 1);
  assert.equal(other.marker, 'Bravo');
  await app.stop();
});

test('a resolver finishing after shutdown cannot write back to a page', async () => {
  const page = new FakePage();
  const start = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const app = new Companion({ list: async () => ['id'], attach: async () => page }, async id => {
    start.resolve(); await gate.promise; return resolve(id);
  });
  const tick = app.tick();
  await start.promise;
  await app.stop();
  gate.resolve();
  await tick;
  assert.equal(page.calls, 0);
  assert.equal(page.marker, null);
});

test('only one local, browser-scoped endpoint on the verified port is accepted', () => {
  const url = 'ws://127.0.0.1:43210/devtools/browser/00000000-0000-0000-0000-000000000000';
  assert.equal(localEndpoint(43210, url), url);
  for (const bad of [
    url.replace('127.0.0.1', 'localhost'), url.replace('43210', '432100'),
    url.replace('43210', '43211'), url.replace('browser', 'page'), url + '?extra', url + '/..',
  ]) assert.throws(() => localEndpoint(43210, bad));
});
