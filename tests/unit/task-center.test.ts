import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskCenter, currentWaitStat, type Observation, type Options } from '../../src/backend/task-center/index.ts';
import type { ExtensionScope, TaskSample } from '../../src/contracts/enhancements.ts';

const scope = (now: number): ExtensionScope => ({version: 1, scope:'opaque-binding', generation: 4, now});
const task = (observed: number, fields: Partial<Observation> = {}): Observation =>
  ({key:'opaque-run', source:'local', state:'running', observed, connected:true, completeSignals:true,
    canLocate:false, ...fields});
function replay() {
  const center = createTaskCenter(scope(0));
  return (at: number, fields: Partial<Observation> = {}, options?: Options) => {
    const {view,stats} = center.update(scope(at),[task(at,fields)],options);
    return {view,stats,row:view.rows[0]!};
  };
}

test('v1 sample and exact wait boundaries, duplicate mirrors and late requests', () => {
  const sample: TaskSample = {key:'t1',source:'local',state:'approval',observed:310000,since:0,connected:true,
    completeSignals:true,canLocate:false};
  const center = createTaskCenter(scope(0));
  const next = (at: number, item: TaskSample) => center.update(scope(at),[item,item]).view;
  const first = next(299999,{...sample,observed:299999});
  assert.equal(first.rows[0]?.state,'approval');
  assert.equal(first.attentionCount,0);
  assert.equal(next(300000,{...sample,observed:300000}).sidebarCount,1);
  for (let i = 0; i < 3; i++) {
    const current = next(310000,sample);
    assert.deepEqual([current.attentionCount,current.sidebarCount,current.rows.length],[1,1,1]);
    assert.equal(current.rows[0]?.userMs,310000);
    assert.equal(current.rows[0]?.reason,'approval');
  }
  const resolved = next(320000,{...sample,observed:320000,since:315000,state:'running'});
  assert.equal(resolved.sidebarCount,0);
  assert.equal(next(330000,sample).rows[0]?.state,'running');
  const input = replay();
  assert.equal(input(299999,{state:'input',since:0}).view.sidebarCount,0);
  assert.equal(input(300000,{state:'input',since:0}).row.reason,'input');
});

test('a 10 minute threshold then two distinct checks, progress and recovery', () => {
  const next = replay();
  const base = {progress:0};
  for (const t of [599999,600000,600000,629999]) assert.equal(next(t,base).view.sidebarCount,0);
  assert.equal(next(630000,base).row.reason,'stalled');
  assert.equal(next(650000,base).view.sidebarCount,1);
  assert.equal(next(650001,{progress:650001}).view.sidebarCount,0);
  for (let i = 1; i <= 10; i++) assert.equal(next(650001+i*60000,{progress:650001}).view.sidebarCount,0);
  assert.equal(next(1280001,{progress:650001}).view.sidebarCount,1);
});

test('the same heartbeat cannot verify itself, and no baseline or missing signals stays quiet', () => {
  for (const fields of [{}, {progress:0,completeSignals:false},{progress:0,connected:false},
    {state:'unknown' as const,progress:0},{state:'child' as const,since:0,progress:0}]) {
    const next = replay();
    for (const at of [600000,630000,650000]) assert.equal(next(at,fields).view.sidebarCount,0);
  }
  const center = createTaskCenter(scope(0));
  const sample = task(600000,{progress:0});
  for (const at of [600000,630000,660000,660001]) {
    const {view} = center.update(scope(at),[sample]);
    assert.equal(view.sidebarCount,0);
    if (at === 660001) assert.equal(view.rows[0]?.gap,'stale');
  }
});

