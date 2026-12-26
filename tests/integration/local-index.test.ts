import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { join, toNamespacedPath } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';
import { tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { LocalIndex, localOwner } from '../../src/adapters/local-session/usage-index.ts';
import { localSource } from '../../src/backend/overview/local-usage-controller.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';

const salt = 'random-session-key';
const owner = localOwner(salt, 'account-A', 'member-A');
const timestamp = new Date(Date.now() - 15_000).toISOString();
const at = Date.parse(timestamp);
function usage(response_id: string, turn_id: string, extra = {}) {
  return { timestamp, type: 'token_usage_record', payload: {
    thread_id: threadA, turn_id, response_id, model: 'gpt-6.3-astra',
    usage: { input_tokens: 40, cached_input_tokens: 10, cache_write_input_tokens: 0,
      output_tokens: 2, total_tokens: 42 }, ...extra,
  } };
}
function event(type: string, turn_id: string, extra = {}) {
  return { timestamp, type: 'event_msg', payload: { type, turn_id, ...extra } };
}
function context(turn_id: string, cwd: string, extra = {}) {
  return { timestamp, type: 'turn_context', payload: { turn_id, cwd, ...extra } };
}
function lines(...rows: unknown[]) { return rows.map(r => JSON.stringify(r) + '\n').join(''); }

async function fixture(t: TestContext) {
  // Node runs after hooks FIFO. Release both WAL handles before tempdir cleanup.
  t.after(() => { state.close(); history.close(); });
  const home = await tempdir(t);
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  state.exec('PRAGMA journal_mode=WAL; CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path, creator_account_id, creator_user_id)');
  history.exec('PRAGMA journal_mode=WAL; CREATE TABLE thread_turns (thread_id, turn_id, status, completed_at, duration_ms, error_json);' +
    'CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
  const index = new LocalIndex(home, salt, owner);
  function offset(length: number, version = threadA) {
    history.prepare('INSERT OR REPLACE INTO thread_history_projection_state VALUES (?, ?)').run(version, length);
  }
  function file(body: string, options: { archived?: boolean; version?: string; meta?: object; projected?: number } = {}) {
    const dir = options.archived ? join(home, 'archived_sessions') : join(home, 'sessions', '2026', '12', '19');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'rollout-2026-12-19T14-05-00-' + threadA +
      (options.version ? '_' + options.version : '') + '.jsonl');
    const text = lines({ type: 'session_meta', payload: { id: threadA, creator_account_id: 'account-A',
      creator_user_id: 'member-A', account_scoped: true, ...options.meta } }) + body;
    if (options.archived) writeFileSync(path + '.zst', zstdCompressSync(text));
    else writeFileSync(path, text);
    state.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,?,?)').run(threadA, toNamespacedPath(path), 'account-A', 'member-A');
    offset(options.projected ?? Buffer.byteLength(text), options.version);
    return options.archived ? path + '.zst' : path;
  }
  function turn(id: string, status = 'completed', version = threadA) {
    history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)').run(version, id, status,
      Math.floor(at / 1000), 4321, JSON.stringify({ codexErrorInfo: 'serverOverloaded', message: 'secret' }));
  }
  return { home, index, state, history, offset, file, turn };
}

test('active version, older generations and compressed archive use their own projection keys, without double counting', async t => {
  const { file, turn, index } = await fixture(t);
  file(lines(usage('a', 'old'), usage('a', 'old'), event('token_count', 'old', { total_tokens: 10000 }),
    event('task_started', 'forwarded'), event('turn_aborted', 'forwarded'),
    event('raw_response_completed', 'other', { guardian: {}, response_id: 'forwarded-only' })));
  turn('old', 'interrupted');
  file(lines(usage('b', 'new'), { type: 'compacted', payload: { compaction_response_id: 'b',
    latest_token_usage_record: usage('b', 'new') } }, usage('g', 'approval'),
    event('raw_response_completed', 'approval', { guardian: { private: 'secret' }, response_id: 'g' })),
  { archived: true, version: threadB, meta: { parent_thread_id: 'parent' } });
  turn('new', 'completed', threadB);
  turn('approval', 'completed', threadB);
  turn('failure-without-usage', 'failed', threadB);
  const data = await index.read(Date.now());
  assert.equal(data.partial, false);
  const w = summarizeLocal(data, Date.now()).ranges.week!;
  assert.deepEqual([w.requests, w.children, w.compactions, w.guardians, w.tokens, w.cache], [2, 1, 1, 1, 84, 20]);
  assert.deepEqual([w.completed, w.failed, w.interrupted], [1, 1, 1]);
  assert.deepEqual(w.errors[0], { status: 'failed', model: null, error: '服务繁忙',
    durationMs: 4321, at: Math.floor(at / 1000) * 1000 });
  assert.doesNotMatch(JSON.stringify(data), /secret|parent|old|approval|member-A|account-A|019cf000|rollout-/);
});

