import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExtensionTasks, extensionTaskKey } from '../../src/backend/session/extension-tasks.ts';
import type { ExtensionTaskBatch, ExtensionTaskRow } from '../../src/adapters/desktop/extension-tasks.ts';
import type { ComposerReading } from '../../src/contracts/desktop-bridge.ts';

const now = 500_000;
const owner = {binding:'private-workspace',member:'private-member'};
const salt = 'private-salt';
const hash = (id:string,turn?:string) => extensionTaskKey(salt,'local',id,turn);
const pane = (threadId:string,paneId = 0): ComposerReading => ({state:'identified',threadId,paneId,revision:paneId+1});
const batch = (...rows:ExtensionTaskRow[]):ExtensionTaskBatch => ({...owner,epoch:'epoch-a',at:now,rows});
function row(id:string,more:Partial<ExtensionTaskRow> = {}): ExtensionTaskRow {
  return {thread:hash(id),turn:hash(id,'turn'),observed:now,source:'local',state:'running',completeSignals:true,...more};
}
test('only verified members and thread owners, never leak bridge or caller fields',()=>{
  const a = new ExtensionTasks(salt);
  const record = Object.assign(row('private-one'),{title:'private-title',project:'private-path',tokens:999});
  a.update('window',owner,batch(record),[],now);
  assert.deepEqual(a.samples(owner,now),[]);
  a.update('window',owner,batch(record),[],now,undefined,id=>id===record.thread);
  const rows = a.samples(owner,now);
  assert.equal(rows.length,1);
  assert.equal(rows[0]?.tokens,undefined);
  assert.doesNotMatch(JSON.stringify(rows),/private-|[a-f0-9]{64}/);
  assert.deepEqual(a.samples({...owner,member:'unrelated'},now),[]);
  assert.deepEqual(a.samples({binding:owner.binding},now),[]);
  a.update('window',owner,{...batch(record),member:'other'},[pane('private-one')],now);
  assert.deepEqual(a.samples(owner,now),[]);
});
test('two windows and split panes deduplicate a turn, usage and revocable location',()=>{
  const a = new ExtensionTasks(salt);
  const main = row('a'), child = row('b',{parent:main.turn,intervals:[{start:20,end:40},{start:30,end:50}]});
  const usage = (thread:string, turn:string) => {
    assert.equal(turn, thread===main.thread ? main.turn:child.turn);
    return {tokens:thread===main.thread ? 100 : 40,responses:1};
  };
  a.update('one',owner,batch(main,child),[pane('a'),pane('b',2)],now,usage);
  a.update('two',owner,batch(main),[pane('a')],now,usage);
  const rows = a.samples(owner,now);
  assert.equal(rows.length,2);
  const childRow = rows.find(x=>x.parent)!;
  assert.deepEqual(childRow.proof?.tools?.map(x=>[x.start,x.end]),[[20,40],[30,50]]);
  assert.deepEqual(a.locate(owner,childRow.key,now),{windowKey:'one',threadId:'b',paneId:2,revision:3});
  assert.equal(rows.reduce((sum,x)=>sum+x.tokens!,0),140);
  assert.equal(rows.find(x=>x.key===childRow.parent)?.tokens,100);
  assert.equal(a.locate({...owner,binding:'different'},childRow.key,now),undefined);
  a.remove('one');
  assert.equal(a.locate(owner,childRow.key,now),undefined);
  assert.equal(a.samples(owner,now).length,1);
  a.clear();
  assert.deepEqual(a.samples(owner,now),[]);
});
test('a verified window with an older or missing current turn cannot be focused',()=>{
  const a = new ExtensionTasks(salt);
  const snapshot = batch(row('x'));
  const target = (turn?:string) => {
    a.update('one',owner,snapshot,[pane('x')],now,undefined,undefined,undefined,()=>turn);
    const [sample] = a.samples(owner,now);
    return a.locate(owner,sample!.key,now);
  };
  assert.equal(target(),undefined);
  assert.equal(target(hash('x','previous')),undefined);
  assert.equal(target(hash('x','turn'))?.threadId,'x');
});