test('long silent build, twenty minutes offline, sleep and reconnect never imply a terminal state or stall', () => {
  const next = replay();
  for (let at = 0; at <= 1200000; at += 60000) {
    const {row} = next(at,{state:'tool',since:0,progress:0});
    assert.equal(row.reason,null);
    assert.equal(row.stateMs,at);
    assert.equal(row.toolsMs,null);
  }
  const offline = next(2400000,{state:'failed',connected:false,since:0}).row;
  assert.deepEqual([offline.gap,offline.reason,offline.state],['offline',null,'unknown']);
  for (const at of [2410000,2440000,2540000,2570000]) {
    assert.equal(next(at,{progress:0,since:0}).view.sidebarCount,0);
  }
  const approval = replay();
  assert.equal(approval(300000,{state:'approval',since:0}).view.sidebarCount,1);
  assert.equal(approval(360001,{state:'approval',since:0}).view.sidebarCount,0);
  assert.equal(approval(370000,{state:'approval',since:0,connected:false}).row.gap,'offline');
  assert.equal(approval(380000,{state:'approval',since:0}).row.stateMs,0);
});

test('mirrors in two windows and three panes do not multiply elapsed, responses or terminal counts', () => {
  const center = createTaskCenter(scope(0));
  const s = task(10000,{started:0,since:0,tokens:100,responses:1});
  const child = task(10000,{key:'child',parent:s.key,started:3000,since:3000,tokens:40,responses:1});
  const proof = {tools:[{id:'a',start:0,end:8000},{id:'b',start:3000,end:10000},{id:'a',start:0,end:8000}]};
  const a = {...s,proof};
  const {view} = center.update(scope(10000),[a,a,a,child,child],
    {coverage:{local:{status:'verified',observed:10000,windows:2,panes:3}}});
  const row = view.rows[0]!;
  assert.deepEqual([view.rows.length,row.children.length,row.elapsedMs,row.tokens,row.toolsMs],[1,1,10000,100,10000]);
  assert.deepEqual(row.inclusive,{tokens:140,responses:2,runMs:10000});
  assert.equal(view.totals.tokens,140);
  assert.equal(view.coverage.local.windows,2);
  assert.equal(view.coverage.local.panes,3);
  const completed = task(12000,{state:'completed',ended:11000});
  const later = center.update(scope(12000),[completed,completed,task(12000,{key:'new-turn'})]).view;
  assert.equal(later.totals.completed,1);
  assert.equal(later.rows[1]?.state,'running');
  assert.equal(later.rows[0]?.elapsedMs,11000);
});

test('run union merges overlapping parent/child periods only on comparable clocks', () => {
  const one = task(8000,{since:0}), two = task(10000,{since:3000,parent:one.key,key:'second'});
  for (const source of ['local','dot'] as const) {
    const {view} = createTaskCenter(scope(0)).update(scope(10000),[one,{...two,source}]);
    assert.equal(view.rows[0]?.inclusive.runMs,source === 'local' ? 10000 : null);
  }
  const {view} = createTaskCenter(scope(0)).update(scope(10000),[
    {...one,proof:{clock:'same'}},{...two,source:'dot',proof:{clock:'same'}}]);
  assert.equal(view.rows[0]?.inclusive.runMs,10000);
});

test('reliable response identities form a union across levels and mirrors, excluding Guardian and snapshots', () => {
  const common = {id:'r1',input:92,output:8};
  const s = task(10,{proof:{usage:[common,common,{...common,id:'r2',guardian:true},{...common,id:'r3',snapshot:true}]}});
  const c = task(10,{key:'child',parent:s.key,proof:{usage:[common,{id:'c1',input:36,output:4}]}});
  const {view} = createTaskCenter(scope(0)).update(scope(10),[s,s,c,c]);
  assert.equal(view.rows[0]?.tokens,100);
  assert.equal(view.rows[0]?.responses,1);
  assert.deepEqual([view.totals.tokens,view.totals.responses],[140,2]);
  assert.deepEqual([view.rows[0]?.inclusive.tokens,view.rows[0]?.inclusive.responses],[140,2]);
  for (const invalid of [{...common,input:93},{...common,id:''},{...common,output:-1}]) {
    const other = task(10,{key:'new',proof:{usage:[invalid]}});
    const totals = createTaskCenter(scope(0)).update(scope(10),[s,other]).view.totals;
    assert.deepEqual([totals.tokens,totals.responses],[null,null]);
  }
  assert.equal(replay()(0,{tokens:0}).row.tokens,0);
  assert.equal(replay()(0,{tokens:NaN}).row.tokens,null);
});