test('identical observations copied to a later version keep one response and one terminal event', async t => {
  const { file, turn, index } = await fixture(t);
  const body = lines(usage('r', 't'));
  file(body);
  turn('t');
  file(body, { version: threadB });
  turn('t', 'completed', threadB);
  const data = await index.read(Date.now());
  assert.deepEqual([data.partial, data.responses.length, data.turns.length], [false, 1, 1]);
});

test('projects match the exact turn, merge Windows path variants and distinguish same-name directories', async t => {
  const { file, turn, index } = await fixture(t);
  file(lines(context('a', 'C:\\Users\\private\\Repo'), usage('1', 'a'),
    context('b', '\\\\?\\c:\\users\\PRIVATE\\repo\\'), usage('2', 'b'),
    context('c', 'D:/private/Repo'), usage('3', 'c'),
    usage('4', 'd'), context('d', '/home/private/项目 A'),
    context('g', 'D:/private/项目 A'), usage('5', 'g'),
    event('raw_response_completed', 'g', { guardian: {}, response_id: '5' }),
    usage('6', 'e'), context('f', 'D:/private/未归属项目'), usage('7', 'f')),
  { archived: true, meta: { cwd: 'D:\\private\\header' } });
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) turn(id);
  const data = await index.read(Date.now());
  const names = data.responses.map(r => r.project);
  assert.equal(names[0], names[1]);
  assert.deepEqual([names[0], names[2]].sort(), ['Repo · 同名目录 A', 'Repo · 同名目录 B']);
  assert.deepEqual(names.slice(3), ['项目 A', undefined, undefined, '未归属项目 · 目录']);
  assert.doesNotMatch(JSON.stringify(data), /private|header|Users|[a-f0-9]{64}/i);
  assert.deepEqual(await index.read(Date.now()), data);
});

test('only a valid date in a Codex conversation directory qualifies the leaf, even with no name collision', async t => {
  const { file, turn, index } = await fixture(t);
  const cases = [
    ['C:/Users/private/Documents/Codex/2026-12-26/tun', 'tun · 2026/12/26'],
    ['\\\\?\\c:\\Users\\PRIVATE\\documents\\CODEX\\2026-12-26\\tun\\', 'tun · 2026/12/26'],
    ['C:/Users/private/Documents/Codex/2026-12-19/tun', 'tun · 2026/12/19'],
    ['D:/work/tun', 'tun'],
    ['C:/Users/private/Documents/Codex/2024-02-29/唯一', '唯一 · 2024/02/29'],
    ['C:/Users/private/Documents/Codex/2026-02-29/invalid', 'invalid'],
    ['C:/Users/private/Documents/Codex/2026-13-01/bad-month', 'bad-month'],
    ['C:/Users/private/Documents/Codex/2026-12-26/tun/nested', 'nested'],
    ['D:/private/2026-12-26/report', 'report'],
    ['D:/private/Documents/Codex/2026-12-26/unrelated', 'unrelated'],
    ['D:/private/未归属', '未归属 · 目录'],
  ] as const;
  file(lines(...cases.flatMap(([cwd], i) => [context(String(i), cwd), usage(String(i), String(i))])));
  for (const i of cases.keys()) turn(String(i));
  const data = await index.read(Date.now());
  assert.deepEqual(data.responses.map(r => r.project), cases.map(([, label]) => label));
  const summary = summarizeLocal(data, Date.now()).ranges.week!;
  assert.equal(summary.projects.length, cases.length - 1);
  assert.equal(summary.projects.find(p => p.project === 'tun · 2026/12/26')?.requests, 2);
  assert.equal(summary.requests, cases.length);
  assert.doesNotMatch(JSON.stringify(summary), /private|Users|Documents|member-A|account-A|[a-f0-9]{64}/i);
});

