import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { extensionChatHistory, readExtensionChat, readExtensionProjectFacts } from '../../src/backend/session/extension-chat.ts';
import { listVisibleTurns, type Request } from '../../src/backend/session-handoff/host.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import { ExtensionPreferences } from '../../src/backend/enhancements/preferences.ts';
import type { Presentation, Reading } from '../../src/contracts/desktop-bridge.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatRead } from '../../src/backend/enhancements/chat.ts';
import type { ChatRequest } from '../../src/contracts/enhancement-view.ts';
import type { Workspace } from '../../src/adapters/local-session/thread-index.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { localOwner } from '../../src/adapters/local-session/usage-index.ts';
import { makeSession, tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const salt = 'test-salt';
const owner = localOwner(salt, 'team', 'person');
const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n';
const event = (type: string, fields: object) => row('event_msg', { type, ...fields });
const start = (turn_id: string) => event('task_started', { turn_id });
const end = (turn_id: string) => event('task_complete', { turn_id });
const item = (turn_id: string, data: object) => event('item_completed', {
  thread_id: threadA, turn_id, item: { id: 'id-' + turn_id, ...data },
});
const legacy = (id: string) => start(id) + event('user_message', { message: '题' + id }) +
  event('agent_message', { phase: 'final_answer', message: '答' + id }) + end(id);

async function fixture(t: TestContext, body: string, ancestor?: string) {
  const home = await tempdir(t);
  const { file, cwd } = await makeSession(home, threadA, 'synthetic');
  const meta = { id: threadA, cwd, account_scoped: true, creator_account_id: 'team', creator_user_id: 'person' };
  let path = file;
  if (ancestor) {
    const prefix = row('session_meta', meta) + ancestor;
    const history_base = { thread_id: threadA, end_byte_offset: Buffer.byteLength(prefix),
      end_ordinal_exclusive: prefix.split('\n').length - 1 };
    await rename(file, file + '.zst');
    await writeFile(file + '.zst', zstdCompressSync(prefix + legacy('discarded')));
    path = file.replace('.jsonl', '_' + threadB + '.jsonl');
    await writeFile(path, row('session_meta', { ...meta, history_base }) + body);
  } else await writeFile(path, row('session_meta', meta) + body);
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path, archived, creator_account_id, creator_user_id)');
    db.prepare('INSERT INTO threads VALUES(?,?,0,?,?)').run(threadA, path, 'team', 'person');
  } finally { db.close(); }
  const bound = await resolveThread(threadA, home);
  assert.equal(bound.state, 'bound');
  const { workspace } = bound;
  const read = (current = () => true) => readExtensionChat(workspace, salt, owner, current, home);
  return { read, workspace, path, home };
}

test('active branch only, in order, with opaque turn keys and no raw prompts, attachments or intermediate replies', async t => {
  const answer = '代码\n~~~js\nconsole.log(1)\n~~~';
  const { read } = await fixture(t, start('two') +
    row('response_item', { type: 'message', role: 'user', content: 'INJECTED' }) +
    row('response_item', { type: 'message', role: 'developer', content: 'DO NOT EXPORT' }) +
    item('two', { type: 'UserMessage', content: [
      { type: 'text', text: '你好' }, { type: 'image', url: 'data:image/png;base64,not-for-output' },
      { type: 'local_image', path: 'C:/unrelated/private.png' },
    ] }) +
    item('two', { type: 'Reasoning', content: 'private' }) +
    item('two', { type: 'CommandExecution', aggregated_output: 'secret'.repeat(25000) }) +
    item('two', { type: 'AgentMessage', id: 'progress', phase: 'commentary', content: [{ type: 'Text', text: 'working' }] }) +
    item('two', { type: 'AgentMessage', id: 'answer', phase: 'final_answer', content: [{ type: 'Text', text: answer }] }) +
    end('two'), legacy('one'));
  assert.deepEqual(await read(), [
    { key: '1', user: '题one', assistant: '答one' },
    { key: '2', user: '你好', assistant: answer, attachments: ['图片 1（未附内容）', '图片 2（未附内容）'] },
  ]);
});