test('ambiguous parentage, cycles, uncertain Dot mirrors and thread-only status are separate and excluded', () => {
  const a = task(10,{key:'a',tokens:20,canLocate:true}), b = {...a,key:'b'};
  const read = (...samples: Observation[]) => createTaskCenter(scope(0)).update(scope(10),samples).view;
  for (const samples of [
    [{...a,parent:'b'},{...b,parent:'a'}],
    [a,{...a,source:'dot' as const}],
    [{...a,parent:'missing'}, {...b,proof:{relation:'thread-only' as const}}],
  ]) {
    const view = read(...samples);
    assert.equal(view.rows.length,2);
    assert.equal(view.totals.excluded,2);
    assert.equal(view.totals.tokens,null);
    assert.ok(view.rows.every(row => !row.target && row.elapsedMs === null && row.tokens === null));
  }
  const multiple = read(a,b,task(10,{parent:'a'}),task(10,{parent:'b'}));
  assert.equal(multiple.rows.length,3);
  assert.equal(multiple.totals.excluded,1);
  assert.equal(multiple.totals.tokens,40);
  const mirror = read(a,{...b,source:'dot',proof:{localMirrorOf:'a'}});
  assert.equal(mirror.rows.length,1);
  assert.equal(mirror.rows[0]?.mirrored,true);
  assert.equal(mirror.totals.tokens,20);
});

test('ongoing child work suppresses parent stall, two children in trouble count once', () => {
  const center = createTaskCenter(scope(0));
  for (const at of [600000,630000,660000]) {
    const p = task(at,{progress:0});
    const c = task(at,{key:'child',parent:p.key,progress:at});
    const {view} = center.update(scope(at),[p,c]);
    assert.equal(view.sidebarCount,0);
  }
  const {view} = center.update(scope(670000),[task(670000,{progress:0}),
    task(670000,{key:'child',parent:'opaque-run',state:'blocked'}),
    task(670000,{key:'child2',parent:'opaque-run',state:'input',since:0})]);
  assert.equal(view.sidebarCount,1);
  assert.equal(view.rows[0]?.reason,null);
  assert.deepEqual(view.rows[0]?.children.map(c => c.reason),['blocked','input']);
});

test('timeline partitions observed status, tool times never inflate elapsed and plans can be replaced', () => {
  const next = replay();
  const a = next(1000,{started:0,since:500,plan:{done:1,total:3}}).row;
  assert.equal(a.runMs,500);
  assert.equal(a.unknownMs,500);
  const b = next(3000,{state:'approval',since:1500,plan:{done:2,total:4}}).row;
  assert.equal(b.plan?.total,4);
  assert.equal(b.userMs,1500);
  assert.equal(b.runMs,1000);
  next(5000,{state:'child',since:4000});
  const d = next(6000,{state:'interrupted',ended:5500,plan:{done:5,total:4}}).row;
  assert.deepEqual([d.elapsedMs,d.runMs,d.userMs,d.childMs,d.unknownMs,d.plan],[5500,1000,2500,1500,500,null]);
  assert.equal(next(9000,{state:'interrupted',ended:5500}).row.elapsedMs,5500);
  assert.equal(replay()(1000).row.observedOnly,true);
  assert.equal(replay()(1000,{started:2000}).row.gap,'clock');
});

test('only explicit completed, irrecoverable waits leave the trusted boundary, once, with fixed expiry', () => {
  for (const recordWaits of [false,true]) {
    const step = replay();
    const options = {recordWaits};
    const initial = step(1000,{state:'approval',since:0,title:'private label'},options);
    assert.deepEqual(initial.stats,[]);
    const ended = step(2000,{state:'running',since:1500},options);
    assert.deepEqual(ended.stats,recordWaits ? [
      {category:'approval',count:1,durationMs:1500,ended:1500,expires:1500+30*86400000}
    ] : []);
    assert.deepEqual(step(2000,{state:'running',since:1500},options).stats,[]);
    assert.deepEqual(step(3000,{state:'input',since:2500},options).stats,[]);
    assert.deepEqual(step(90000,{state:'running',since:89000},options).stats,[]);
    assert.doesNotMatch(JSON.stringify(ended.view),/expires|durationMs/);
  }
});

