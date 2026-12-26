import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { runInThisContext } from 'node:vm';
import { test, type TestContext } from 'node:test';
import { observeExtensionTasks } from '../../src/adapters/desktop/extension-tasks.ts';
import { extensionTasksBridge } from '../../src/adapters/desktop/extension-tasks-bridge.ts';
import { createTaskCenter } from '../../src/backend/task-center/index.ts';
import { extensionTaskKey, ExtensionTasks } from '../../src/backend/session/extension-tasks.ts';
import type { Rpc } from '../../src/adapters/desktop/desktop-requests.ts';

const salt = 'test-secret';
const hash = (value:string) => createHash('sha256').update(salt + ':' + value).digest('hex');
function setup(t: TestContext) {
  const now = Date.now();
  const login = {accountId:'private-workspace',authenticatedUserId:'private-member',userId:'private-user',hasChatGptToken:true};
  const query = (queryKey:unknown[],data:unknown) => ({queryKey,state:{data,dataUpdatedAt:now,status:'success',
    isInvalidated:false},getObserversCount:()=>1,isActive:()=>true});
  const account = query(['vscode','account-info'],login);
  const profile = {id:'private-dot',status:'active',scope:'personal',active_root_thread_id:'private-root',
    messaging_room_id:'private-room'};
  const qs = [account,query(['cloud-aeon-profiles',login.accountId,login.userId],[profile]),
    query(['cloud-aeon-attached-threads',login.accountId,login.userId,profile.id],
      [{thread_id:'private-root'},{thread_id:'private-child'}]),
    query(['aeon-created-thread-status','durable','private-child'],{status:'needsInput'}),
    query(['aeon-created-thread-status','durable','private-orphan'],{status:'inProgress'})];
  const subscribers = new Set<(e:{query:object})=>void>();
  const cache = {
    findAll({queryKey}:{queryKey:unknown[]}) { return qs.filter(q=>queryKey.every((k,i)=>q.queryKey[i]===k)); },
    subscribe(cb:(e:{query:object})=>void) { subscribers.add(cb); return ()=>subscribers.delete(cb); },
  };
  const listeners = new Set<(v:object)=>void>();
  const calls: {method:string;params:Record<string,unknown>}[] = [];
  const active = {type:'active',activeFlags:['waitingOnApproval']};
  const local = {
    async getHostId(){return 'local';},
    subscribe({listener}:{listener:(v:object)=>void}) {
      listeners.add(listener);
      const lease = {[Symbol.dispose](){listeners.delete(listener);}};
      return Object.assign(Promise.resolve(lease),lease);
    },
    async sendRequest(method:string, params:Record<string,unknown>) {
      calls.push({method,params});
      if(method==='thread/loaded/list') return params.cursor===null ?
        {data:['private-a'],nextCursor:'next'} : {data:['private-b'],nextCursor:null};
      if(method==='thread/read')return {thread:{id:params.threadId,status:params.threadId==='private-a'?active:
        {type:'active',activeFlags:['waitingOnUserInput']},
        get turns(){throw new Error('turns accessed');},get title(){throw new Error('title accessed');}}};
      throw new Error('Unsupported call');
    },
  };
  const token = {__scopeBrand:'AppScope'};
  const familyBindings = new Map<object, Map<string,unknown>>();
  const managers = new Map<string,unknown>(), connections = new Map<string,unknown>();
  const durable = {
    async getHostId(){return 'durable';},
    subscribe({listener}:{listener:(values:object[])=>void}) {
      listener([{conversationId:'private-root',threadRuntimeStatus:{type:'active',activeFlags:[]}},
        {conversationId:'private-unlinked',threadRuntimeStatus:{type:'active',activeFlags:['waitingOnApproval']}}]);
      const lease = {[Symbol.dispose](){}};
      return Object.assign(Promise.resolve(lease),lease);
    },
  };
  familyBindings.set({scope:token,kind:'signal-family'},managers);
  familyBindings.set({scope:token},connections);
  for(const hostId of ['local','durable']) {
    managers.set(hostId,{value:{revision:1,last:{status:'ready',client:{hostId,rpc:hostId==='local'?local:durable}}}});
    connections.set(hostId,{value:{state$:{last:'connected'},revision$:{last:1},disconnectCount$:{last:0}}});
  }
  const stream = {type:'calpico-room-live-state',version:1,room_id:profile.messaging_room_id,subscription_id:'private-lease',
    threads:[{thread_id:'private-root',turn_id:'private-turn',stream_state:'attached',turn_status:'in_progress',is_active:true,
      get summary(){throw new Error('summary accessed');}}]};
  familyBindings.set({scope:token,kind:'readable-family'},new Map([[profile.messaging_room_id,{
    value:{last:stream,subs:{}},cacheKey:profile.messaging_room_id,disposal:{retainCount:1,signal:{last:false}}}]]));
  const app = {token,familyBindings,queryClient:{getQueryCache:()=>cache}};
  const win = Object.assign(new EventTarget(),{setTimeout,clearTimeout,navigator:{onLine:true},
    __codexRoot:{_internalRoot:{current:{memoizedProps:{value:new Map([[Symbol(),app]])}}}}});
  const doc = Object.assign(new EventTarget(),{readyState:'complete',hidden:false});
  const prev = new Map<string, PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:win,document:doc})) {
    prev.set(name,Object.getOwnPropertyDescriptor(globalThis,name));
    Object.defineProperty(globalThis,name,{value,configurable:true});
  }
  const observer: ReturnType<typeof observeExtensionTasks> =
    runInThisContext('('+observeExtensionTasks.toString()+')('+JSON.stringify(salt)+',5000)');
  t.after(()=>{
    observer.dispose();
    for(const [name,value] of prev) {
      if(value) Object.defineProperty(globalThis,name,value);
      else Reflect.deleteProperty(globalThis,name);
    }
  });
  const notify = (method:string, data:object) => {
    for(const cb of listeners) cb({method,params:{threadId:'private-a',...data}});
  };
  return {observer,notify,local,active,listeners,connections,login,qs,account,subscribers,doc,win,calls};
}

