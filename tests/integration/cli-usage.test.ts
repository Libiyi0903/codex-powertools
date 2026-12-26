import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { tempdir, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { currentRepository, inspect } from '../../src/adapters/git/git-command.ts';
import { gitStatus } from '../../scripts/cli/system.ts';

// A real stdio exchange with a fake CLI, no process lookup or user account.
const fake = String.raw`
const fs = require('node:fs');
const home = process.env.CODEX_HOME;
const log = require('node:path').join(home, 'methods');
const now = Math.floor(Date.now() / 1000);
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {method, id, params} = JSON.parse(line);
  fs.appendFileSync(log, method + '\n');
  const mode = process.env.MODE;
  let result;
  switch (method) {
    case 'initialize': result = {codexHome: mode === 'wrongHome' ? home + '-other' : home}; break;
    case 'initialized': return;
    case 'account/read':
      if (params.refreshToken) process.exit(1);
      result = {account: {type:'chatgpt', email:'secret@example.invalid'},
        userId: mode === 'switch' && id > 2 ? 'secret-other' : 'secret-member',
        workspaceRouting: {chatgptAccountId:'secret-workspace'}};
      break;
    case 'account/rateLimits/read':
      result = {accountId:'secret-workspace', rateLimits:{primary: {
        windowDurationMins: mode === 'noWeek' ? 300 : 10080, usedPercent:100, resetsAt:now+300
      }}};
      if (!params.excludeResetCreditDetails) result.rateLimitResetCredits = {availableCount:1, credits:[
        {id:'secret-credit', status:'available', resetType:'codexRateLimits', grantedAt:now-500, expiresAt:null}
      ]};
      break;
    case 'account/usage/read':
      result = {dailyUsageBuckets:[{startDate:'2026-03-15',tokens:500}],summary:{secret:123}};
      break;
    default: process.exit(1);
  }
  console.log(JSON.stringify({id,result}));
});
`;

async function runner(t: TestContext) {
  const home = await tempdir(t);
  const entry = new URL('../../scripts/cli/index.ts', import.meta.url).href;
  const path = join(home, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  writeFileSync(join(dirname(dirname(path)), 'package.json'),
    JSON.stringify({ name:'@openai/codex', type:'commonjs', bin:{ codex:'bin/codex.js' } }), { mode:0o600 });
  writeFileSync(path, fake, {mode:0o700});
  const run = (args: string[], code: number, mode = '', dataHome = home) => {
    const env = { ...process.env, CODEX_HOME: dataHome, CODEX_THREAD_ID: '', MODE: mode, POWERTOOLS_CLI_PATH: path };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import {runCli} from ' + JSON.stringify(entry) + ';process.exitCode=await runCli(' +
      JSON.stringify([...args, '--json']) + ', process.env.CODEX_HOME)'],
      { cwd: home, encoding: 'utf8', env, windowsHide: true, timeout: 20_000 });
    assert.equal(result.status, code, result.stdout + result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(result.stdout, /secret|powertools-unit-|@example|019cf000|\x1b/);
    const data = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(data).sort(), ['data','observedAt','reason','schemaVersion','source','state']);
    assert.equal(data.schemaVersion, 1);
    return data;
  };
  return { home, run };
}

test('doctor, parameter rejection and redirected dashboard stay offline with no usage side effects', async t => {
  const {home, run} = await runner(t);
  const doctor = run(['doctor'], 0);
  assert.deepEqual(doctor.data.cli, {state:'unverified',kind:'npm'});
  for (const args of [['usage','--source','workspace','--origin','all'], ['usage','--period','never'],
    ['usage','--period','7d','--period','30d'], ['quota','--details','--details'], ['desktop','repair'],
    ['git','switch'], ['session','--thread','secret-id'], ['radar','--details'], ['quota','--secret']])
    assert.equal(run(args,2).state, 'invalid');
  assert.equal(run(['session'],3).data, null);
  assert.match(run(['dashboard'],3).reason,/usage/);
  assert.throws(() => readFileSync(join(home, 'methods')), {code:'ENOENT'});
});

test('desktop control only dispatches to the explicit stable root and sanitizes console responses',
  { skip: process.platform !== 'win32' }, async t => {
    const {home, run} = await runner(t);
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    writeFileSync(join(scripts, 'control-desktop-plugin.ps1'), [
      'param([string]$Action)',
      'if ($Action -eq "Status") { Write-Output \'{"phase":"connected","bound":2,"raw":"secret"}\'; exit 0 }',
      'if ($Action -eq "Pause") { Write-Output "secret"; exit 2 }',
      'if ($Action -eq "Stop") { Write-Output "secret"; exit 0 }',
      'exit 1',
    ].join('\r\n'));
    assert.equal(run(['desktop','status'],0).data.bound,2);
    assert.equal(run(['desktop','pause'],3).data,null);
    assert.equal(run(['desktop','stop'],0).data.action,'stop');
    assert.equal(run(['desktop','start'],4).state,'failed');
  });

test('Git reads only the current worktree and cancels without changing HEAD or outputting worktree paths', async t => {
  const base = await tempdir(t), root = join(base,'project');
  const git = await makeRepo(root,join(base,'secret'));
  const cwd = join(root,'folder');
  mkdirSync(cwd);
  const {signal} = new AbortController();
  assert.equal((await gitStatus(signal,base)).state,'unavailable');
  const result = await gitStatus(signal,cwd);
  const {gitCapability} = await import('../../scripts/cli/git.ts');
  if (process.platform === 'linux' && await gitCapability() === 'branch-only') {
    assert.equal(result.state, 'partial');
    assert.deepEqual(result.data, {head:'main',branches:null,blocked:result.reason});
    assert.doesNotMatch(JSON.stringify(result), /occupied|secret|powertools-unit-/);
    assert.equal((await gitStatus(AbortSignal.abort(),cwd)).state, 'failed');
    assert.equal(git('branch','--show-current'),'main');
    return;
  }
  assert.equal(result.state,'ready');
  assert.match(result.lines.join(' '),/main.*occupied.*其他工作树占用/);
  assert.doesNotMatch(JSON.stringify(result),/secret|powertools-unit-/);
  const repo = await currentRepository(cwd);
  await assert.rejects(inspect(repo, AbortSignal.abort()), {name:'AbortError'});
  assert.equal(git('branch','--show-current'),'main');
});

test('CLI quota, details and official usage are isolated, whitelisted, and discard interrupted identities', async t => {
  const {home, run} = await runner(t);
  assert.equal(run(['quota'],0).data.windows[0].remaining,0);
  assert.equal(run(['quota','--details'],0).data.resetCards.credits.length,1);
  assert.equal(run(['quota'],3,'switch').data,null);
  assert.match(run(['usage'],3,'noWeek').reason,/--period 7d/);
  assert.equal(run(['usage','--source','workspace'],3,'wrongHome').data,null);
  assert.equal(run(['usage','--source','workspace'],3,'switch').data,null);
  const official = run(['usage','--source','workspace'],0);
  assert.deepEqual(official.data, {days:[{startDate:'2026-03-15',tokens:500}]});
  assert.equal(official.source, 'workspace');
  for (const method of readFileSync(join(home,'methods'),'utf8').trim().split('\n')) {
    assert.ok(['initialize','initialized','account/read','account/rateLimits/read','account/usage/read'].includes(method));
  }
});

function localData(home: string) {
  const now = Date.now() - 10000;
  const timestamp = new Date(now).toISOString();
  const date = timestamp.slice(0, 10);
  const file = join(home,'sessions',...date.split('-'),'rollout-' + date + 'T14-20-30-' + threadA + '.jsonl');
  mkdirSync(dirname(file), {recursive:true,mode:0o700});
  const rows: object[] = [{type:'session_meta',payload:{id:threadA,cwd:home,source:'cli',originator:'codex_cli_rs',
    creator_user_id:'secret-member',creator_account_id:'secret-workspace',account_scoped:true}}];
  const state = new DatabaseSync(join(home,'state_5.sqlite'));
  const history = new DatabaseSync(join(home,'thread_history_1.sqlite'));
  try {
    state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path, creator_account_id, creator_user_id, archived)');
    state.prepare('INSERT INTO threads VALUES (?,?,?,?,0)').run(threadA,file,'secret-workspace','secret-member');
    history.exec('CREATE TABLE thread_turns (thread_id, turn_id, status, completed_at, duration_ms, error_json);' +
      'CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset)');
    for (const turn_id of ['d','c','u','conflict']) {
      const started = {type:'task_started', turn_id, source:turn_id === 'd' ? 'desktop' : undefined};
      const usage = {input_tokens:40,cached_input_tokens:10,cache_write_input_tokens:0,output_tokens:2,total_tokens:42};
      const item = {turn_id,thread_id:threadA,response_id:'response-' + turn_id,model:'gpt-6',usage,
        originator: turn_id === 'c' || turn_id === 'conflict' ? 'codex_cli_rs' : undefined};
      rows.push({timestamp,type:'event_msg',payload:started},
        {timestamp,type:'token_usage_record',payload:item},
        {timestamp,type:'token_usage_record',payload:turn_id === 'conflict' ? {...item,originator:'codex_desktop'} : item},
        {timestamp,type:'event_msg',payload:{type:'task_complete',turn_id}});
      history.prepare('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)').run(threadA,turn_id,'completed',Math.floor(now/1000),415,null);
    }
    const body = rows.map(row => JSON.stringify(row) + '\n').join('');
    writeFileSync(file,body);
    history.prepare('INSERT INTO thread_history_projection_state VALUES (?,?)').run(threadA, Buffer.byteLength(body));
    return { body, file };
  } finally { state.close(); history.close(); }
}