test('dashboard release retains a bounded ownership proof, never focus, never across generations',()=>{
  const a = new ExtensionTasks(salt);
  const b = batch(row('a'));
  a.update('one',owner,b,[pane('a')],now,()=>({tokens:144,responses:2}),undefined,()=> 'Project-A');
  const key = a.samples(owner,now)[0]!.key;
  a.update('one',owner,{...b,at:now+100},[],now+100);
  assert.equal(a.samples(owner,now+100)[0]!.key,key);
  assert.equal(a.samples(owner,now+100)[0]!.tokens,144);
  assert.equal(a.samples(owner,now+100)[0]!.project,'Project-A');
  const next = {...b,at:now+120,rows:[row('a',{turn:hash('a','new')})]};
  a.update('one',owner,next,[],now+120);
  assert.equal(a.samples(owner,now+120)[0]!.tokens,undefined);
  assert.equal(a.samples(owner,now+120)[0]!.project,undefined);
  assert.equal(a.locate(owner,key,now+120),undefined);
  a.update('one',owner,{...b,at:now+30_001},[],now+30_001);
  assert.deepEqual(a.samples(owner,now+30_001),[]);
  a.update('one',owner,{...b,at:now+31_000},[pane('a')],now+31_000);
  a.update('one',owner,{...b,at:now+31_100,epoch:'epoch-b'},[],now+31_100);
  assert.deepEqual(a.samples(owner,now+31_100),[]);
  a.update('one',owner,{...b,epoch:'epoch-c',at:now+31_200},[pane('a')],now+31_200);
  assert.deepEqual(a.samples(owner,now+62_000),[]);
});
test('conflicting turns, invalid parents, duplicates and missing turn identities never imply a valid family',()=>{
  const a = new ExtensionTasks(salt);
  const x = row('x'),y = row('y',{parent:x.turn});
  x.parent = y.turn;
  a.update('one',owner,batch(x,y,row('z',{turn:undefined})),[],now,undefined,()=>true);
  const rows = a.samples(owner,now);
  assert.ok(rows.every(r=>!r.parent));
  assert.deepEqual(rows.map(r=>r.proof?.relation),['uncertain','uncertain','thread-only']);
  a.update('two',owner,batch(row('x',{turn:hash('x','other')})),[pane('x')],now);
  const blocked = a.samples(owner,now).find(r=>r.state==='unknown')!;
  assert.equal(blocked.completeSignals,false);
  assert.equal(a.locate(owner,blocked.key,now),undefined);
});

test('missing batch admits only verified busy threads, never locations, usage or real task flags',()=>{
  const a = new ExtensionTasks(salt);
  const busy: ComposerReading = {...pane('a'),desktopTask:{task:'busy',epoch:3}};
  const inactive: ComposerReading = {...pane('b',1),desktopTask:{task:'idle',epoch:4}};
  const uncertain: ComposerReading = {...pane('c',2),desktopTask:{task:'unknown',epoch:5}};
  for (const missing of [null,undefined]) {
    a.update('one',owner,missing,[busy,inactive,uncertain,{...busy,state:'no-thread'}],now,
      ()=>assert.fail('no turn proof'),undefined,id=>id===hash('a') ? '地图项目' : undefined);
    const rows = a.samples(owner,now);
    assert.equal(rows.length,1);
    const item = rows[0]!;
    assert.equal(item.state,'running');
    assert.equal(item.project,'地图项目');
    assert.equal(item.proof?.relation,'thread-only');
    assert.equal(item.canLocate,false);
    assert.equal(item.completeSignals,false);
    assert.equal(item.tokens,undefined);
    assert.equal(a.locate(owner,item.key,now),undefined);
  }
  for (const invalid of [{...batch(),member:'foreign'},{...batch(),binding:'other'},
      {...batch(),epoch:''},{...batch(),at:now-30_001}]) {
    a.update('one',owner,invalid,[busy],now);
    assert.deepEqual(a.samples(owner,now),[]);
  }
  a.update('one',{binding:owner.binding},null,[busy],now);
  assert.deepEqual(a.samples(owner,now),[]);
  a.update('one',owner,batch(row('a')),[pane('a')],now);
  const key = a.samples(owner,now)[0]!.key;
  assert.equal(a.locate(owner,key,now)?.windowKey,'one');
  a.update('two',owner,null,[{...busy,paneId:9}],now);
  assert.equal(a.locate(owner,key,now)?.windowKey,'one');
  a.update('one',owner,null,[busy],now);
  assert.equal(a.locate(owner,key,now),undefined);
});