test('serialized observer checks identity and all loaded pages, scoped Dot live/linked tasks only',async t=>{
  const p = setup(t);
  await p.observer.read();
  await setImmediate();
  const batch = (await p.observer.read())!;
  assert.equal(batch.binding,hash(p.login.accountId));
  assert.equal(batch.member,hash(JSON.stringify(['member',p.login.authenticatedUserId])));
  assert.deepEqual(batch.rows.map(r=>[r.source,r.state]),[
    ['local','approval'],['local','input'],['dot','running'],['dot','input']]);
  assert.equal(batch.rows[0]!.thread,extensionTaskKey(salt,'local','private-a'));
  assert.equal(batch.rows[2]!.turn,extensionTaskKey(salt,'dot','private-root','private-turn'));
  assert.doesNotMatch(JSON.stringify(batch),/private-|test-secret/);
  assert.equal(p.calls.length,4);
  assert.equal(p.calls.filter(c=>c.method==='thread/read' && c.params.includeTurns===false).length,2);
  p.doc.hidden = true;
  const background = (await p.observer.read())!.rows.filter(r=>r.source==='dot');
  assert.equal(background.length,2);
  assert.ok(background.every(r=>r.turn===undefined));
  p.qs[2]!.state.isInvalidated = true;
  assert.equal((await p.observer.read())!.rows.some(r=>r.source==='dot'),false);
  p.login.hasChatGptToken = false;
  assert.equal(await p.observer.read(),null);
  assert.equal(p.listeners.size,0);
  assert.equal(p.subscribers.size,0);
});