test('identically dated folders stay distinct across origin filters without disclosing their paths', async t => {
  const { file, turn, index } = await fixture(t);
  const ids = Array.from({ length: 27 }, (_, i) => String(i));
  file(lines(...ids.flatMap(id => [
    context(id, 'C:/Users/private-' + id + '/Documents/Codex/2026-12-26/report'),
    usage(id, id, { source: id === '0' ? 'cli' : 'desktop' }),
  ])));
  for (const id of ids) turn(id);
  const view = summarizeLocal(await index.read(Date.now()), Date.now(), undefined, true);
  const labels = view.ranges.week!.projects.map(p => p.project);
  assert.equal(labels.length, ids.length);
  assert.ok(labels.includes('report · 2026/12/26 · 同名目录 AA'));
  const cli = view.byOrigin!.cli.week!.projects;
  assert.equal(cli.length, 1);
  assert.ok(labels.includes(cli[0]!.project));
  assert.doesNotMatch(JSON.stringify(view), /private|Users|Documents|[a-f0-9]{64}/i);
});

test('missing, unsafe, foreign and conflicting contexts never reassign or discard a metered response', async t => {
  const { file, turn, index } = await fixture(t);
  const rejected = ['relative', 'C:\\', 'C:\\Users\\private', '/home/private', 'D:/member-A', 'D:/account-A',
    'D:/reports-for-member-A', '\\\\remote\\share\\private', 'C:\\private\\name@test.local', 'C:\\private\\a\u202eb'];
  file(lines(...rejected.flatMap((cwd, i) => [context(String(i), cwd), usage(String(i), String(i))]),
    context('foreign', 'D:/private', { thread_id: threadB }), usage('f', 'foreign'),
    context('changed', 'D:/private'), context('changed', 'D:/another'), usage('a', 'changed'),
    context('copy', 'D:/private'), usage('c', 'copy')));
  for (const id of [...rejected.keys(), 'foreign', 'changed', 'copy']) turn(String(id));
  file(lines(context('copy', 'D:/other'), usage('c', 'copy')), { version: threadB });
  turn('copy', 'completed', threadB);
  const data = await index.read(Date.now());
  assert.equal(data.partial, false);
  assert.equal(data.responses.length, rejected.length + 3);
  assert.ok(data.responses.every(r => r.project === undefined));
  assert.doesNotMatch(JSON.stringify(data), /private|member-A|account-A|another|other/);
});

test('only a matched start and end in the unprojected tail can repair an absent turn', async t => {
  const { file, index, turn, offset } = await fixture(t);
  file(lines(usage('o', 'root')));
  turn('root');
  const path = file(lines(event('task_started', 'root'), event('task_complete', 'root'),
    event('task_started', 'lag'), usage('a', 'lag'), event('task_complete', 'lag', { error: { message: 'secret' } }),
    event('task_complete', 'orphan'), usage('b', 'orphan'), event('task_started', 'open')),
  { version: threadB, projected: 10 });
  const diag: Record<string, number> = {};
  const data = await index.read(Date.now(), diag);
  assert.deepEqual([data.projectionLag, diag.terminalFallback, diag.missingTurn], [true, 1, 1]);
  assert.deepEqual(data.pendingUsageAt, [at]);
  assert.equal(data.missingUsageAt, undefined);
  assert.deepEqual(data.turns.map(t => t.status).sort(), ['completed', 'failed']);
  assert.equal(data.responses.length, 2);
  assert.equal(data.turns.find(x => x.status === 'failed')?.durationMs, null);
  offset(readFileSync(path).length, threadB);
  const caughtUp = await index.read(Date.now());
  assert.deepEqual([caughtUp.turns.length, caughtUp.responses.length], [1, 1]);
  assert.deepEqual(caughtUp.missingUsageAt, [at, at]);
  assert.equal(caughtUp.pendingUsageAt, undefined);
});