test('scope, generation, source health, timestamp and lifecycle invalidate old location handles', () => {
  for (const changed of [null,{...scope(100),scope:'another-member'},{...scope(100),generation:5},
    {...scope(100),version:0} as unknown as ExtensionScope,scope(9)]) {
    const center = createTaskCenter(scope(0));
    const p = task(10,{canLocate:true}), c = task(10,{key:'opaque-child',parent:p.key});
    const {view} = center.update(scope(10),[p,c,task(10,{key:'secret',proof:{binding:{...scope(10),scope:'other'}}})]);
    const row = view.rows[0]!;
    assert.equal(view.rows.length,1);
    assert.equal(row.children[0]?.target,'parent');
    assert.deepEqual(center.resolve(scope(10),row.children[0]!.handle),{key:p.key,source:p.source});
    assert.equal(center.resolve(scope(60011),row.handle),null);
    assert.equal(center.resolve(scope(10),'fake'),null);
    assert.doesNotMatch(JSON.stringify(view),/opaque-|secret/);
    assert.equal(center.update(changed,[]).view.status,'identity');
    assert.equal(center.resolve(scope(10),row.handle),null);
    assert.equal(center.update(scope(10),[p]).view.rows.length,0);
  }
  const center = createTaskCenter(scope(0));
  const {view} = center.update(scope(100),[task(100,{state:'blocked',canLocate:true})],
    {coverage:{local:{status:'unavailable'}}});
  assert.equal(view.sidebarCount,0);
  assert.equal(view.rows[0]?.target,null);
});

test('contradictions at a tie are not resolved by pane order, and disappearing is not success', () => {
  const center = createTaskCenter(scope(0));
  const a = task(1,{state:'blocked'}), b = task(1,{state:'completed',ended:1});
  const row = center.update(scope(1),[a,b]).view.rows[0]!;
  assert.deepEqual([row.state,row.gap,row.attention],['unknown','conflict',false]);
  const next = center.update(scope(2),[task(2)]).view;
  assert.equal(next.rows[0]?.state,'running');
  assert.equal(center.update(scope(3),[],{mode:'delta'}).view.rows.length,1);
  const empty = center.update(scope(4),[]).view;
  assert.deepEqual([empty.rows.length,empty.totals.completed],[0,0]);
});

test('all 16 switch combinations and no replay when waiting is re-enabled', () => {
  for (let i=0;i<16;i++) {
    const flags = {tasks:!!(i&1),waiting:!!(i&2),sidebar:!!(i&4)}, enabled = !!(i&8);
    const center = createTaskCenter(scope(0));
    const {view} = center.update(scope(300000),[task(300000,{state:'input',since:0}),
      task(300000,{key:'other',state:'blocked'})],{enabled,flags});
    const on = enabled && flags.tasks;
    assert.equal(view.rows.length,on ? 2 : 0);
    assert.equal(view.attentionCount,on ? (flags.waiting ? 2 : 1) : 0);
    assert.equal(view.sidebarCount,flags.sidebar ? view.attentionCount : 0);
    if (on) assert.equal(view.rows[0]?.userMs,300000);
  }
  const next = replay(), fields = {state:'approval' as const,since:0};
  next(300000,fields,{flags:{tasks:true,waiting:false,sidebar:true}});
  assert.equal(next(300001,fields).view.sidebarCount,0);
  for (let i=1;i<=5;i++) assert.equal(next(300001+i*60000,fields).view.sidebarCount,i === 5 ? 1 : 0);
});

test('terminal states stay separate and no active clock is inferred for missing end time', () => {
  const s = createTaskCenter(scope(0));
  const {view} = s.update(scope(123),[task(123,{key:'one',state:'completed'}),
    task(123,{key:'two',state:'failed'}),task(123,{key:'three',state:'interrupted'})]);
  assert.equal(view.sidebarCount,0);
  assert.equal(view.totals.completed,1);
  assert.equal(view.totals.failed,1);
  assert.equal(view.totals.interrupted,1);
  assert.ok(view.rows.every(r=>r.elapsedMs === null));
});