test('legacy replies without phase require independent final confirmation and preserve text exactly', async t => {
  const { read } = await fixture(t, start('a') + event('user_message', { message: 'question', local_images: ['private'] }) +
    event('agent_message', { message: 'answer\r\n' }) +
    event('task_complete', { turn_id: 'a', last_agent_message: 'answer\r\n' }));
  assert.deepEqual(await read(), [{ key: '1', user: 'question', assistant: 'answer\r\n', attachments: ['附件 1（未附内容）'] }]);
});

test('membership, account, canonical path, archive status and continued pane authority are mandatory', async t => {
  const { read, home, workspace } = await fixture(t, legacy('one'));
  for (const candidate of [undefined, { binding: owner.binding }, localOwner(salt, 'team', 'other'),
    localOwner(salt, 'other', 'person')]) {
    assert.equal(await readExtensionChat(workspace, salt, candidate, () => true, home), null);
  }
  assert.equal(await readExtensionChat({ ...workspace, cwd: home }, salt, owner, () => true, home), null);
  assert.equal(await readExtensionChat({ ...workspace, rollout: home }, salt, owner, () => true, home), null);
  let checks = 0;
  assert.equal(await read(() => ++checks < 6), null);
  assert.ok(checks >= 6);
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try { db.exec('UPDATE threads SET archived=1'); } finally { db.close(); }
  assert.equal(await read(), null);
});

test('changes to the active version while exporting discard the entire result', async t => {
  const { read, home } = await fixture(t, legacy('one'));
  let checks = 0;
  const result = await read(() => {
    if (++checks === 5) {
      const db = new DatabaseSync(join(home, 'state_5.sqlite'));
      try { db.exec("UPDATE threads SET rollout_path='changed'"); } finally { db.close(); }
    }
    return true;
  });
  assert.ok(checks >= 5);
  assert.equal(result, null);
});

test('ambiguous, incomplete, malformed or moderated turns never return a partial transcript', async t => {
  const question = event('user_message', { message: 'hello' });
  const { path, read } = await fixture(t, legacy('one'));

  const original = await readFile(path);
  for (const bad of [
    start('two'), '{"type":', 'corrupt\n', legacy('one'), start('two') + end('wrong'),
    event('thread_rolled_back', { num_turns: 1 }),
    start('two') + question + event('agent_message', { message: 'unverified' }) + end('two'),
    start('two') + question + event('agent_message', { message: 'hidden', phase: 'final_answer', moderation: { moderated: true } }) + end('two'),
    start('two') + question + event('agent_message', { turn_id: 'one', message: 'wrong', phase: 'final_answer' }) + end('two'),
    start('two') + question + event('agent_message', { thread_id: threadB, message: 'other', phase: 'final_answer' }) + end('two'),
    start('two') + item('two', { type: 'UserMessage', content: [{ type: 'unknown' }] }) + end('two'),
  ]) {
    await appendFile(path, bad);
    assert.equal(await read(), null);
    await writeFile(path, original);
  }
});

function request(): Request {
  return {
    source: { version: 1, scope: 'scope', generation: 1, window: 'w', pane: 'p', thread: 't', project: 'a' },
    operation: 'test', revision: 3, signal: new AbortController().signal,
  };
}

test('the source index has no text and a selective read verifies the same pane and active version', async t => {
  const { workspace, home, path } = await fixture(t, legacy('a') + legacy('b') + legacy('c'));
  const port = extensionChatHistory(workspace, salt, owner, () => true, home);
  const req = request();
  const index = await port.list(req, null);
  assert.doesNotMatch(JSON.stringify(index), /题|答|019cf000/);
  const history = await listVisibleTurns(cursor => port.list(req, cursor));
  assert.deepEqual(history.keys, ['1', '2', '3']);
  const result = await port.read(req, history.snapshot, ['3', '1']);
  assert.equal(result.complete, true);
  assert.deepEqual(result.turns.map(turn => turn.user), ['题a', '题c']);
  await assert.rejects(port.read(req, history.snapshot, []));
  await assert.rejects(port.read(req, history.snapshot, ['1', '1']));
  await assert.rejects(port.read(req, history.snapshot, ['9']));
  await assert.rejects(port.read({ ...req, source: { ...req.source, pane: 'other' } }, history.snapshot, ['1']));
  await assert.rejects(port.list({ ...req, signal: AbortSignal.abort() }, null));
  await appendFile(path, legacy('d'));
  await assert.rejects(port.read(req, history.snapshot, ['1']));
});

