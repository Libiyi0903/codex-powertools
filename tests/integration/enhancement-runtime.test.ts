import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempdir,threadA,threadB } from '../fixtures/metrics-fixtures.ts';
import { MetricsReader } from '../../src/backend/metrics/metrics-reader.ts';
import { localOwner } from '../../src/adapters/local-session/usage-index.ts';
import { ExtensionRuntime } from '../../src/backend/enhancements/runtime.ts';
import { ExtensionPreferences } from '../../src/backend/enhancements/preferences.ts';
import { extensionTaskKey } from '../../src/backend/session/extension-tasks.ts';
import type { Reading } from '../../src/contracts/desktop-bridge.ts';

test('bound window, dashboard, verified focus target, settings and invalidation share the same scope',async t=>{
  const home = await tempdir(t), rollout = join(home,'sample.jsonl');
  const salt = 'temporary', member = localOwner(salt,'acct','member');
  const preferences = new ExtensionPreferences();
  const hub = new ExtensionRuntime({home,salt,preferences,root:home});
  const reader = new MetricsReader({cwd:home,threadId:threadA,label:'Demo',rollout});
  t.after(async()=>{hub.clear();await reader.close();});
  const now = Date.now(), turn = 'turn-private';
  const row = (type:string,payload:object,ms=0)=>JSON.stringify({timestamp:new Date(now+ms).toISOString(),type,payload});
  const token = (n:number,cache:number)=>row('token_usage_record',{thread_id:threadA,turn_id:turn,
    response_id:'reply-'+n,model:'gpt-6.3-astra',
    usage:{input_tokens:20000,cached_input_tokens:cache,output_tokens:50,total_tokens:20050}},n);
  writeFileSync(rollout,[
    row('session_meta',{cwd:home,id:threadA,creator_account_id:'acct',creator_user_id:'member',account_scoped:true}),
    row('event_msg',{type:'task_started',turn_id:turn}),
    row('turn_context',{turn_id:turn,cwd:'C:/Work/ProjectX'}),
    token(-2000,18000),token(-1000,2000),
  ].join('\n')+'\n');
  reader.enableTaskEvidence(true);
  await reader.readBurst(()=>true);
  const thread = extensionTaskKey(salt,'local',threadA);
  const reading:Reading = {revision:3,threadId:threadA,state:'identified',
    extensionTasks:{...member,epoch:'first',at:now,rows:[{
      source:'local',state:'approval',thread,turn:extensionTaskKey(salt,'local',threadA,turn),
      observed:now,since:now-320000,completeSignals:true}]}};
  const dash:Reading={state:'no-composer',threadId:null,revision:7,
    tracker:{open:true,serial:4,page:'tasks'}};
  const board = () => hub.sample('board',member,dash,[{input:dash}],now)[0]!;
  hub.begin(1);
  const live = hub.sample('one',member,reading,[{input:reading,reader}],now)[0]!;
  assert.equal(Object.hasOwn(live,'cache'),false);
  assert.deepEqual(Object.keys(live.flags).sort(),['exportChat','handoff','sidebar','tasks','waiting']);
  assert.equal(live.attention,1);
  const data = board();
  const task = data.tasks!.rows[0]!;
  assert.equal(task.tokens,40100);
  assert.equal(task.project,'ProjectX');
  assert.equal(hub.locate(member,task.handle)?.windowKey,'one');
  assert.doesNotMatch(JSON.stringify([data,live]), /turn-private|reply-|creator_user_id|019cf000|C:\/Work/);
  const other = localOwner(salt,'acct','other');
  assert.equal(hub.sample('board',other,dash,[{input:dash}],now)[0]?.tasks?.rows.length,0);
  assert.equal(hub.locate(other,task.handle),undefined);
  assert.equal(hub.sample('one',other,reading,[{input:reading,reader}],now)[0]?.attention,0);
  assert.equal(hub.locate(member,task.handle),undefined);
  await preferences.change('pt:ext:tasks:0:0:0',0);
  hub.begin(1);
  assert.equal(board().tasks,undefined);
  assert.equal(hub.sample('one',undefined,reading,[{input:reading,reader}],now)[0]?.verified,false);
  await preferences.change('pt:ext:tasks:1:1:0',0);
  hub.begin(1);
  const resumed = hub.sample('one',member,reading,[{input:reading,reader}],now)[0]!;
  assert.equal(resumed.attention,0,'re-enabling does not replay earlier waits');
  const handle = board().tasks!.rows[0]!.handle;
  await preferences.change('pt:ext:handoff:0:2:0',0);
  hub.begin(1);
  assert.equal(board().tasks!.rows[0]!.handle,handle,'handoff preferences preserve the task timeline');
  assert.equal(board().tasks!.coverage.local.windows,2);
  assert.equal(board().tasks!.coverage.local.panes,1);
  assert.equal(board().tasks!.coverage.dot.status,'unavailable');
  hub.begin(2);
  assert.equal(hub.locate(member,handle),undefined);
});

test('one response mirrored by a parent and child counts once and inconsistent copies suppress totals',async t=>{
  const home = await tempdir(t), salt = 'ephemeral', member = localOwner(salt,'acct','member');
  const now = Date.now(), preferences = new ExtensionPreferences();
  for (const conflict of [false,true]) {
    const hub = new ExtensionRuntime({home,salt,preferences});
    hub.begin(1);
    const parent = extensionTaskKey(salt,'local',threadA,'run-0');
    for (const [index,threadId] of [threadA,threadB].entries()) {
      const rollout = join(home,index+'-'+conflict+'.jsonl'), turn = 'run-'+index;
      const reader = new MetricsReader({cwd:home,threadId,label:'Demo',rollout});
      t.after(()=>reader.close());
      const row = (type:string,payload:object)=>JSON.stringify({timestamp:new Date(now-100).toISOString(),type,payload});
      writeFileSync(rollout,[
        row('session_meta',{cwd:home,id:threadId,creator_account_id:'acct',creator_user_id:'member',account_scoped:true}),
        row('event_msg',{type:'task_started',turn_id:turn}),
        row('token_usage_record',{thread_id:threadId,turn_id:turn,response_id:'shared-reply',model:'example',
          usage:{input_tokens:20000,cached_input_tokens:12000,output_tokens:50+(conflict ? index:0),
            total_tokens:20050+(conflict ? index:0)}})
      ].join('\n')+'\n');
      reader.enableTaskEvidence(true);
      await reader.readBurst(()=>true);
      const input:Reading = {revision:1,threadId,state:'identified',extensionTasks:{
        ...member,epoch:'first',at:now,rows:[{source:'local',thread:extensionTaskKey(salt,'local',threadId),
          turn:extensionTaskKey(salt,'local',threadId,turn),state:'tool',observed:now,completeSignals:true,
          intervals:[{start:now-10,end:now}],parent:index ? parent:undefined}]}};
      hub.sample('window-'+index,member,input,[{input,reader}],now);
    }
    const dash:Reading={state:'no-composer',threadId:null,revision:7,tracker:{open:true,serial:4,page:'tasks'}};
    const {tasks} = hub.sample('board',member,dash,[{input:dash}],now)[0]!;
    const root = tasks!.rows[0]!;
    assert.equal(root.children.length,1);
    assert.equal(root.tokens,20050);
    assert.equal(root.inclusive.responses,conflict ? null:1);
    assert.equal(tasks!.totals.responses,conflict ? null:1);
    assert.equal(tasks!.totals.tokens,conflict ? null:20050);
    assert.doesNotMatch(JSON.stringify(tasks),/shared-reply|[0-9a-f]{64}|019cf000/);
    hub.clear();
  }
});