test('turn, plan, tools and approval events never copy private data or accept a stale completion',async t=>{
  const p = setup(t);
  await p.observer.read();
  await setImmediate();
  const turnId = 'private-new';
  p.active.activeFlags = [];
  p.notify('turn/started',{turn:{id:turnId}});
  await p.observer.read();
  await setImmediate();
  const current = async () => (await p.observer.read())!.rows.find(r=>r.thread===extensionTaskKey(salt,'local','private-a'))!;
  p.notify('turn/plan/updated',{turnId,plan:[{status:'completed',step:'private-step'},{status:'inProgress'}]});
  p.notify('item/started',{turnId,item:{type:'commandExecution',id:'private-tool',command:'private-command'}});
  const row = await current();
  assert.equal(row.state,'tool');
  assert.deepEqual(row.plan,{done:1,total:2});
  assert.equal(row.turn,extensionTaskKey(salt,'local','private-a',turnId));
  assert.doesNotMatch(JSON.stringify(row),/private-|test-secret/);
  p.notify('turn/completed',{turn:{id:'private-old',status:'completed'}});
  assert.equal((await current()).state,'tool');
  p.notify('item/completed',{turnId,item:{type:'commandExecution',id:'private-tool'}});
  assert.equal((await current()).state,'running');
  assert.equal((await current()).intervals?.length,1);
  p.notify('thread/status/changed',{status:{type:'active',activeFlags:['waitingOnApproval']}});
  assert.equal((await current()).state,'approval');
  p.notify('turn/completed',{turn:{id:turnId,status:'interrupted'}});
  assert.equal((await current()).state,'interrupted');
  p.observer.dispose();
  assert.equal(await p.observer.read(),null);
  assert.equal(p.listeners.size,0);
  assert.equal(p.subscribers.size,0);
});

test('in-flight reads cannot cross account, generation, freeze or disconnection',async t=>{
  const p = setup(t);
  const first = p.observer.read();
  p.login.authenticatedUserId='private-new';
  assert.equal(await first,null);
  const fresh = (await p.observer.read())!;
  assert.equal(fresh.member,hash(JSON.stringify(['member','private-new'])));
  p.doc.dispatchEvent(new Event('freeze'));
  assert.equal(await p.observer.read(),null);
  p.doc.dispatchEvent(new Event('resume'));
  assert.notEqual((await p.observer.read())!.epoch,fresh.epoch);
  p.connections.delete('local');
  await setImmediate();
  assert.ok((await p.observer.read())!.rows.every(r=>r.source==='dot'));
  p.win.dispatchEvent(new Event('pagehide'));
  assert.equal(p.observer.disposed,true);
  assert.equal(p.listeners.size,0);
});

test('off-pane tasks need a fresh native creator pair and cannot grant focus, titles or usage', async t => {
  let now = 1700000000000;
  t.mock.method(Date,'now',()=>now);
  const p = setup(t);
  const original = p.local.sendRequest;
  const creator: {creatorAccountId:string; creatorUserId?:string} = {creatorAccountId:p.login.accountId};
  p.local.sendRequest = async (method,params) => {
    const result = await original(method,params);
    if (result.thread && params.threadId === 'private-a') Object.assign(result.thread,creator);
    return result;
  };
  const host = new ExtensionTasks(salt);
  const sample = async () => {
    await p.observer.read();
    await setImmediate();
    const batch = (await p.observer.read())!;
    const owner = {binding:batch.binding,member:batch.member};
    host.update('board',owner,batch,[],now);
    return host.samples(owner,now).filter(s=>s.source==='local');
  };
  assert.deepEqual(await sample(),[]);
  creator.creatorUserId = p.login.authenticatedUserId;
  now += 21_000;
  const rows = await sample();
  assert.equal(rows.length,1);
  assert.equal(rows[0]?.state,'approval');
  assert.equal(rows[0]?.canLocate,false);
  assert.equal(rows[0]?.tokens,undefined);
  assert.doesNotMatch(JSON.stringify(rows),/private-|ownerCheckedAt|[0-9a-f]{64}/);
  creator.creatorUserId = 'foreign';
  now += 21_000;
  assert.deepEqual(await sample(),[]);
});