test('project facts use only the verified local repository and preserve the index and working tree', async t => {
  const { workspace, home } = await fixture(t, legacy('one'));
  const root = workspace.cwd;
  const git = await makeRepo(root);
  const port = extensionChatHistory(workspace, salt, owner, () => true, home);
  const first = await port.facts(request());
  assert.equal(first.facts.branch, 'main');
  assert.ok(first.facts.environment?.includes(process.versions.node));
  assert.match(first.facts.environment!,/项目运行环境待核实/);
  assert.equal(first.facts.commit, git('rev-parse', 'HEAD'));
  assert.deepEqual(first.facts.changes, []);
  await writeFile(join(root, 'base.txt'), 'private body');
  await writeFile(join(root, '未跟踪 文件.txt'), 'more private body');
  await writeFile(join(root, 'ignored.txt'), 'ignored content');
  const index = join(root, '.git', 'index');
  const before = await readFile(index);
  const next = await port.facts(request());
  assert.equal(next.facts.root, root);
  assert.deepEqual(new Set(next.facts.changes), new Set(['base.txt', '未跟踪 文件.txt']));
  assert.doesNotMatch(JSON.stringify(next), /private body|ignored/);
  assert.deepEqual(await readFile(index), before);
  assert.equal(await readFile(join(root, 'base.txt'), 'utf8'), 'private body');
  git('config', '--local', 'filter.example.clean', 'unavailable');
  assert.equal((await port.facts(request())).facts.changes, undefined);
  assert.equal(await readExtensionProjectFacts(workspace, salt, owner, () => false, home), null);
  assert.equal(await readExtensionProjectFacts(workspace, salt, localOwner(salt, 'team', 'other'), () => true, home), null);
  assert.equal(await readExtensionProjectFacts(workspace, salt, owner, () => true, home, AbortSignal.abort()), null);
});

test('a project with no Git root does not inspect a child repo or trust a caller-provided replacement directory', async t => {
  const { workspace, home } = await fixture(t, legacy('one'));
  await mkdir(workspace.cwd);
  const child = join(workspace.cwd, 'unrelated');
  await makeRepo(child);
  const facts = await readExtensionProjectFacts(workspace, salt, owner, () => true, home);
  assert.equal(facts?.root, workspace.cwd);
  assert.equal(facts?.branch, undefined);
  assert.equal(facts?.changes, undefined);
  assert.equal(await readExtensionProjectFacts({ ...workspace, cwd: child }, salt, owner, () => true, home), null);
});

test('an oversized unselected answer never enters the export payload and changing operation id does not invalidate the branch', async t => {
  const { workspace, home } = await fixture(t, start('a') + event('user_message', { message: 'a' }) +
    event('agent_message', { message: 'x'.repeat(2 * 1024 * 1024), phase: 'final_answer' }) + end('a') + legacy('b'));
  const port = extensionChatHistory(workspace, salt, owner, () => true, home);
  const index = await port.list(request(), null);
  assert.equal(index.total, 2);
  const next = { ...request(), revision: 4, operation: 'read' };
  const selected = await port.read(next, index.snapshot, ['2']);
  assert.deepEqual(selected.turns, [{ key: '2', user: '题b', assistant: '答b' }]);
  await assert.rejects(port.read(next, index.snapshot, ['1', '2']));
});