test('ordinary lag with visible usage, a complete fallback, or non-usage events never signals a gap', async t => {
  const { file, index, turn } = await fixture(t);
  turn('visible');
  file(lines(usage('a', 'visible'), event('task_started', 'done'), usage('b', 'done'),
    event('task_complete', 'done'), event('task_started', 'new')), { projected: 3, archived: true });
  const data = await index.read(Date.now());
  const week = summarizeLocal(data, Date.now()).ranges.week!;
  assert.equal(data.projectionLag, true);
  assert.equal(data.partial, false);
  assert.equal(week.requests, 2);
  assert.equal(week.completed, 2);
  assert.ok(!week.pendingUsage && !week.missingUsage);
});

test('the exact usage byte boundary separates pending from omitted and a subsequent projection clears the warning', async t => {
  const { file, index, turn, offset } = await fixture(t);
  const path = file(lines(event('task_started', 't', { detail: '多字节' }), usage('r', 't')));
  const end = readFileSync(path).length;
  appendFileSync(path, lines(event('task_started', 'other')));
  const read = async () => summarizeLocal(await index.read(Date.now()), Date.now()).ranges.week!;
  offset(end - 1);
  const pending = await read();
  assert.ok(pending.pendingUsage && !pending.missingUsage);
  offset(end);
  const excluded = await read();
  assert.ok(!excluded.pendingUsage && excluded.missingUsage);
  turn('t');
  const restored = await read();
  assert.ok(!restored.pendingUsage && !restored.missingUsage);
  assert.equal(restored.requests, 1);
});

test('an approval, a recovered duplicate and an unfinished tail do not prove loss of measured usage', async t => {
  const { file, index, turn } = await fixture(t);
  file(lines(usage('r', 'one'), usage('g', 'approval'), usage('copy', 'two', { usage: {} })));
  file(lines(event('raw_response_completed', 'approval', { guardian: {}, response_id: 'g' }),
    usage('r', 'one'), usage('copy', 'two')) + '{"type":"token_usage_record"', { version: threadB });
  turn('one', 'completed', threadB);
  turn('two', 'completed', threadB);
  const data = await index.read(Date.now());
  assert.equal(data.responses.length, 2);
  assert.equal(data.missingUsageAt, undefined);
  assert.equal(data.pendingUsageAt, undefined);
  assert.equal(data.partial, true);
});

test('only conflicting responses and invalid metering in the selected window warrant a warning', async t => {
  const { file, index, turn } = await fixture(t);
  turn('t');
  const old = new Date(at - 10 * 86400000).toISOString();
  for (const rows of [
    [usage('bad', 't', { usage: { input_tokens: -1 } })],
    [usage('conflict', 't'), usage('conflict', 't', { model: 'gpt-6-luna' })],
  ]) {
    file(lines(...rows.map(r => ({...r, timestamp: old})), usage('good', 't')));
    const view = summarizeLocal(await index.read(Date.now()), Date.now());
    assert.equal(view.ranges.month!.missingUsage, true);
    assert.ok(!view.ranges.week!.missingUsage);
    assert.equal(view.ranges.month!.requests, 1);
    assert.doesNotMatch(JSON.stringify(view), /missingUsageAt|pendingUsageAt|conflict|endByte/);
  }
});

test('exclude unverifiable headers, mismatched owners and unsafe pointers even after caching', async t => {
  const { file, index, home, turn, state } = await fixture(t);
  const body = lines(usage('a', 'turn'));
  turn('turn');
  file(body);
  assert.equal((await index.read(Date.now())).responses.length, 1);
  for (const owner2 of [localOwner('other', 'account-A', 'member-A'), localOwner(salt, 'account-A', 'member-B'),
      localOwner(salt, 'account-B', 'member-A')]) {
    const other = new LocalIndex(home, salt, owner2);
    assert.equal((await other.read(Date.now())).responses.length, 0);
  }
  await assert.rejects(new LocalIndex(home, salt, { binding: owner.binding }).read(Date.now()));
  for (const meta of [{ id: threadB }, { creator_user_id: 'member-B' }, { account_scoped: false }]) {
    file(body, { meta });
    const data = await index.read(Date.now());
    assert.deepEqual([data.partial, data.turns.length, data.responses.length], [true, 0, 0]);
  }
  file(body);
  state.exec("UPDATE threads SET rollout_path = 'untrusted.jsonl'");
  const data = await index.read(Date.now());
  assert.deepEqual([data.partial, data.turns.length, data.responses.length], [true, 0, 0]);
});