test('a completed plan step, measured tool or a newly ended child rebuts a pending stall check', () => {
  for (const event of ['plan','tool','child']) {
    const center = createTaskCenter(scope(0));
    const current = {progress:0,plan:{done:1,total:3}};
    center.update(scope(600000),[task(600000,current)]);
    const main = task(630000,current);
    if (event === 'plan') main.plan = {done:2,total:3};
    if (event === 'tool') main.proof = {tools:[{id:'compile',start:300000,end:620000}]};
    const samples = [main];
    if (event === 'child') samples.push(task(630000,{key:'done',parent:main.key,state:'completed',ended:625000}));
    assert.equal(center.update(scope(630000),samples).view.sidebarCount,0,event);
  }
});

test('unreliable evidence and a future clock reading require fresh confirmation after recovery', () => {
  const next = replay();
  next(350000,{state:'input',since:0,completeSignals:false});
  assert.equal(next(360000,{state:'input',since:0}).view.sidebarCount,0);
  const center = createTaskCenter(scope(0));
  assert.equal(center.update(scope(10),[task(999999)]).view.rows[0]?.gap,'clock');
  assert.equal(center.update(scope(11),[task(11)]).view.rows[0]?.state,'running');
});

test('a key that becomes safe to locate again cannot resurrect an old capability or redirect a child', () => {
  const center = createTaskCenter(scope(0));
  const root = task(1,{canLocate:true}), child = task(1,{key:'child',parent:root.key});
  const first = center.update(scope(1),[root,child]).view.rows[0]!;
  const direct = center.update(scope(2),[root,{...child,observed:2,canLocate:true}]).view.rows[0]!.children[0]!;
  assert.equal(center.resolve(scope(2),first.children[0]!.handle),null);
  assert.deepEqual(center.resolve(scope(2),direct.handle),{source:'local',key:'child'});
  center.update(scope(3),[task(3)]);
  center.update(scope(4),[task(4,{canLocate:true})]);
  assert.equal(center.resolve(scope(4),first.handle),null);
});

test('quarantined evidence cannot leak a previous timeline into a thread-only row', () => {
  const next = replay();
  next(300000,{state:'approval',since:0});
  const {row} = next(305000,{proof:{relation:'thread-only'}});
  assert.deepEqual([row.elapsedMs,row.userMs,row.unknownMs],[null,null,null]);
});

test('ambiguous terminal conflicts are independent of mirror order and can be reverified', () => {
  for (const reverse of [true,false]) {
    const center = createTaskCenter(scope(0));
    const samples = [task(10,{state:'completed',ended:10}),task(10,{state:'running'})];
    center.update(scope(10),reverse ? samples.reverse() : samples);
    assert.equal(center.update(scope(11),[task(11)]).view.rows[0]?.state,'running');
  }
});

test('restoring analysis after a pause requires a new live wait or stall interval', () => {
  const center = createTaskCenter(scope(900000),{resumed:true});
  for (const t of [900000,930000,990000,1050000,1110000,1170000,1200000]) {
    const {view} = center.update(scope(t),[task(t,{state:'input',since:0}),task(t,{key:'other',progress:0})]);
    assert.equal(view.sidebarCount,t === 1200000 ? 1 : 0);
  }
});

test('wait stats expire at the original 30-day boundary and cannot be renewed on read', () => {
  const step = replay();
  step(100,{state:'input',since:0});
  const stat = step(1000,{state:'running',since:500},{recordWaits:true}).stats[0]!;
  const boundary = 500 + 30*86400000;
  assert.ok(currentWaitStat(stat,boundary-1));
  assert.ok(!currentWaitStat(stat,boundary));
  assert.ok(!currentWaitStat({...stat,expires:boundary+1},boundary));
  assert.ok(!currentWaitStat(stat,499));
  const incomplete = replay();
  incomplete(100,{state:'input',since:0,completeSignals:false});
  assert.deepEqual(incomplete(1000,{state:'running',since:500},{recordWaits:true}).stats,[]);
});