// The renderer repeats the same request until a wake schedules the next frame.
// The no-request frame in between list and read cancels work, not the pane.
function frames(home: string, workspace: Workspace) {
  const chat = new ChatRead();
  const state = {
    owner, workspace, enabled: true, bound: true,
  };
  function begin(action: ChatRequest) {
    const source = state.workspace, member = state.owner;
    const flags = { tasks: false, sidebar: false, waiting: false,
      exportChat: state.enabled, handoff: true };
    const current = () => state.bound && state.workspace === source && state.owner === member;
    const { promise, resolve } = Promise.withResolvers<void>();
    let count = 0;
    const poll = () => chat.request(action, source, member, salt, home, flags, current, () => { count++; resolve(); });
    const first = poll();
    return { first, poll, ready: promise, wakes: () => count };
  }
  async function frame(action: ChatRequest) {
    const run = begin(action);
    if (run.first) return run.first;
    await run.ready;
    assert.equal(run.wakes(), 1);
    const result = run.poll();
    assert.ok(result);
    assert.equal(run.poll(), undefined, 'a reply is delivered only once');
    return result;
  }
  return { begin, frame, state, cancel: () => chat.cancel() };
}

test('Companion delivers one explicitly selected body only to the originating verified pane', {timeout:8000},async t=>{
  const { home } = await fixture(t, legacy('selected') + legacy('excluded'));
  const preferences = new ExtensionPreferences();
  let reading:Reading = {revision:2,threadId:threadA,state:'identified',quotaOwner:owner,ownerRevision:1,quotaEpoch:0};
  const frames:Presentation[] = [];
  const companion = new Companion({
    list:async()=>['verified-window'],
    attach:async()=>({
      sample:async()=>({...reading}),
      present:async frame=>{
        frames.push(frame);
        return {accepted:true,visible:true};
      },
      dispose:async()=>{},
    })
  }, id=>resolveThread(id,home),{
    generation:1, permits:pair=>pair?.binding===owner.binding && pair.member===owner.member,
    sample:()=>({state:'loading'}),clear(){},
  },undefined,undefined,undefined,undefined,undefined,undefined,{salt,home,preferences});
  t.after(()=>companion.stop());
  const ask = async (action:ChatRequest) => {
    reading = {...reading,chatRequest:action};
    for(let i=0;i<100;i++){
      const summary = await companion.poll();
      assert.doesNotMatch(JSON.stringify(summary),/题|答|selected|excluded|019cf000/);
      const reply = frames.find(f=>f.enhancements?.chat?.seq === action.seq)?.enhancements?.chat;
      if(reply) return reply;
      await delay(10);
    }
    throw Error('missing single-pane reply');
  };
  await companion.poll();
  assert.equal(frames.at(-1)?.enhancements?.verified,true);
  assert.equal(frames.at(-1)?.enhancements?.chat,undefined);
  const list = await ask({kind:'list',seq:1});
  assert.ok(list.snapshot);
  assert.deepEqual(list.keys,['1','2']);
  assert.doesNotMatch(JSON.stringify(frames),/题selected|答selected|题excluded|答excluded/);
  const chosen = await ask({kind:'read',seq:2,snapshot:list.snapshot,keys:['1']});
  assert.equal(chosen.complete,true);
  assert.deepEqual(chosen.turns,[{key:'1',user:'题selected',assistant:'答selected'}]);
  await companion.poll();
  assert.equal(frames.filter(f=>f.enhancements?.chat?.turns).length,1);
  assert.doesNotMatch(JSON.stringify(frames),/题excluded|答excluded/);
  reading = {...reading,revision:3,chatRequest:undefined};
  await companion.poll();
  const stale = await ask({kind:'read',seq:3,snapshot:list.snapshot,keys:['1']});
  assert.equal(stale.turns,undefined);
  reading = {...reading,chatRequest:undefined,quotaEpoch:1,quotaOwner:localOwner(salt,'team','other')};
  await companion.poll();
  assert.equal(frames.at(-1)?.enhancements?.verified,false);
  assert.equal(frames.at(-1)?.enhancements?.chat,undefined);
});