test('skip wrong thread, conflicts, invalid units and malformed tail; replace cached rows on append and truncate', async t => {
  const { file, index, turn, offset } = await fixture(t);
  turn('turn');
  const original = usage('a', 'turn');
  const path = file(lines({ type: 'response_item', payload: { content: '甲'.repeat(200000) } }, original,
    usage('conflict', 'turn'), usage('conflict', 'turn', { model: 'gpt-6-luna' }),
    usage('wrong', 'turn', { thread_id: threadB }), usage('invalid', 'turn', { usage: { input_tokens: -1 } })));
  const first = await index.read(Date.now());
  assert.equal(first.partial, true);
  assert.equal(first.responses.length, 1);
  assert.deepEqual(await index.read(Date.now()), first);
  appendFileSync(path, lines(usage('b', 'turn', { model: 'private/location' })) + '{"unfinished"');
  offset(readFileSync(path).length);
  const second = await index.read(Date.now());
  assert.equal(second.partial, true);
  assert.deepEqual(second.responses.map(row => row.model), ['gpt-6.3-astra', null]);
  file(lines(usage('c', 'turn', { model: 'gpt-6-luna' })));
  const last = await index.read(Date.now());
  assert.deepEqual([last.partial, last.responses.length, last.responses[0]?.model], [false, 1, 'gpt-6-luna']);
});

test('a new member can open the overview before the first history index exists', async t => {
  const home = await tempdir(t);
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    state.exec('CREATE TABLE threads(id,rollout_path,creator_account_id,creator_user_id)');
    const reader = localSource(home, salt)(owner);
    try {
      for (const hasForeignRows of [false, true]) {
        if (hasForeignRows) state.exec("INSERT INTO threads VALUES ('other', 'elsewhere', 'account-A', 'member-B')");
        const empty = await reader.read();
        assert.equal(empty.state, 'ready');
        assert.equal(empty.noFiles, true);
        assert.equal(empty.partial, true);
        assert.ok(!existsSync(join(home, 'thread_history_1.sqlite')));
      }
      const dir = join(home, 'sessions', '2026', '12', '19');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'rollout-2026-12-19T14-05-00-' + threadA + '.jsonl');
      const text = lines({ type: 'session_meta', payload: { id: threadA, account_scoped: true,
        creator_account_id: 'account-A', creator_user_id: 'member-A' } }, usage('first', 'one'));
      writeFileSync(path, text);
      state.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(threadA, path, 'account-A', 'member-A');
      // Once the user has a thread, do not claim the statistics are ready
      // until the history DB can verify the rollout and its projection.
      assert.deepEqual(await reader.read(), { state: 'unavailable' });
      const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
      try {
        history.exec('CREATE TABLE thread_turns(thread_id,turn_id,status,completed_at,duration_ms,error_json);' +
          'CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset)');
        history.prepare('INSERT INTO thread_history_projection_state VALUES (?,?)').run(threadA, Buffer.byteLength(text));
        history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)')
          .run(threadA, 'one', 'completed', Math.floor(at / 1000), 1200, null);
        const first = await reader.read();
        assert.equal(first.state, 'ready');
        assert.ok(!first.noFiles && !first.partial);
        const week = first.ranges.week!;
        assert.deepEqual([week.requests, week.tokens, week.completed], [1, 42, 1]);
        state.prepare('DELETE FROM threads WHERE id=?').run(threadA);
        const after = await reader.read();
        assert.equal(after.state, 'ready');
        assert.ok(after.noFiles && after.partial && !after.ranges.week!.requests);
      } finally { history.close(); }
    } finally { reader.close(); }
  } finally { state.close(); }
});