test('a turn keeps a fresh thread check but never inherits a previous tool or a stale owner',async t=>{
  let now = 1700000000000;
  t.mock.method(Date,'now',()=>now);
  const p = setup(t);
  await p.observer.read();
  await setImmediate();
  const sample = async () => (await p.observer.read())!.rows.find(r=>r.thread===extensionTaskKey(salt,'local','private-a'))!;
  p.notify('turn/started',{turn:{id:'first'}});
  assert.equal((await sample()).completeSignals,true);
  p.notify('item/started',{turnId:'first',item:{type:'commandExecution',id:'old-tool'}});
  p.notify('turn/started',{turn:{id:'second'}});
  assert.equal((await sample()).state,'running');
  now += 21_000;
  p.notify('turn/started',{turn:{id:'third'}});
  assert.equal((await sample()).completeSignals,false);
  await setImmediate();
  assert.equal((await sample()).completeSignals,true);
  p.notify('thread/closed',{});
  p.notify('turn/started',{turn:{id:'fourth'}});
  assert.equal((await sample()).completeSignals,false);
});

test('verified turn reaches task analysis, alerts only after five minutes, and clears on resolution',async t=>{
  let time = 1700000000000;
  t.mock.method(Date,'now',()=>time);
  const p = setup(t);
  const host = new ExtensionTasks(salt);
  const scope = {version:1 as const,scope:'opaque',generation:1,now:time};
  const center = createTaskCenter(scope);
  const first = (await p.observer.read())!;
  await setImmediate();
  const owner = {binding:first.binding,member:first.member};
  const turn = {id:'private-verified-turn'};
  p.notify('turn/started',{turn});
  p.notify('thread/status/changed',{status:p.active});
  async function sample() {
    await p.observer.read();
    await setImmediate();
    const batch = await p.observer.read();
    host.update('window',owner,batch,[{state:'identified',threadId:'private-a',revision:12,paneId:3}],time);
    const {view} = center.update({...scope,now:time},host.samples(owner,time));
    assert.doesNotMatch(JSON.stringify(view),/private-|test-secret|[0-9a-f]{64}/);
    return view;
  }
  for(let i=0;i<15;i++) {
    assert.equal((await sample()).sidebarCount,0);
    time += 20_000;
  }
  const view = await sample();
  assert.equal(view.sidebarCount,1);
  const task = view.rows.find(r=>r.reason==='approval')!;
  assert.equal(task.relation,'verified');
  const target = center.resolve({...scope,now:time},task.handle)!;
  assert.equal(host.locate(owner,target.key,time)?.paneId,3);
  time++;
  p.notify('thread/status/changed',{status:{type:'active',activeFlags:[]}});
  assert.equal((await sample()).sidebarCount,0);
  center.dispose();
  host.clear();
});

test('bridge stops, reattaches and discards a late read without touching another CDP session',async()=>{
  const calls:string[]=[];
  let block:((x:object)=>void)|undefined;
  const rpc: Rpc = async <T>(method:string,params?:Record<string,unknown>,session?:string) => {
    assert.equal(session,'test-session');
    calls.push(method);
    if(method==='Runtime.evaluate') return {result:{objectId:'private-handle'}} as T;
    if(method==='Runtime.callFunctionOn' && params?.awaitPromise===true)
      return new Promise<T>(resolve=>{block=x=>resolve(x as T);});
    return {} as T;
  };
  const observer = extensionTasksBridge(rpc,'test-session',salt,5000);
  assert.equal(await observer.read(false),null);
  assert.equal(calls.length,0);
  const old = observer.read(true);
  await setImmediate();
  await observer.stop();
  block!({result:{value:{rows:[]}}});
  assert.equal(await old,null);
  const next = observer.read(true);
  await setImmediate();
  block!({result:{value:{rows:[]}}});
  assert.deepEqual(await next,{rows:[]});
  await observer.dispose();
  assert.equal(await observer.read(true),null);
  assert.equal(calls.filter(x=>x==='Runtime.releaseObject').length,2);
});