test('ChatRead exports only selected turns after separate request, wake, presentation and idle frames', { timeout: 5000 }, async t => {
  const { workspace, home, path } = await fixture(t, legacy('first') + legacy('second') + legacy('last'));
  const pane = frames(home, workspace);
  const list = await pane.frame({ seq: 1, kind: 'list' });
  assert.ok(list.snapshot);
  assert.deepEqual(list.keys, ['1', '2', '3']);
  assert.doesNotMatch(JSON.stringify(list), /first|second|last|题|答|019cf000/);
  pane.cancel();
  const read = await pane.frame({ seq: 2, kind: 'read', snapshot: list.snapshot, keys: ['2'] });
  assert.deepEqual(read, { seq: 2, snapshot: list.snapshot, complete: true, turns: [{ key: '2', user: '题second', assistant: '答second' }] });
  pane.cancel();
  await appendFile(path, legacy('new'));
  assert.deepEqual(await pane.frame({ seq: 3, kind: 'read', snapshot: list.snapshot, keys: ['2'] }), { seq: 3 });
  pane.state.enabled = false;
  assert.deepEqual(await pane.frame({ seq: 4, kind: 'list' }), { seq: 4 });
});

test('ChatRead cancellation and identity changes never deliver a queued body', { timeout: 5000 }, async t => {
  const { workspace, home } = await fixture(t, legacy('private'));
  const pane = frames(home, workspace);
  const { snapshot } = await pane.frame({ seq: 1, kind: 'list' });
  assert.ok(snapshot);
  const request = { kind: 'read' as const, snapshot, keys: ['1'] };
  const pending = pane.begin({ seq: 2, ...request });
  assert.equal(pending.first, undefined);
  pane.cancel();
  const delivered = pane.begin({ seq: 3, ...request });
  await delivered.ready;
  assert.equal(pending.wakes(), 0);
  pane.state.owner = localOwner(salt, 'team', 'other');
  assert.deepEqual(delivered.poll(), { seq: 3 });
  assert.deepEqual(await pane.frame({ seq: 4, ...request }), { seq: 4 });
  pane.state.owner = owner;
  const detached = pane.begin({ seq: 5, ...request });
  await detached.ready;
  pane.state.bound = false;
  assert.deepEqual(detached.poll(), { seq: 5 });
  assert.equal(pending.wakes(), 0);
});

test('ChatRead rejects reused snapshots in another pane and another thread in the same project', { timeout: 5000 }, async t => {
  const { workspace, home } = await fixture(t, legacy('first-thread'));
  const { file, cwd } = await makeSession(home, threadB, 'synthetic');
  assert.equal(cwd, workspace.cwd);
  await writeFile(file, row('session_meta', { id: threadB, cwd, account_scoped: true,
    creator_account_id: 'team', creator_user_id: 'person' }) + legacy('second-thread'));
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  try { db.prepare('INSERT INTO threads VALUES(?,?,0,?,?)').run(threadB, file, 'team', 'person'); }
  finally { db.close(); }
  const other = await resolveThread(threadB, home);
  assert.equal(other.state, 'bound');
  const pane = frames(home, workspace);
  const { snapshot } = await pane.frame({ seq: 1, kind: 'list' });
  assert.ok(snapshot);
  const action = { seq: 2, kind: 'read' as const, snapshot, keys: ['1'] };
  assert.deepEqual(await frames(home, workspace).frame(action), { seq: 2 });
  const old = pane.begin(action);
  await old.ready;
  pane.state.workspace = other.workspace;
  assert.deepEqual(old.poll(), { seq: 2 });
  assert.deepEqual(await pane.frame({ ...action, seq: 3 }), { seq: 3 });
  const fresh = await pane.frame({ seq: 4, kind: 'list' });
  assert.ok(fresh.snapshot && fresh.snapshot !== snapshot);
  const read = await pane.frame({ ...action, seq: 5, snapshot: fresh.snapshot });
  assert.equal(read.complete, true);
  assert.deepEqual(read.turns, [{ key: '1', user: '题second-thread', assistant: '答second-thread' }]);
});