test('real worker returns only summaries over live WAL databases and fails closed on missing schemas', async t => {
  const { file, home, turn, history } = await fixture(t);
  file(lines(context('turn', 'C:\\Users\\secret-owner\\Studio'), usage('secret-response', 'turn')));
  turn('turn');
  const source = localSource(home, salt)(owner);
  try {
    const view = await source.read();
    assert.equal(view.state, 'ready');
    assert.equal(view.ranges.week?.requests, 1);
    assert.equal(view.ranges.week?.projects[0]?.project, 'Studio');
    assert.equal(view.byOrigin, undefined, 'desktop scans only need the combined ranges');
    assert.doesNotMatch(JSON.stringify(view), /secret|Users|member-A|account-A|019cf000|rollout-|binding|[a-f0-9]{64}/);
    history.exec('DROP TABLE thread_turns');
    assert.deepEqual(await source.read(), { state: 'unavailable' });
  } finally { source.close(); }
  const empty = await tempdir(t);
  const missing = localSource(empty, salt)(owner);
  try {
    assert.deepEqual(await missing.read(), { state: 'unavailable' });
    assert.ok(!existsSync(join(empty, 'state_5.sqlite')));
  } finally { missing.close(); }
});

function delivery(turn: string, id: string, extra = {}) {
  return event('item_completed', turn, { thread_id: threadA, item: { type: 'AgentMessage', id, content: 'private text' },
    content_token_count: 55, started_at_ms: at - 1400, completed_at_ms: at - 300, ...extra });
}

test('completed single-model turns merge latency once and deduplicate measured messages across versions', async t => {
  const { file, turn, index } = await fixture(t);
  const body = lines(usage('a', 't'), usage('b', 't'), delivery('t', 'private-id'), delivery('t', 'private-id'),
    delivery('t', 'different'), event('task_complete', 't', { time_to_first_token_ms: 635, duration_ms: 4321 }));
  turn('t');
  file(body);
  turn('t', 'completed', threadB);
  file(body, { archived: true, version: threadB });
  const data = await index.read(Date.now());
  assert.equal(data.responses.length, 2);
  assert.equal(data.turns.length, 1);
  assert.equal(data.turns[0]?.firstTokenMs, 635);
  assert.deepEqual(data.turns[0]?.deliveries, Array(2).fill({ tokens: 55, durationMs: 1100, start: at - 1400 }));
  assert.ok(Number.isSafeInteger(data.turns[0]?.deliveryGroup));
  assert.doesNotMatch(JSON.stringify(data), /private|019cf000|started_at|turn_id/);
  assert.deepEqual(await index.read(Date.now()), data);
});

test('worker groups reply windows by thread, keeps measured zero latency and exports only aggregates', async t => {
  const { file, turn, index, state, offset, home } = await fixture(t);
  turn('earlier');
  turn('later');
  turn('separate', 'completed', threadB);
  file(lines(usage('a', 'earlier'), delivery('earlier', 'private-first', { content_token_count: 1,
    started_at_ms: at - 1501, completed_at_ms: at - 1500 }),
    event('task_complete', 'earlier', { time_to_first_token_ms: 0 }),
    usage('b', 'later'), delivery('later', 'private-second'),
    event('task_complete', 'later', { time_to_first_token_ms: 751 })));
  const path = join(home, 'sessions', '2026', '12', '19', 'rollout-2026-12-19T14-05-00-' + threadB + '.jsonl');
  const body = lines({ type: 'session_meta', payload: { id: threadB, creator_account_id: 'account-A',
    creator_user_id: 'member-A', account_scoped: true } }, usage('c', 'separate', { thread_id: threadB }),
    delivery('separate', 'private-separate', { thread_id: threadB, content_token_count: 110 }));
  writeFileSync(path, body);
  state.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(threadB, toNamespacedPath(path), 'account-A', 'member-A');
  offset(Buffer.byteLength(body), threadB);
  const data = await index.read(Date.now());
  assert.equal(data.partial, false);
  assert.equal(data.turns.length, 3);
  const first = data.turns.find(row => row.firstTokenMs === 0)!;
  const second = data.turns.find(row => row.firstTokenMs === 751)!;
  const third = data.turns.find(row => row.firstTokenMs === undefined)!;
  assert.ok(Number.isSafeInteger(first.deliveryGroup));
  assert.equal(first.deliveryGroup, second.deliveryGroup);
  assert.notEqual(first.deliveryGroup, third.deliveryGroup);
  const view = summarizeLocal(data, Date.now());
  const model = view.ranges.week!.modelStats[0]!;
  assert.deepEqual([model.firstTokenSamples, model.firstTokenMs, model.speedSamples, model.avgSpeed, model.peakSpeed],
    [2, 375.5, 3, 166000 / 2201, 50]);
  assert.doesNotMatch(JSON.stringify(view), /private|019cf000|deliveryGroup|deliveries|turn_id|thread_id/);
});