test('local worker joins only verified member rows, de-duplicates then partitions origin including conflicts', async t => {
  const {home, run} = await runner(t);
  localData(home);
  const all = run(['usage'],0);
  assert.equal(all.data.requests,4);
  assert.equal(all.data.tokens,168);
  assert.equal(all.data.input,160);
  assert.equal(all.data.cache,40);
  assert.equal(all.data.unknownOrigin,2);
  for (const origin of ['desktop','cli','unknown']) {
    const filtered = run(['usage','--period','7d','--origin',origin],origin === 'unknown' ? 0 : 5);
    assert.equal(filtered.data.period,'7d');
    assert.equal(filtered.data.tokens, origin === 'unknown' ? 84 : 42);
  }
  const session = run(['session','--thread',threadA],0);
  assert.equal(session.data.responses,4);
  assert.equal(session.data.speed.estimated,true);
  const state = new DatabaseSync(join(home,'state_5.sqlite'));
  try { state.exec("UPDATE threads SET creator_user_id='secret-other'"); }
  finally { state.close(); }
  assert.equal(run(['session','--thread',threadA],3).data,null);
});

test('one standalone CLI never merges two homes, including resumed copies in compressed archives', async t => {
  const {home, run} = await runner(t);
  const other = await tempdir(t);
  localData(home);
  const { body, file } = localData(other);
  const archive = join(other, 'archived_sessions');
  mkdirSync(archive, {mode:0o700});
  const events = body.trimEnd().split('\n').map(line => JSON.parse(line));
  const extra = events.find(row => row.type === 'token_usage_record' && row.payload.turn_id === 'c');
  const copy = body + JSON.stringify({ ...extra, payload: { ...extra.payload, response_id: 'another' } }) + '\n';
  writeFileSync(join(archive, basename(file).replace('.jsonl', '_' + threadB + '.jsonl.zst')), zstdCompressSync(copy));
  const history = new DatabaseSync(join(other, 'thread_history_1.sqlite'));
  try {
    history.prepare('INSERT INTO thread_history_projection_state VALUES (?,?)').run(threadB, Buffer.byteLength(copy));
    history.prepare('INSERT INTO thread_turns SELECT ?,turn_id,status,completed_at,duration_ms,error_json FROM thread_turns WHERE thread_id=?')
      .run(threadB,threadA);
  } finally { history.close(); }
  const args = ['usage','--period','7d'];
  assert.equal(run(args,0).data.requests,4);
  assert.equal(run(args,0,'',other).data.requests,5);
  assert.equal(run([...args,'--origin','cli'],5,'',other).data.requests,2);
  assert.equal(run(args,0).data.requests,4);
});

test('Linux CLI rejects shared or redirected data before starting the account process',
  {skip: process.platform !== 'linux'}, async t => {
    const {home,run} = await runner(t);
    const other = await tempdir(t);
    symlinkSync(other,join(home,'sessions'));
    for (const root of [home,'/mnt/hgfs/Robot/account','../relative']) {
      const result = run(['usage','--period','7d'],3,'',root);
      assert.equal(result.source,'environment');
      assert.equal(result.data,null);
    }
    assert.equal(existsSync(join(home,'methods')),false);
    assert.equal(existsSync(join(other,'methods')),false);
  });