test('same-turn mirrors retain independent verified fields in either order and reject disagreements',()=>{
  for (const order of [['reader','mirror'],['mirror','reader']]) {
    const a = new ExtensionTasks(salt);
    const snapshot = (when:number)=>({...batch(row('a',{observed:when})),at:when});
    for (const id of order) {
      if (id==='reader') a.update(id,owner,snapshot(now),[pane('a')],now,
        ()=>({tokens:140,responses:4}),undefined,()=> 'Project-A');
      else a.update(id,owner,snapshot(now+10),[pane('a')],now+10);
    }
    const items = a.samples(owner,now+10);
    assert.equal(items.length,1);
    assert.equal(items[0]!.tokens,140);
    assert.equal(items[0]!.responses,4);
    assert.equal(items[0]!.project,'Project-A');
    assert.equal(items[0]!.observed,now+10);
    a.update('other',owner,snapshot(now+20),[pane('a')],now+20,
      ()=>({tokens:140,responses:4}),undefined,()=> 'Project-A');
    assert.equal(a.samples(owner,now+20)[0]?.tokens,140);
    a.update('other',owner,snapshot(now+30),[pane('a')],now+30,
      ()=>({tokens:160,responses:4}),undefined,()=> 'Project-B');
    const conflicting = a.samples(owner,now+30);
    assert.equal(conflicting.length,1);
    assert.equal(conflicting[0]?.tokens,undefined);
    assert.equal(conflicting[0]?.responses,undefined);
    assert.equal(conflicting[0]?.project,undefined);
    a.remove('other');
    assert.equal(a.samples(owner,now+30)[0]?.tokens,140);
    a.update('reader',owner,snapshot(now+50),[],now+50);
    a.update('mirror',owner,snapshot(now+30_001),[pane('a')],now+30_001);
    const expired = a.samples(owner,now+30_001);
    assert.equal(expired[0]?.tokens,undefined);
    assert.equal(expired[0]?.project,undefined);
  }
});

test('project callback is not identity evidence and cannot carry a path, email, UUID or foreign metadata',()=>{
  const a = new ExtensionTasks(salt);
  const b = batch(row('x'));
  a.update('one',owner,b,[],now,undefined,undefined,()=>assert.fail('unverified owner'));
  assert.deepEqual(a.samples(owner,now),[]);
  for (const value of ['D:\\folder\\user','/home/user','person@example.org',
      'aaaa1111-bbbb-4ccc-addd-111111111111',hash('x'),'data\nsecret']) {
    a.update('one',owner,b,[pane('x')],now,undefined,undefined,()=>value);
    assert.equal(a.samples(owner,now)[0]?.project,undefined);
  }
  a.update('one',owner,batch(row('x',{source:'dot'})),[],now,undefined,undefined,
    ()=>assert.fail('no local project for Dot'));
  assert.equal(a.samples(owner,now)[0]?.project,undefined);
  assert.equal(a.samples(owner,now)[0]?.proof?.relation,'uncertain');
});
