import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { resolveCli } from '../../scripts/cli/accounts.ts';
import type { Accounts } from '../../scripts/cli/accounts.ts';
import { dashboard } from '../../scripts/cli/dashboard.ts';
import { desktopStatus, radar } from '../../scripts/cli/system.ts';
import { presentUsage } from '../../scripts/cli/usage.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

test('binary discovery distinguishes bundled CLI, ignores shell shims, honors unavailable explicit override', async t => {
  const home = await tempdir(t);
  const app = join(home, 'app', 'resources');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(home,'codex.cmd'),'never run');
  assert.equal(resolveCli({ PATH: home }),undefined);
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  writeFileSync(join(app,name),'');
  if (process.platform === 'win32') assert.equal(resolveCli({PATH:app})?.kind,'desktop-bundled');
  writeFileSync(join(home,name),'');
  assert.equal(resolveCli({PATH:[app,home].join(delimiter)})?.kind, 'standalone');
  assert.equal(resolveCli({PATH:home,POWERTOOLS_CLI_PATH:join(home,'missing',name)}),undefined);
  assert.equal(resolveCli({PATH:home,POWERTOOLS_CLI_PATH:'codex.cmd'}),undefined);
});

test('desktop status publishes only allowed fields and never equates connection with visible controls', () => {
  const result = desktopStatus(JSON.stringify({
    phase:'connected', release:'abcdef1234', instances:1, bound:0, quotaOnly:1, contextVisible:null,
    message:'secret', update:'secret', mount:'secret', nativeLaunchName:'secret',
  }));
  assert.equal(result.state,'ready');
  assert.doesNotMatch(JSON.stringify(result),/secret/);
  assert.match(result.lines.join(' '),/已绑定 0.*仅额度 1.*上下文可见 —/);
  assert.equal(desktopStatus('{"phase":"partial"}').state,'partial');
  assert.throws(() => desktopStatus('{"phase":"constructor"}'));
});

test('radar is a public read without credentials and untrusted text cannot emit terminal escapes', async () => {
  const seen: string[] = [];
  const result = await radar(new AbortController().signal, async (url, init) => {
    seen.push(String(url));
    assert.equal(init?.credentials, 'omit');
    assert.deepEqual(init.headers,{});
    assert.equal(init.redirect,'error');
    if (seen.length === 1) return new Response(null, {status:503});
    return Response.json({calculatedAt:new Date().toISOString(),validUntil:new Date(Date.now() + 30000).toISOString(),
      answer:{state:'possible',headline:'\x1b]0;bad title\x07'}});
  });
  assert.equal(result.state,'ready');
  assert.deepEqual(seen,['https://codex-resets.com/api/v1/status','https://resetbeacon.com/api/forecast']);
  assert.doesNotMatch(result.lines.join(''),/[\x00-\x1f]/);
});

test('a missing per-event source is unknown even if there are no verified CLI responses', () => {
  const now = Date.now();
  const view = summarizeLocal({responses:[{
    at:now-5000,model:'gpt-6',child:false,guardian:false,compaction:false,input:54,cache:30,writes:0,output:6,
  }],partial:false,turns:[]},now,undefined,true);
  const options = {period:'latest',workspace:false} as const;
  const result = presentUsage(view,{...options,origin:'cli'});
  assert.equal(result.state,'partial');
  assert.deepEqual(result.data, {...result.data, requests:null, tokens:null, unknownOrigin:1});
  assert.deepEqual(view.byOrigin!.desktop.latest?.start,view.ranges.latest?.start);
  assert.equal(view.byOrigin!.unknown.latest?.tokens,60);
  assert.equal(view.ranges.latest?.tokens,60);
});

test('dashboard loads only selected tabs, re-verifies member on reuse, refreshes manually and restores the TTY', async t => {
  const home = await tempdir(t);
  const raw: boolean[] = [], frames: string[] = [];
  const input = Object.assign(new EventEmitter(), {
    isRaw:false,readableFlowing:false,setRawMode:(enabled:boolean) => raw.push(enabled),resume(){},pause(){},
  }) as unknown as typeof process.stdin;
  const output = Object.assign(new EventEmitter(), {
    rows:24, columns:120, write:(value:string) => frames.push(value),
  }) as unknown as typeof process.stdout;
  const owner = {binding:'workspace',member:'member'};
  let reads = 0, checks = 0, aborted = false;
  const accounts: Accounts = {
    salt:'test',
    identity:async () => ++checks === 1 ? {state:'signed-out'} : {state:'ready',owner},
    workspace:async () => assert.fail('unexpected workspace call'),
    quota: async signal => {
      if (++reads === 1) return {result:{state:'ready', windows:[{minutes:300,remaining:25,resetsAt:null}]},owner};
      return new Promise(resolve => signal.addEventListener('abort', () => {
        aborted = true;
        resolve({result:{state:'unavailable'}});
      }));
    },
  };
  const press = async (key:string) => { input.emit('data', key); await flush(); };
  const running = dashboard({home,accounts}, {period:'week',origin:'all',workspace:false},
    Promise.resolve('更新提示'),input,output);
  try {
    await flush();
    assert.equal(reads,0);
    assert.match(frames.at(-1)!,/更新提示.*\r\n/);
    await press('\x1b[C');
    assert.equal(reads,1);
    assert.match(frames.at(-1)!,/25%/);
    await press('\x1b[D');
    await press('\x1b[C');
    assert.equal(reads,1); // quota is revalidated, not re-fetched
    assert.match(frames.at(-1)!,/25%/);
    assert.ok(checks >= 3);
    await press('R');
    assert.equal(reads,2);
  } finally {
    await press('\x03');
    await running;
  }
  assert.equal(aborted,true);
  assert.deepEqual(raw,[true,false]);
  assert.equal(frames.at(-1),'\x1b[?25h\x1b[?1049l');
  assert.equal(input.listenerCount('data'),0);
});