test('the same completed turns give identical session and overview throughput, rolling peak and first Token latency', async t => {
  const { file, turn, index } = await fixture(t);
  const session = new MetricAccumulator(threadA);
  const entries: object[] = [];
  let start = at - 9000;
  for (const [name, latency, tokens] of [['one', 1000, [40, 10]], ['two', 1001, [100, 60, 70]]] as const) {
    turn(name);
    entries.push(event('task_started', name), { type: 'turn_context', payload: { turn_id: name, model: 'gpt-6.3-astra' } });
    for (const n of tokens) {
      const id = 'fragment-' + n;
      entries.push(delivery(name, id, { started_at_ms: start, completed_at_ms: start + 1000, content_token_count: n }),
        usage(id, name));
      start += 1000;
    }
    entries.push(event('task_complete', name, { time_to_first_token_ms: latency, duration_ms: 4321 }));
  }
  file(lines(...entries));
  for (const entry of entries) session.add(entry);
  const m = session.snapshot();
  const now = Date.now();
  const summary = summarizeLocal(await index.read(now), now).ranges.week!.modelStats[0]!;
  assert.deepEqual([m.speedSamples, m.mean, m.peak, m.meanFirstTokenMs], [5, 56, 60, 1000.5]);
  assert.deepEqual([summary.speedSamples, summary.avgSpeed, summary.peakSpeed, summary.firstTokenMs],
    [m.speedSamples, m.mean, m.peak, m.meanFirstTokenMs]);
});

test('skip unverified, mixed-model, conflicting, failed and invalid timing samples without guessing speeds', async t => {
  const { file, turn, index } = await fixture(t);
  const observations = ['mixed', 'failed', 'unverified', 'conflict', 'invalid', 'missing'].flatMap(id => {
    if (id !== 'unverified') turn(id, id === 'failed' ? 'failed' : 'completed');
    return [usage(id, id), delivery(id, id, id === 'invalid' ? { thread_id: threadB } : {}),
      event('task_complete', id, { time_to_first_token_ms: id === 'invalid' ? 5000 : 550, duration_ms: 4321 })];
  });
  turn('too-long');
  turn('aborted');
  file(lines(...observations, usage('another', 'mixed', { model: 'gpt-6-luna' }),
    usage('duration', 'too-long'), delivery('too-long', 'late', { started_at_ms: at - 5000 }),
    event('task_complete', 'too-long', { time_to_first_token_ms: 4700 }),
    usage('abort', 'aborted'), delivery('aborted', 'abort'), event('turn_aborted', 'aborted'),
    usage('bad', 'missing', { usage: {} }), delivery('invalid', 'short', { completed_at_ms: at - 1400 }),
    delivery('invalid', 'wrong', { content_token_count: -1 }), delivery('invalid', 'missing-id', { item: { type: 'AgentMessage' } }),
    delivery('invalid', 'other', { item: { type: 'Reasoning', id: 'reasoning' } })));
  turn('conflict', 'completed', threadB);
  file(lines(usage('conflict', 'conflict'), delivery('conflict', 'conflict', { content_token_count: 56 }),
    event('task_complete', 'conflict', { time_to_first_token_ms: 650 })), { version: threadB });
  const data = await index.read(Date.now());
  assert.equal(data.turns.length, 7);
  assert.ok(data.turns.every(row => row.firstTokenMs === undefined && row.deliveries === undefined));
});
