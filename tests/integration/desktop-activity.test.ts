import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { runInThisContext } from 'node:vm';
import test, { type TestContext } from 'node:test';
import { observeDesktopActivity } from '../../scripts/desktop-activity-page.ts';
import { activityExpression } from '../../src/adapters/desktop/desktop-activity.ts';
import { DesktopQuietPeriod } from '../../src/backend/maintenance/idle-update.ts';
import { threadA, threadB } from '../fixtures/metrics-fixtures.ts';

type Request = { cursor?: string | null; threadId?: string; includeTurns?: boolean };
type Subscription = {
  key: { hostId: string };
  field?:string;
  methods?: string[];
  event?: string;
  listener: (message: { method: string; params: object }) => void;
};
type Signal<T = unknown> = { last: T; revision: number; subs?: Edge; deps?: Edge };
type Edge = { dep: Signal; sub: Signal; nextDep?: Edge; nextSub?: Edge };

function host(hostId: string) {
  const state$: Signal<string> = { last: 'connected', revision: 1 };
  const connection = { state$, revision$: { last: 1 }, disconnectCount$: { last: 0 } };
  const pending = { work: [] as unknown, host: hostId };
  const subscriptions = new Set<Subscription>();
  const broken = new Set<() => void>();
  const calls: { method: string; params: Request }[] = [];
  const cache={ids:[threadA],status:[{conversationId:threadA,threadRuntimeStatus:{type:'idle'},lastTurnStatus:'completed'}]};
  const responses = {
    list: (_params: Request): unknown => ({ data: [threadA], nextCursor: null }),
    read: ({ threadId }: Request): unknown => ({ thread: { id: threadId, status: { type: 'idle' } } }),
  };
  const rpc = {
    async getHostId() { return pending.host; },
    async getWorkInProgress() { return pending.work; },
    async sendRequest(method: string, params: Request) {
      calls.push({ method, params });
      if (method === 'thread/loaded/list') return responses.list(params);
      if (method === 'thread/read') return responses.read(params);
      throw new Error('Unexpected method: ' + method);
    },
    subscribe(subscription: Subscription) {
      subscriptions.add(subscription);
      if(subscription.field){
        const data:Record<string,unknown>={cachedThreadIds:cache.ids,threadStatuses:cache.status,
          threadSummaryIds:{all:cache.ids,topLevel:cache.ids},hasFetchedRecentConversations:true};
        (subscription.listener as (v:unknown)=>void)(data[subscription.field]);
      }
      const lease = {
        onRpcBroken(callback: () => void) { broken.add(callback); },
        [Symbol.dispose]() { subscriptions.delete(subscription); },
      };
      return Object.assign(Promise.resolve(lease), lease);
    },
  };
  const client = { hostId, rpc, asyncSnapshots: true, directPortGeneration: 'mock-connection' };
  const signal = { revision: 1, last: { status: 'ready', client: client as typeof client | null } };
  function notify(method: string, params: object) {
    for (const sub of subscriptions) {
      if (sub.key.hostId === hostId && (sub.methods?.includes(method) || sub.event === method))
        sub.listener({ method, params });
    }
  }
  return { notify, calls, pending, signal, connection, responses, subscriptions, broken, client,cache };
}

// A renderer with its existing AppScope and connected-hosts selector. No
// desktop, browser, second server, session files or network access are involved.
function page(t: TestContext) {
  const local = host('local');
  const managers = new Map([['local', { value: local.signal }]]);
  const connections = new Map([['local', { value: local.connection }]]);
  const registered: Signal<string[]> = { last: ['local'], revision: 1 };
  const connected: Signal<string[]> = { last: [], revision: 1 };
  // Link raw state -> derived state -> connected hosts. The registered list
  // precedes all per-host states in the selector's ordered dependencies.
  function refreshSelector() {
    const source: Edge = { dep: registered, sub: connected };
    registered.subs = connected.deps = source;
    connected.last = [];
    let previous = source;
    for (const id of registered.last) {
      const state = connections.get(id)!.value.state$;
      if (state.last === 'connected') connected.last.push(id);
      const derived: Signal<string> = { last: state.last, revision: state.revision };
      state.subs = derived.deps = { dep: state, sub: derived };
      previous = previous.nextDep = derived.subs = { dep: derived, sub: connected };
    }
  }
  function addHost(id: string) {
    const remote = host(id);
    managers.set(id, { value: remote.signal });
    connections.set(id, { value: remote.connection });
    registered.last = [...registered.last, id];
    registered.revision++;
    refreshSelector();
    return remote;
  }
  refreshSelector();
  const token = { __scopeBrand: 'AppScope' };
  const familyBindings = new Map<object, Map<string, unknown>>([
    [{ scope: token, kind: 'signal-family' }, managers],
    [{ scope: token }, connections],
  ]);
  const scopes = new Map([[Symbol(), { token, familyBindings }]]);
  const window = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    __codexRoot: { _internalRoot: { current: { memoizedProps: { value: scopes } } } },
  });
  const document = Object.assign(new EventTarget(), { readyState: 'complete', hidden:false,
    querySelector: (_:string):object|null=>null, querySelectorAll: (_:string):object[]=>[] });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window, document })) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  // Evaluate exactly the observer supplied to a renderer without module imports.
  const observer:ReturnType<typeof observeDesktopActivity> = runInThisContext(activityExpression());
  t.after(() => {
    observer.close();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  async function sample() {
    const snapshot = await observer.sample();
    assert.deepEqual(Object.keys(snapshot).sort(), [
      ...snapshot.dot?['dot']:[],...snapshot.dotIssue?['dotIssue']:[],'generation','state']);
    if(snapshot.dotIssue)assert.equal(snapshot.dot,'unknown');
    assert.ok(Number.isSafeInteger(snapshot.generation));
    assert.ok(['idle', 'busy', 'unknown'].includes(snapshot.state));
    assert.doesNotMatch(JSON.stringify(snapshot), /019cf000|private-draft|mock-connection/);
    return snapshot;
  }
  return { ...local, sample, observer, window, document, scopes, managers, connections, familyBindings, token,
    registered, connected, addHost, refreshSelector };
}

test('activity follows every loaded page and reads status without requesting turns', async t => {
  const p = page(t);
  p.responses.list = ({ cursor }) => cursor == null
    ? { data: [threadA], nextCursor: 'cursor-2' } : { data: [threadB], nextCursor: null };
  let contentReads = 0;
  p.responses.read = ({ threadId }) => ({ thread: {
    id: threadId, status: { type: 'idle' },
    get preview() { contentReads++; return 'private-draft'; },
    get turns() { contentReads++; return [{ text: 'private-draft' }]; },
  } });
  const first = await p.sample();
  assert.equal(first.state, 'idle');
  assert.deepEqual(await p.sample(), first, 'steady idle must not reset the quiet period');
  assert.equal(contentReads, 0);
  assert.ok(p.calls.some(c => c.method === 'thread/loaded/list' && c.params.cursor === 'cursor-2'));
  assert.deepEqual(new Set(p.calls.map(c => c.method)), new Set(['thread/loaded/list', 'thread/read']));
  const reads = p.calls.filter(c => c.method === 'thread/read');
  assert.deepEqual(new Set(reads.map(c => c.params.threadId)), new Set([threadA, threadB]));
  assert.ok(reads.every(c => c.params.includeTurns === false));
});

for (const [name, flags] of [
  ['hidden turn', []], ['approval', ['waitingOnApproval']], ['user input', ['waitingOnUserInput']],
  ['child agent', []],
] as const) {
  test('activity blocks an active ' + name + ' on the second page', async t => {
    const p = page(t);
    p.responses.list = ({ cursor }) => cursor == null
      ? { data: [threadA], nextCursor: 'next' } : { data: [threadB], nextCursor: null };
    p.responses.read = ({ threadId }) => ({ thread: {
      id: threadId, status: threadId === threadB ? { type: 'active', activeFlags: flags } : { type: 'idle' },
      ...(name === 'child agent' && threadId === threadB ? { source: { subAgent: { thread_spawn: { parent_thread_id: threadA } } } } : {}),
    } });
    assert.equal((await p.sample()).state, 'busy');
  });
}

test('silent changes to loaded membership restart idle, ordering alone does not', async t => {
  const p = page(t);
  const first = await p.sample();
  p.responses.list = () => ({ data: [threadB], nextCursor: null });
  assert.notEqual((await p.sample()).generation, first.generation);
  p.responses.list = () => ({ data: [threadA,threadB], nextCursor: null });
  await p.sample();
  const both = await p.sample();
  p.responses.list = () => ({ data: [threadB,threadA], nextCursor: null });
  assert.deepEqual(await p.sample(), both);
});

test('the connected durable host uses native loaded-thread status subscriptions and checks changes',async t=>{
  const p=page(t);
  const remote=p.addHost('durable');
  remote.responses.list=()=>{throw new Error('unsupported method thread/loaded/list');};
  const a=await p.sample();
  assert.equal(a.state,'idle');
  assert.equal(remote.calls.length,0);
  const send=(field:string,data:unknown)=>{
    const sub=[...remote.subscriptions].find(s=>s.field===field);
    assert.ok(sub);
    (sub.listener as (v:unknown)=>void)(data);
  };
  send('threadStatuses',[{conversationId:threadA,threadRuntimeStatus:{type:'active'},lastTurnStatus:'inProgress'}]);
  assert.equal(p.observer.stable(a.generation),false);
  assert.equal((await p.sample()).state,'busy');
  send('threadStatuses',remote.cache.status);
  const b=await p.sample();
  assert.equal(b.state,'idle');
  assert.notEqual(b.generation,a.generation);
  send('cachedThreadIds',[threadA,threadB]);
  assert.equal((await p.sample()).state,'unknown');
});

test('durable missing, duplicate or contradictory snapshots never prove idle',async t=>{
  const p=page(t);
  const remote=p.addHost('durable');
  remote.cache.status[0]!.threadRuntimeStatus.type='unrecognized';
  assert.equal((await p.sample()).state,'unknown');
});
test('duplicate durable status rows block idle',async t=>{
  const other=page(t);
  const second=other.addHost('durable');
  second.cache.status.push(second.cache.status[0]!);
  assert.equal((await other.sample()).state,'unknown');
});

test('a cloud connection without the initial cached id receipt cannot prove idle',async t=>{
  const p=page(t);
  const remote=p.addHost('durable');
  const subscribe=remote.client.rpc.subscribe;
  remote.client.rpc.subscribe=s=>subscribe(s.field==='cachedThreadIds'?{...s, listener:()=>{}}:s);
  assert.equal((await p.sample()).state,'unknown');
  assert.equal(remote.subscriptions.size+p.subscriptions.size,0);
});

// The transport can acknowledge a subscription before delivering its initial
// host fields. Linux creates a fresh observer on every handover attempt.
function delayedCloud(t: TestContext) {
  const p=page(t), remote=p.addHost('durable');
  const subscribe=remote.client.rpc.subscribe;
  const receipts:(()=>void)[]=[];
  remote.client.rpc.subscribe=s=>subscribe(!s.field?s:{...s,listener:value=>{
    receipts.push(()=>s.listener(value));
  }});
  async function start() {
    const sample=p.observer.sample(true);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(receipts.length,3);
    return {sample};
  }
  return { p, remote, start, deliver(){ for(const send of receipts)send(); } };
}

test('a fresh observer can verify the first asynchronous cloud snapshot in one sample',async t=>{
  const {p,remote,start,deliver}=delayedCloud(t);
  const {sample}=await start();
  deliver();
  const first=await sample;
  assert.equal(first.state,'idle');
  assert.ok(p.observer.stable(first.generation));
  assert.deepEqual(await p.sample(),first);
  p.observer.close();
  assert.equal(remote.subscriptions.size+p.subscriptions.size,0);
});

for(const cause of ['input','disconnect','close','work','active','incomplete','registry'] as const){
  test('a delayed initial cloud snapshot cannot override '+cause,async t=>{
    const {p,remote,start,deliver}=delayedCloud(t);
    const {sample}=await start();
    if(cause==='input')p.window.dispatchEvent(new Event('keydown'));
    if(cause==='disconnect')for(const broken of remote.broken)broken();
    if(cause==='close')p.observer.close();
    if(cause==='work')remote.pending.work=[{}];
    if(cause==='active')remote.cache.status[0]!.threadRuntimeStatus.type='active';
    if(cause==='incomplete')remote.cache.status.length=0;
    if(cause==='registry')p.registered.revision++;
    deliver();
    const result=await sample;
    assert.notEqual(result.state,'idle');
    if(cause==='work'||cause==='active')assert.equal(result.state,'busy');
    if(cause==='disconnect'||cause==='close')assert.equal(remote.subscriptions.size+p.subscriptions.size,0);
  });
}

test('a Dot composer cannot be covered by an idle Codex AppScope', async t => {
  const p = page(t);
  const first = await p.sample();
  p.document.querySelector = selector => selector.includes('data-dot-composer') ? {} : null;
  assert.equal(p.observer.stable(first.generation), false);
  assert.equal((await p.sample()).state, 'unknown');
});

test('a native detached tool window still tracks input without a second AppScope',async t=>{
  const p=page(t);
  Object.assign(p.window,{__codexRoot:undefined,location:new URL('app://-/detached-window.html?initialRoute=%2Fdetached-window')});
  Object.assign(p.document,{documentElement:{dataset:{codexWindowType:'electron'}}});
  const snap=await p.observer.sample();
  assert.equal(snap.state,'idle');
  assert.equal((snap as {auxiliary?:boolean}).auxiliary,true);
  assert.equal(p.observer.stable(snap.generation),true);
  p.window.dispatchEvent(new Event('input'));
  assert.equal(p.observer.stable(snap.generation),false);
  const second=await p.observer.sample();
  assert.notEqual(second.generation,snap.generation);
  p.document.querySelector=()=>({});
  assert.equal(p.observer.stable(second.generation),false);
  assert.equal((await p.observer.sample()).state,'unknown');
  p.document.querySelector=()=>null;
  Object.assign(p.window,{location:new URL('app://-/detached-window.html?initialRoute=%2Fthread')});
  assert.equal((await p.observer.sample()).state,'unknown');
});

// Shape of the current renderer's existing AppScope, without a login or API.
function dotPage(t:TestContext) {
  const p=page(t);
  const durable=p.addHost('durable');
  const id='private-dot', user='private-user', account='private-account', room='private-room';
  const node={getAttribute:(s:string)=>s==='data-dot-composer'?id:null,matches:()=>false};
  p.document.querySelector=()=>node;
  p.document.querySelectorAll=()=>[node];
  const qs:{queryKey:unknown[];state:object}[]=[];
  const query=<T>(queryKey:unknown[],data:T)=>{
    const q={queryKey,getObserversCount:()=>1,isActive:()=>true,
      state:{data,status:'success',isInvalidated:false,fetchStatus:'idle',dataUpdatedAt:Date.now(),dataUpdateCount:1}};
    qs.push(q);
    return q;
  };
  const cache={findAll:({queryKey:key}:{queryKey:unknown[]})=>qs.filter(q=>key.every((k,i)=>q.queryKey[i]===k))};
  Object.assign([...p.scopes.values()][0]!,{queryClient:{getQueryCache:()=>cache}});
  const login=query(['vscode','account-info'],{accountId:account,userId:user,authenticatedUserId:user,hasChatGptToken:true});
  const profile={id,status:'active',messaging_room_id:room,active_root_thread_id:threadA,scope:'personal'};
  const profiles=query(['cloud-aeon-profiles',account,user],[profile]);
  const topic={id:'private-topic',status:'complete',is_shimmering:false,
    get title():string{throw new Error('do not inspect titles');}};
  const topics=query(['dot-activity',account,user,id,'topics','status'],{pageParams:[null] as (null|string)[],
    pages:[{data:[topic],next_cursor:null as string|null}]});
  const family=(kind='readable-family')=>{
    const members=new Map<string,unknown>();
    const key={scope:p.token,kind};
    p.familyBindings.set(key,members);
    return {key,members};
  };
  const bind=<T>(key:string,last:T,kind?:string)=>{
    const group=family(kind);
    const signal={last,revision:1,subs:{},owner:{retired:false}};
    const disposal={retainCount:1,signal:{last:false}};
    group.members.set(key,{value:signal,cacheKey:key,disposal});
    return {signal,group,disposal};
  };
  const thread={thread_id:threadA,stream_state:'attached',is_active:false,turn_status:'completed',
    activity_status:{status_type:'Ready'},get summary(){throw new Error('private summary');}};
  const live={version:1,type:'calpico-room-live-state',room_id:room,revision:5,subscription_id:'private-lease',
    is_throttled:false,inline_activity:null as unknown,threads:[thread]};
  const roomLive=bind(room,live);
  const deliveries=new Map<string,object>();
  const roomData=bind(room,{deliveries,get entities(){throw new Error('private messages');}},'signal-family');
  const state={signal:{aborted:false},data:{room$:roomData.group.key},
    elicitations:new Map<string,object>(),calls:new Map<string,object>(),threadAttachments:new Map()};
  family('family').members.set(JSON.stringify([account,user]),{value:state});
  const activity=bind(id,{refresh:()=>assert.fail('passive only'),cancel:()=>assert.fail('passive only')});
  const overlay=bind(JSON.stringify({accountId:account,tboId:id,userId:user}),new Map<string,object>(),'signal-family');
  const creating=bind(JSON.stringify({dotId:id,projectId:null,roomId:room}),[] as object[]);
  return {...p,login,profiles,profile,query,account,user,id,room,roomLive,live,thread,topic,topics,overlay,
    activity,creating,deliveries,state,durable};
}

test('Dot authorizes only a complete, connected and unchanged idle sample',async t=>{
  const p=dotPage(t);
  const first=await p.sample();
  assert.equal(first.state,'idle');
  assert.equal(first.dot,'idle');
  assert.deepEqual(await p.sample(),first);
  assert.ok(p.observer.stable(first.generation));
  p.roomLive.signal.revision+=2;
  assert.ok(!p.observer.stable(first.generation));
  const next=await p.sample();
  assert.notEqual(next.generation,first.generation);
  assert.doesNotMatch(JSON.stringify(next),/private-|019cf000/);
  p.live.subscription_id='replacement';
  assert.notEqual((await p.sample()).generation,next.generation);
  p.durable.pending.work=[{}];
  assert.equal((await p.sample()).state,'busy');
});

test('signed-in Dot uses the native query owner and invalidates prior identity',async t=>{
  const p=dotPage(t);
  const first=await p.sample();
  p.login.state.data.authenticatedUserId='distinct-authentication-identity';
  assert.equal(p.observer.stable(first.generation),false);
  const next=await p.sample();
  assert.equal(next.state,'idle');
  assert.notEqual(next.generation,first.generation);
  p.login.state.data.userId='other';
  assert.equal((await p.sample()).state,'unknown');
});

test('Dot home without a push subscription can prove current work but cannot authorize idle from a preview',async t=>{
  const p=dotPage(t);
  p.activity.group.members.clear();
  p.topic.status='in_progress';
  p.topics.queryKey.splice(5,1,['in_progress','needs_attention'],'status');
  assert.equal((await p.sample()).dot,'busy');
  p.topics.state.dataUpdatedAt-=120000;
  assert.equal((await p.sample()).state,'unknown');
  p.topics.state.dataUpdatedAt=Date.now();
  p.topics.state.data.pages[0]!.data=[];
  const empty=await p.sample();
  assert.equal(empty.state,'unknown');
  assert.equal(empty.dotIssue,'subscription');
});

test('an open Dot activity panel still covers the room after the composer leaves the DOM',async t=>{
  const p=dotPage(t);
  p.document.querySelector=()=>null;
  p.document.querySelectorAll=()=>[];
  p.topic.status='blocked';
  assert.equal((await p.sample()).state,'busy');
  p.topic.status='complete';
  assert.equal((await p.sample()).dot,'idle');
});

// Codex keeps the old Dot composer inside an inactive page after navigating
// to a regular thread. Its room and activity subscriptions have gone away.
function ordinaryThread(t:TestContext){
  const p=dotPage(t);
  const view={inactive:true,hidden:true,portal:true,visible:true,placement:'thread'};
  const inactive='[data-app-shell-active-page="false"]';
  const dot={
    getAttribute:(name:string)=>name==='data-dot-composer'?p.id:null,
    matches:(s:string)=>s==='[data-codex-composer-root]',
    closest:(s:string)=>s===inactive&&view.inactive?dot:null,
    getClientRects:()=>view.hidden?[]:[{}],
  };
  const normal={
    getAttribute:(s:string)=>s==='data-composer-placement'?view.placement:null,
    closest:(s:string):object|null=>s==='[data-app-shell-focus-area="main"]'?normal:null,
    querySelector:(s:string)=>s.includes('data-above-composer-conversation-id')&&view.portal?{}:null,
    checkVisibility:()=>view.visible,
    getClientRects:()=>view.visible?[{}]:[],
  };
  p.document.querySelector=s=>s==='[data-dot-composer]'?dot:null;
  p.document.querySelectorAll=s=>s==='[data-dot-composer]'?[dot]:s.includes('data-composer-placement')?[normal]:[];
  p.roomLive.group.members.clear();
  p.activity.group.members.clear();
  p.topics.isActive=()=>false;
  p.durable.cache.ids=[];
  p.durable.cache.status=[];
  const attached=p.query(['cloud-aeon-attached-threads',p.account,p.user,p.id],[{thread_id:threadA}]);
  return {...p,view,attached};
}

function collapsedDot(t:TestContext){
  const p=dotPage(t);
  p.topics.isActive=()=>false;
  p.activity.group.members.clear();
  const attached=p.query(['cloud-aeon-attached-threads',p.account,p.user,p.id],[{thread_id:threadA}]);
  return {...p,attached};
}

test('collapsed Dot checks the live room and linked threads even when no task list is mounted',async t=>{
  const p=collapsedDot(t);
  const quiet=await p.sample();
  assert.equal(quiet.state,'idle');
  assert.ok(p.observer.stable(quiet.generation));
  p.thread.is_active=true;
  assert.equal(p.observer.stable(quiet.generation),false);
  assert.equal((await p.sample()).state,'busy');
  p.thread.is_active=false;
  p.attached.state.data.push({thread_id:threadB});
  let child='active';
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:threadId===threadB?child:'idle'}}});
  assert.equal((await p.sample()).state,'busy');
  child='notLoaded';
  assert.equal((await p.sample()).state,'unknown');
  child='idle';
  assert.equal((await p.sample()).state,'idle');
  assert.ok(p.durable.calls.every(c=>c.method==='thread/read'&&c.params.includeTurns===false));
});

test('ordinary thread retaining a live Dot room checks it without requiring the activity panel',async t=>{
  const p=ordinaryThread(t);
  p.roomLive.group.members.set(p.room,{value:p.roomLive.signal,disposal:p.roomLive.disposal,cacheKey:p.room});
  assert.equal((await p.sample()).state,'idle');
  p.thread.activity_status.status_type='Needs Input';
  assert.equal((await p.sample()).state,'busy');
  p.thread.activity_status.status_type='Ready';
  p.roomLive.disposal.retainCount=0;
  assert.equal((await p.sample()).state,'unknown');
});

test('an empty home composer has no conversation portal but still checks the retained Dot',async t=>{
  const p=ordinaryThread(t);
  p.view.placement='home';
  p.view.portal=false;
  assert.equal((await p.sample()).state,'idle');
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:'active'}}});
  assert.equal((await p.sample()).state,'busy');
  p.view.visible=false;
  assert.equal((await p.sample()).state,'unknown');
});

test('a retained task still vetoes idle after its list stops observing',async t=>{
  const p=ordinaryThread(t);
  for(const status of ['in_progress','needs_attention','blocked','failed']){
    p.topic.status=status;
    const result=await p.sample();
    assert.equal(result.state,'busy',status);
    assert.equal(result.dot,'busy','the host must remember unfinished topics after cache eviction');
  }
  p.topic.status='complete';
  assert.equal((await p.sample()).state,'idle');
});

test('a collapsed preview cannot replace a thread check or hide a working task',async t=>{
  const p=collapsedDot(t);
  p.topics.isActive=()=>true;
  p.topics.queryKey.splice(5,1,'latest');
  p.topics.state.data.pages[0]!.next_cursor='more';
  Object.assign(p.topics,{async fetch(){assert.fail('never refresh previews');}});
  assert.equal((await p.sample()).state,'idle');
  assert.ok(p.durable.calls.some(c=>c.method==='thread/read'));
  p.topic.status='in_progress';
  assert.equal((await p.sample()).state,'busy');
  p.topic.status='complete';
  p.attached.state.data=[];
  assert.equal((await p.sample()).state,'unknown');
});

function backgroundDot(t:TestContext){
  const p=collapsedDot(t);
  p.document.querySelector=()=>null;
  p.document.querySelectorAll=()=>[];
  p.roomLive.group.members.clear();
  p.document.hidden=true;
  const network={onLine:true};
  Object.assign(p.window,{navigator:network});
  let reads=0;
  const commit=()=>{
    reads++;
    p.attached.state.dataUpdatedAt=Date.now();
    p.attached.state.dataUpdateCount++;
  };
  Object.assign(p.attached,{async fetch(){commit();}});
  return {...p,network,commit,reads:()=>reads};
}

test('hidden ordinary window verifies unmounted Dot work, then accumulates a fresh quiet interval',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const p=backgroundDot(t);
  const quiet=new DesktopQuietPeriod();
  let active=true;
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:active?'active':'idle'}}});
  const busy=await p.sample();
  assert.equal(busy.state,'busy',JSON.stringify(busy));
  quiet.observe(busy,0);
  active=false;
  for(let at=1500;at<=31500;at+=1500){
    t.mock.timers.setTime(1000000+at);
    const s=await p.observer.sample(at>=27000);
    assert.equal(s.state,'idle',JSON.stringify(s));
    assert.ok(p.observer.stable(s.generation));
    quiet.observe(s,at);
    assert.equal(quiet.ready(at),at===31500);
  }
  assert.ok(p.durable.calls.length>=22);
  assert.ok(p.durable.calls.every(c=>c.method==='thread/read'&&c.params.includeTurns===false));
  assert.ok(p.reads()>2 && p.reads()<12);
  p.pending.work=[{}];
  quiet.observe(await p.sample(),33000);
  assert.equal(quiet.elapsed,0);
});

test('a hidden background check requires online evidence and a fresh active attachment index',async t=>{
  const p=backgroundDot(t);
  p.network.onLine=false;
  for(const hidden of [true,false]){
    p.document.hidden=hidden;
    const absent=await p.sample();
    assert.equal(absent.state,'unknown');
    assert.equal(absent.dotIssue,'offline');
  }
  p.network.onLine=true;
  p.document.hidden=true;
  p.attached.isActive=()=>false;
  assert.equal((await p.sample()).state,'unknown');
  assert.equal(p.reads(),0);
  p.attached.isActive=()=>true;
  Object.assign(p.attached,{async fetch(){}});
  assert.equal((await p.sample()).state,'unknown','stale data cannot certify idle');
  Object.assign(p.attached,{async fetch(){p.commit();}});
  p.attached.state.data=[];
  assert.equal((await p.sample()).state,'unknown','must cover the root');
  p.attached.state.data=[{thread_id:threadA}];
  p.topic.status='in_progress';
  assert.equal((await p.sample()).state,'busy');
  p.topic.status='complete';
  p.state.elicitations.set('approval',{status:'pending'});
  assert.equal((await p.sample()).state,'busy');
  p.state.elicitations.clear();
  const idle=await p.sample();
  assert.equal(idle.state,'idle');
  p.network.onLine=false;
  assert.equal(p.observer.stable(idle.generation),false);
});

test('final hidden check refreshes the index and vetoes a new child even when the cache was fresh',async t=>{
  const p=backgroundDot(t);
  const first=await p.sample();
  assert.equal(first.state,'idle');
  Object.assign(p.attached,{async fetch(){
    p.attached.state.data.push({thread_id:threadB});
    p.commit();
  }});
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:threadId===threadB?'active':'idle'}}});
  assert.equal((await p.observer.sample(true)).state,'busy');
  assert.equal(p.observer.stable(first.generation),false);
});

test('an expired profile blocks background checks until the active query actually refreshes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const p=backgroundDot(t);
  assert.equal((await p.sample()).state,'idle');
  t.mock.timers.setTime(1300001);
  let reads=0;
  Object.assign(p.profiles,{async fetch(){
    reads++;
    p.profiles.state.dataUpdatedAt=Date.now();
    p.profiles.state.dataUpdateCount++;
  }});
  p.profiles.isActive=()=>false;
  const stale=await p.sample();
  assert.equal(stale.state,'unknown');
  assert.equal(stale.dotIssue,'profiles');
  assert.equal(reads,0);
  p.profiles.isActive=()=>true;
  assert.equal((await p.sample()).state,'idle');
  assert.equal(reads,1);
});

test('a hidden background read cannot survive an owner change, freeze, or a failed refresh',async t=>{
  const p=backgroundDot(t);
  Object.assign(p.attached,{async fetch(){p.login.state.data.userId='other';p.commit();}});
  assert.equal((await p.sample()).state,'unknown');
  assert.equal(p.durable.calls.length,0);
  p.login.state.data.userId=p.user;
  Object.assign(p.attached,{async fetch(){throw new Error('offline');}});
  assert.equal((await p.observer.sample(true)).state,'unknown');
  p.document.dispatchEvent(new Event('freeze'));
  assert.equal((await p.sample()).state,'unknown');
});

test('network changes and focus transitions invalidate a background proof even between two checks',async t=>{
  const p=backgroundDot(t);
  for(const event of ['offline','online','visibilitychange']){
    const idle=await p.sample();
    const n=p.reads();
    assert.equal(idle.state,'idle');
    p.window.dispatchEvent(new Event(event));
    assert.equal(p.observer.stable(idle.generation),false);
    const next=await p.sample();
    assert.equal(next.state,'idle');
    assert.notEqual(next.generation,idle.generation);
    assert.equal(p.reads(),n+1);
  }
});

test('a hidden Dot editor, active panel, or wrong owner must not trigger a background read',async t=>{
  const p=backgroundDot(t);
  p.document.querySelector=()=>({});
  p.document.querySelectorAll=()=>[{}];
  assert.equal((await p.sample()).dotIssue,'page');
  p.document.querySelector=()=>null;
  p.document.querySelectorAll=()=>[];
  p.topics.isActive=()=>true;
  assert.equal((await p.sample()).dotIssue,'page');
  p.topics.isActive=()=>false;
  p.attached.queryKey[2]='other';
  assert.equal((await p.sample()).dotIssue,'account');
  assert.equal(p.reads(),0);
});

test('unmounting both Dot surfaces cannot hide known work or an attached child',async t=>{
  const p=collapsedDot(t);
  p.document.querySelector=()=>null;
  p.document.querySelectorAll=()=>[];
  p.topic.status='needs_attention';
  assert.equal((await p.sample()).state,'busy');
  p.topic.status='complete';
  p.attached.state.data.push({thread_id:threadB});
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:threadId===threadB?'active':'idle'}}});
  assert.equal((await p.sample()).state,'busy');
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:'idle'}}});
  assert.equal((await p.sample()).state,'idle');
});

test('a child starting during the final read invalidates a collapsed Dot sample',async t=>{
  const p=collapsedDot(t);
  p.durable.responses.read=({threadId})=>{
    p.thread.is_active=true;
    return {thread:{id:threadId,status:{type:'idle'}}};
  };
  assert.notEqual((await p.sample()).state,'idle');
});

test('a durable cache entry alone cannot prove a linked background thread is idle',async t=>{
  const p=ordinaryThread(t);
  p.durable.cache.ids.push(threadA);
  p.durable.cache.status.push({conversationId:threadA,threadRuntimeStatus:{type:'idle'},lastTurnStatus:'completed'});
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:'active'}}});
  assert.equal((await p.sample()).state,'busy');
});

function dotHome(t:TestContext){
  const p=collapsedDot(t);
  p.topics.isActive=()=>true;
  p.topics.queryKey.splice(5,1,['in_progress','needs_attention'],'status');
  p.topics.state.data.pages[0]!.data=[];
  let reads=0;
  const commit=()=>{
    reads++;
    p.topics.state.dataUpdatedAt=Date.now();
    p.topics.state.dataUpdateCount++;
  };
  Object.assign(p.topics,{async fetch(){commit();}});
  return {...p,reads:()=>reads,commit};
}

test('Dot home rechecks the preload through 30 seconds of quiet without opening a panel',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const p=dotHome(t);
  p.overlay.group.members.clear();
  const quiet=new DesktopQuietPeriod();
  for(let at=0;at<=30000;at+=1500){
    t.mock.timers.setTime(100000+at);
    const sample=await p.sample();
    assert.equal(sample.state,'idle');
    assert.equal(sample.dot,'idle');
    assert.ok(p.observer.stable(sample.generation));
    quiet.observe(sample,at);
    assert.equal(quiet.ready(at),at===30000);
  }
  assert.ok(p.reads()>1 && p.reads()<10);
  p.state.elicitations.set('approval',{status:'pending'});
  const busy=await p.sample();
  assert.equal(busy.state,'busy');
  quiet.observe(busy,31500);
  assert.equal(quiet.elapsed,0);
});

test('handover forces a new Dot read even immediately after a successful sample',async t=>{
  const p=dotHome(t);
  const before=await p.sample();
  const unchanged=await p.observer.sample(true);
  assert.equal(p.reads(),2);
  assert.deepEqual(unchanged,before);
  Object.assign(p.topics,{async fetch(){
    p.topic.status='blocked';
    p.topics.state.data.pages[0]!.data=[p.topic];
    p.commit();
  }});
  assert.equal((await p.observer.sample(true)).state,'busy');
  assert.equal(p.observer.stable(before.generation),false);
});

test('an in-flight Dot preload cannot certify a switched account',async t=>{
  const p=dotHome(t);
  Object.assign(p.topics,{async fetch(){
    p.login.state.data.userId='switched';
    p.commit();
  }});
  const sample=await p.sample();
  assert.equal(p.reads(),1);
  assert.equal(sample.state,'unknown');
  assert.equal(sample.dotIssue,'account');
  assert.equal(p.durable.calls.length,0);
});

test('a newly started task without a push interrupts the quiet period before 30 seconds',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const p=dotHome(t);
  const quiet=new DesktopQuietPeriod();
  quiet.observe(await p.sample(),0);
  assert.equal(quiet.observing,true);
  Object.assign(p.topics,{async fetch(){
    p.topic.status='in_progress';
    p.topics.state.data.pages[0]!.data=[p.topic];
    p.commit();
  }});
  for(let at=1500;at<=30000;at+=1500){
    t.mock.timers.setTime(100000+at);
    quiet.observe(await p.sample(),at);
    assert.equal(quiet.ready(at),false);
  }
  assert.equal(quiet.observing,false);
});

test('a native read can reveal a background topic while the room and every host are idle',async t=>{
  const p=dotHome(t);
  Object.assign(p.topics,{async fetch(){
    p.topic.status='in_progress';
    p.topics.state.data.pages[0]!.data.push(p.topic);
    p.commit();
  }});
  assert.equal((await p.sample()).state,'busy');
  p.topics.isActive=()=>false;
  assert.notEqual((await p.sample()).state,'idle');
});

for(const [name,change] of Object.entries({
  'a failed read':(p:ReturnType<typeof dotHome>)=>Object.assign(p.topics,{async fetch(){throw new Error('failed');}}),
  'a read without an updated result':p=>Object.assign(p.topics,{async fetch(){}}),
  'incomplete pagination':p=>{p.topics.state.data.pages[0]!.next_cursor='more';},
  'a viewer-only list':p=>{p.topics.queryKey.splice(5,0,'viewer');},
  'a missing attachment index':p=>{p.attached.isActive=()=>false;},
  'a pending overlay':p=>{p.overlay.signal.last.set('pending',{});},
  'a detached room':p=>{p.roomLive.group.members.clear();},
  'a changed owner':p=>{p.topics.queryKey[1]='other';},
  'an unknown child':p=>{p.durable.responses.read=()=>({});},
} satisfies Record<string,(p:ReturnType<typeof dotHome>)=>unknown>)){
  test('unexpanded Dot cannot authorize idle with '+name,async t=>{
    const p=dotHome(t);
    change(p);
    assert.notEqual((await p.sample()).state,'idle');
  });
}

test('a retained inactive Dot does not require its panel in an ordinary thread',async t=>{
  const p=ordinaryThread(t);
  p.pending.work=[{}];
  const working=await p.sample();
  assert.equal(working.state,'busy');
  assert.equal(working.dot,undefined);
  assert.equal(p.durable.calls.length,0);
  p.pending.work=[];
  const quiet=await p.sample();
  assert.equal(quiet.state,'idle');
  assert.equal(quiet.dot,undefined,'no active Dot panel to report');
  assert.deepEqual(await p.sample(),quiet);
  assert.ok(p.observer.stable(quiet.generation));
  assert.ok(p.durable.calls.some(c=>c.method==='thread/read'&&c.params.threadId===threadA));
  assert.ok(p.durable.calls.every(c=>c.method==='thread/read'&&c.params.includeTurns===false));
  p.view.inactive=false;
  assert.equal(p.observer.stable(quiet.generation),false);
  assert.equal((await p.sample()).state,'unknown');
});

test('a retained Dot lets the ordinary thread clock reach 30 seconds only after uninterrupted idle',async t=>{
  const p=ordinaryThread(t);
  const quiet=new DesktopQuietPeriod();
  const observe=async (at:number)=>{
    const sample=await p.sample();
    quiet.observe(sample,at);
    if(sample.state==='idle')assert.ok(p.observer.stable(sample.generation));
    return quiet.ready(at);
  };
  for(let ms=0;ms<=27000;ms+=1500)assert.equal(await observe(ms),false);
  assert.equal(quiet.elapsed,27000);
  p.pending.work=[{}];
  assert.equal(await observe(28500),false);
  assert.equal(quiet.elapsed,0);
  p.pending.work=[];
  for(let ms=30000;ms<60000;ms+=1500)assert.equal(await observe(ms),false);
  assert.equal(quiet.elapsed,28500);
  assert.equal(await observe(60000),true);
  assert.equal(quiet.elapsed,30000);
  assert.equal(p.view.inactive,true);
  assert.equal(p.topics.isActive(),false);
});

test('ordinary thread checks recover after retained Dot background work ends',async t=>{
  const p=ordinaryThread(t);
  p.attached.state.data.push({thread_id:threadB});
  let child='active';
  p.durable.responses.read=({threadId})=>({thread:{id:threadId,status:{type:threadId===threadB?child:'idle'},
    get turns():never{throw new Error('unexpected conversation read');}}});
  assert.equal((await p.sample()).state,'busy');
  child='notLoaded';
  assert.equal((await p.sample()).state,'unknown');
  child='idle';
  const quiet=await p.sample();
  assert.equal(quiet.state,'idle');
  p.state.elicitations.set('pending',{status:'pending'});
  assert.equal(p.observer.stable(quiet.generation),false);
  assert.equal((await p.sample()).state,'busy');
  p.state.elicitations.clear();
  const again=await p.sample();
  assert.equal(again.state,'idle');
  assert.notEqual(again.generation,quiet.generation);
});

const ordinaryBlocked:Record<string,(p:ReturnType<typeof ordinaryThread>)=>void>={
  'CSS hiding without a native inactive page':p=>{p.view.inactive=false;},
  'a Dot still laid out':p=>{p.view.hidden=false;},
  'no ordinary conversation portal':p=>{p.view.portal=false;},
  'no visible ordinary thread':p=>{p.view.visible=false;},
  'an active list with a lost subscription':p=>{p.topics.isActive=()=>true;},
  'missing root coverage':p=>{p.attached.state.data=[];},
  'unobserved attachment index':p=>{p.attached.isActive=()=>false;},
  'stale profile without a fresh read':p=>{p.profiles.state.dataUpdatedAt=1;},
  'a switched account':p=>{p.login.state.data.userId='another';},
  'an inactive host':p=>{p.durable.connection.state$.last='disconnected';},
  'a pending delivery':p=>{p.deliveries.set('x',{state:'pending'});},
  'a child waiting for input':p=>{p.query(['aeon-created-thread-status','durable',threadB],{status:'needsInput'});},
  'an uncommitted topic change':p=>{p.overlay.signal.last.set('x',{});},
  'a retained creating-task signal':p=>{p.creating.signal.last.push({});},
  'a native creating-task signal without a room selector':p=>{
    Object.assign([...p.scopes.values()][0]!,{signalBindings:new Map([[{scope:p.token,cache:'signal'},
      {last:{accountId:p.account,userId:p.user,tasks:[{dotId:p.id}]},revision:1}]])});
  },
};
for(const [name,change] of Object.entries(ordinaryBlocked))test('ordinary thread cannot authorize idle with '+name,async t=>{
  const p=ordinaryThread(t);
  change(p);
  assert.notEqual((await p.sample()).state,'idle');
});

test('signed-in Dot with a ready root and one of two topics running blocks the switch until completion',async t=>{
  const p=dotPage(t);
  p.durable.cache.ids=[];
  p.durable.cache.status=[];
  Object.assign(p.thread,{turn_status:null,turn_id:null});
  const working={id:'working',status:'in_progress',is_shimmering:false,title:''};
  p.topics.queryKey.length=5;
  p.topics.state.data.pages[0]!.data.push(working);
  const active=p.query(['dot-activity',p.account,p.user,p.id,'topics',['in_progress','needs_attention'],'status'],
    {pageParams:[null],pages:[{data:[working],next_cursor:null}]});
  const completed=p.query(['dot-activity',p.account,p.user,p.id,'topics',['completed']],
    {pageParams:[null],pages:[{data:[p.topic],next_cursor:null}]});
  const busy=await p.sample();
  assert.equal(busy.dot,'busy');
  assert.equal(busy.state,'busy');
  working.status='complete';
  completed.state.data.pages[0]!.data.push(working);
  active.state.data.pages[0]!.data=[];
  for(const q of [p.topics,active,completed])q.state.dataUpdateCount++;
  p.pending.work=[{}];
  const other=await p.sample();
  assert.equal(other.dot,'idle');
  assert.equal(other.state,'busy');
  p.pending.work=[];
  const idle=await p.sample();
  assert.equal(idle.state,'idle');
  assert.deepEqual(await p.sample(),idle);
  p.document.hidden=true;
  assert.equal(p.observer.stable(idle.generation),false);
  assert.equal((await p.sample()).state,'unknown');
});

test('a failed Dot check reports the missing evidence without names, ids or raw exceptions',async t=>{
  const p=dotPage(t);
  p.document.hidden=true;
  assert.equal((await p.sample()).dotIssue,'page');
  p.document.hidden=false;
  p.roomLive.disposal.retainCount=0;
  assert.equal((await p.sample()).dotIssue,'room');
  p.roomLive.disposal.retainCount=1;
  p.topics.state.data.pages[0]!.next_cursor='private-next';
  assert.equal((await p.sample()).dotIssue,'topics');
  p.topics.state.data.pages[0]!.next_cursor=null;
  assert.equal((await p.sample()).dotIssue,undefined);
});

function scheduledDot(t:TestContext) {
  const p=dotPage(t);
  const auto='private-automation';
  const updated=new Date(Date.now()-5000).toISOString();
  const schedule=Object.assign(p.topic,{status:'in_progress',timing_mode:'flexible_schedule',
    automation_id:auto,automation_ids:[auto],last_meaningful_update_time:updated,
    scheduled_next_run_at:new Date(Date.now()+3600000).toISOString()});
  const items=p.query(['dot-activity',p.account,p.user,p.id,'items',schedule.id,'automation',auto],
    {pageParams:[null],pages:[{topic:Object.create(schedule) as typeof schedule,next_cursor:null as string|null,
      data:[1,2,3].map(i=>({id:'private-step-'+i,status:'complete',completed_at:updated,
        get body():never{throw new Error('do not inspect item content');}}))}]});
  const attached=p.query(['cloud-aeon-attached-threads',p.account,p.user,p.id],[{thread_id:threadA}]);
  return {...p,schedule,items,details:items.state.data.pages[0]!,attached};
}

test('a scheduled Dot with a future run and completed items can return to idle while its topic remains open',async t=>{
  const p=scheduledDot(t);
  p.details.data[0]!.status='in_progress';
  assert.notEqual((await p.sample()).state,'idle');
  p.details.data[0]!.status='complete';
  p.items.state.dataUpdateCount++;
  p.pending.work=[{}];
  const other=await p.sample();
  assert.equal(other.dot,'idle');
  assert.equal(other.state,'busy');
  p.pending.work=[];
  const quiet=await p.sample();
  assert.equal(quiet.state,'idle');
  assert.deepEqual(await p.sample(),quiet);
  p.details.topic.is_shimmering=true;
  assert.equal(p.observer.stable(quiet.generation),false);
  assert.notEqual((await p.sample()).state,'idle');
});

const unverifiedSchedule:Record<string,(p:ReturnType<typeof scheduledDot>)=>void>={
  'unsubscribed panel':p=>p.activity.group.members.clear(),
  'inactive item cache':p=>{p.items.isActive=()=>false;},
  'older revision':p=>{p.details.topic.last_meaningful_update_time=new Date(0).toISOString();},
  'topic mismatch':p=>{p.details.topic.id='another';},
  'automation mismatch':p=>{p.items.queryKey[7]='another';},
  'a second schedule':p=>{p.schedule.automation_ids.push('another');},
  'overdue trigger':p=>{p.schedule.scheduled_next_run_at=p.details.topic.scheduled_next_run_at=new Date(0).toISOString();},
  'condition watch':p=>{p.schedule.timing_mode=p.details.topic.timing_mode='condition_watch';},
  'missing completion':p=>{p.details.data[0]!.completed_at='';},
  'missing items':p=>{p.details.data=[];},
  'items still loading':p=>{p.items.state.fetchStatus='fetching';},
  'invalidated items':p=>{p.items.state.isInvalidated=true;},
  'missing page':p=>{p.details.next_cursor='more';},
  'duplicate item':p=>{p.details.data.push(p.details.data[0]!);},
  'new work':p=>{p.schedule.is_shimmering=true;},
  'active room':p=>{p.thread.is_active=true;},
  'approval':p=>{p.state.elicitations.set('x',{status:'pending'});},
  'unverified descendant':p=>{p.attached.state.data.push({thread_id:threadB});},
  'in-progress child':p=>{p.query(['aeon-created-thread-status','durable',threadB],{status:'inProgress'});},
  'accepted automation run':p=>{p.query(['cloud-automations','accepted-run',p.account,p.schedule.automation_id,'request'],true);},
  'overlapping automation run':p=>{p.query(['cloud-automations','runs',p.account,p.schedule.automation_id,p.user],
    {pages:[{runs:[{status:'completed'},{status:'in_progress'}]}]});},
  'pending run result':p=>{p.query(['cloud-automations','run-result',p.account,p.schedule.automation_id,p.user,null],
    {last_run:{status:'pending'}});},
  'active automation page':p=>{p.query(['cloud-automations','page-latest-run',p.account,p.user,'viewer',p.schedule.automation_id],
    {result:{last_run:{status:'in_progress'}}});},
};
for(const [name,configure] of Object.entries(unverifiedSchedule))test('scheduled Dot still blocks on '+name,async t=>{
  const p=scheduledDot(t);
  configure(p);
  assert.notEqual((await p.sample()).state,'idle');
});

test('stale active Dot indexes need a successful native refresh before counting idle',async t=>{
  const p=dotPage(t);
  p.profiles.state.dataUpdatedAt-=310000;
  p.topics.state.dataUpdatedAt-=310000;
  let reads=0;
  for(const q of [p.profiles,p.topics])Object.assign(q,{async fetch(){
    reads++;
    q.state.dataUpdatedAt=Date.now();
    q.state.dataUpdateCount++;
  }});
  assert.equal((await p.sample()).state,'idle');
  assert.equal(reads,2);
  await p.sample();
  assert.equal(reads,2);
});

test('no Dot refresh on hidden, inactive, mixed-owner or conversation queries',async t=>{
  const p=dotPage(t);
  let reads=0;
  const other=p.query(['dot-activity-conversation',p.account,p.user,p.room,p.topic.id],{});
  for(const q of [p.topics,other]){
    Object.assign(q,{async fetch(){reads++;}});
    q.state.dataUpdatedAt-=310000;
  }
  p.document.hidden=true;
  assert.equal((await p.sample()).state,'unknown');
  p.document.hidden=false;
  p.topics.isActive=()=>false;
  assert.equal((await p.sample()).state,'unknown');
  p.topics.isActive=()=>true;
  p.topics.queryKey[2]='switched';
  assert.equal((await p.sample()).state,'unknown');
  p.topics.queryKey[2]=p.user;
  p.topics.state.dataUpdatedAt=Date.now();
  assert.equal((await p.sample()).state,'idle');
  assert.equal(reads,0);
});

test('both complete status filters can cover Dot while a partial or changed response cannot',async t=>{
  const p=dotPage(t);
  p.topics.queryKey.push(['needs_attention']);
  p.topic.status='complete';
  p.topics.state.data.pages[0]!.data=[];
  assert.equal((await p.sample()).state,'unknown');
  p.query(['dot-activity',p.account,p.user,p.id,'topics',['in_progress'],'status'],
    {pages:[{data:[],next_cursor:null}],pageParams:[null]});
  const baseline=await p.sample();
  assert.equal(baseline.state,'idle');
  p.topics.state.dataUpdateCount+=2;
  assert.equal(p.observer.stable(baseline.generation),false);
  assert.notEqual((await p.sample()).generation,baseline.generation);
});

test('stale profile and subset evidence cannot overrule a conflicting live task',async t=>{
  const p=dotPage(t);
  p.query(['dot-activity',p.account,p.user,p.id,'topics','latest'],
    {pages:[{data:[{id:'other',status:'in_progress'}],next_cursor:'next'}],pageParams:[null]});
  assert.notEqual((await p.sample()).state,'idle');
});

type Dot=ReturnType<typeof dotPage>;
const busyDot:Record<string,(p:Dot)=>void>={
  'second background thread':p=>{p.live.threads.push(Object.assign(Object.create(p.thread),{thread_id:threadB,is_active:true}));},
  'inline activity':p=>{p.live.inline_activity={};},
  'active turn':p=>{p.thread.turn_status='in_progress';},
  'computer use':p=>{Object.assign(p.thread,{computer_status:'using_computer'});},
  'waiting input':p=>{p.thread.activity_status.status_type='Needs Input';},
  'topic waiting for approval':p=>{p.topic.status='needs_attention';},
  'failed topic in the native needs-attention group':p=>{p.topic.status='failed';},
  'second page working':p=>{
    p.topics.state.data.pages[0]!.next_cursor='next';
    p.topics.state.data.pageParams.push('next');
    p.topics.state.data.pages.push({data:[{id:'b',title:'',status:'in_progress',is_shimmering:true}],next_cursor:null});
  },
  'pending delivery':p=>{p.deliveries.set('x',{state:'pending'});},
  'pending elicitation':p=>{p.state.elicitations.set('x',{status:'pending'});},
  'call summary':p=>{p.state.calls.set('x',{summarizing:true});},
  'creating thread without id':p=>{p.creating.signal.last.push({dotId:p.id,roomId:p.room});},
  'cached child waiting':p=>{p.query(['aeon-created-thread-status','durable',threadB],{status:'needsInput'});},
};
for(const [name,configure] of Object.entries(busyDot)){
  test('Dot activity blocks installation during '+name,async t=>{
    const p=dotPage(t);
    configure(p);
    const result=await p.sample();
    assert.equal(result.state,'busy');
    assert.equal(result.dot,'busy');
  });
}

const unknownDot:Record<string,(p:Dot)=>void>={
  'invalid topic status type':p=>{Object.assign(p.topic,{status:['complete']});},
  'unrecognized optimistic flag':p=>{Object.assign(p.topic,{optimistic:1});},
  'missing query validity':p=>{Reflect.deleteProperty(p.topics.state,'isInvalidated');},
  'unrecognized throttle flag':p=>{Object.assign(p.live,{is_throttled:0});},
  'inconsistent child turn':p=>{p.query(['aeon-created-thread-status','durable',threadB],{status:'completed',turnStatus:'unknown'});},
  'mismatched profile identity':p=>{p.query(['cloud-aeon',p.account,p.user,p.id],{...p.profile,messaging_room_id:'another'});},
  'newly active unlisted Dot':p=>{p.query(['dot-activity',p.account,p.user,'other','topics'],{});},
  'stale or mixed account owner':p=>{p.query(['dot-activity',p.account,'other',p.id,'topics'],{});},
  'different workspace':p=>{p.login.state.data.accountId='other';},
  'other user':p=>{p.login.state.data.userId='other';},
  'placeholder profiles':p=>{p.profiles.state.dataUpdatedAt=0;},
  'uncovered room':p=>{p.profiles.state.data.push({...p.profile,id:'second',messaging_room_id:'another'});},
  'unverified shared room':p=>{p.profile.scope='shared';},
  'not attached':p=>{p.thread.stream_state='attaching';},
  'stale subscription':p=>{p.roomLive.disposal.retainCount=0;},
  'missing stream':p=>{p.roomLive.group.members.clear();},
  'throttled stream':p=>{p.live.is_throttled=true;},
  'room mismatch':p=>{p.live.room_id='different';},
  'missing thread status':p=>{Reflect.deleteProperty(p.thread,'is_active');},
  'empty threads':p=>{p.live.threads=[];},
  'stale account state':p=>{p.state.signal.aborted=true;},
  'hidden page':p=>{p.document.hidden=true;},
  'partial topic list':p=>{p.topics.state.data.pages[0]!.next_cursor='more';},
  'latest topic only':p=>{p.topics.queryKey.push('latest');},
  'filtered topics':p=>{p.topics.queryKey.push(['hide_scheduled']);},
  'stale topics':p=>{p.topics.state.dataUpdatedAt=1;},
  'inactive topics':p=>{p.topics.isActive=()=>false;},
  'unresolved push':p=>{p.overlay.signal.last.set('x',{status:'in_progress'});},
  'pending refresh':p=>{p.topics.state.fetchStatus='fetching';},
  'missing topic subscription':p=>{p.activity.group.members.clear();},
  'orphaned task status':p=>{p.query(['aeon-created-thread-status','durable',threadB],{status:'loading'});},
};
for(const [name,configure] of Object.entries(unknownDot)){
  test('Dot cannot establish idle with '+name,async t=>{
    const p=dotPage(t);
    configure(p);
    assert.equal((await p.sample()).state,'unknown');
  });
}

test('IME already in progress and short approval events invalidate the quiet period', async t => {
  const p = page(t);
  await p.sample();
  p.window.dispatchEvent(Object.assign(new Event('keydown'), {isComposing:true}));
  assert.equal((await p.sample()).state, 'busy');
  p.window.dispatchEvent(new Event('compositionend'));
  for (const event of ['approval-request','approval-resolved','user-input-request','mcp-elicitation-request']) {
    const before = await p.sample();
    assert.equal(before.state,'idle');
    p.notify(event, {});
    assert.equal(p.observer.stable(before.generation),false,event);
  }
});

test('known work cannot mask an unobservable host in the authorization probe', async t => {
  const p = page(t);
  p.pending.work = [{}];
  p.addHost('remote').responses.read = () => ({thread:{id:threadA,status:{type:'notLoaded'}}});
  assert.equal((await p.sample()).state,'unknown');
});

test('work in progress blocks idle even when the loaded list is empty', async t => {
  const p = page(t);
  p.responses.list = () => ({ data: [], nextCursor: null });
  p.pending.work = [{ threadId: threadB, text: 'private-draft' }];
  assert.equal((await p.sample()).state, 'busy');
});

test('activity includes work, loaded threads and transient notifications on newly registered hosts', async t => {
  const p = page(t);
  const localOnly = await p.sample();
  assert.equal(localOnly.state, 'idle');
  assert.ok(p.observer.stable(localOnly.generation));
  const remote = p.addHost('remote');
  assert.equal(p.observer.stable(localOnly.generation), false);
  const joined = await p.sample();
  assert.equal(joined.state, 'idle');
  assert.notEqual(joined.generation, localOnly.generation);
  assert.ok(remote.calls.some(c => c.method === 'thread/read'));
  remote.notify('thread/status/changed', { threadId: threadA, status: { type: 'active' } });
  remote.notify('thread/status/changed', { threadId: threadA, status: { type: 'idle' } });
  assert.equal(p.observer.stable(joined.generation), false);
  const next = await p.sample();
  assert.equal(next.state, 'idle');
  assert.notEqual(next.generation, joined.generation);
  remote.pending.work = [{ threadId: threadB }];
  assert.equal((await p.sample()).state, 'busy');
  remote.pending.work = [];
  remote.responses.read = () => ({ thread: { id: threadA, status: { type: 'active' } } });
  assert.equal((await p.sample()).state, 'busy');
  p.observer.close();
  assert.equal(remote.subscriptions.size + p.subscriptions.size, 0);
});

test('a changed registry revision restarts the quiet period even if the host names are unchanged', async t => {
  const p = page(t);
  const first = await p.sample();
  assert.equal(first.state, 'idle');
  p.registered.revision++;
  assert.equal(p.observer.stable(first.generation), false);
  const second = await p.sample();
  assert.equal(second.state, 'idle');
  assert.notEqual(second.generation, first.generation);
});

test('the empty durable slot is exempt only if it has never connected', async t => {
  const p = page(t);
  const slot = p.addHost('durable');
  slot.signal.last = { status: 'unavailable', client: null };
  slot.connection.state$.last = 'disconnected';
  p.refreshSelector();
  assert.equal((await p.sample()).state, 'idle');
  assert.equal(slot.calls.length + slot.subscriptions.size, 0);
  slot.signal.last = { status: 'ready', client: slot.client };
  slot.signal.revision++;
  slot.connection.state$.last = 'connected';
  slot.connection.revision$.last++;
  p.refreshSelector();
  assert.equal((await p.sample()).state, 'idle');
  assert.ok(slot.subscriptions.size > 0);
  slot.signal.last = { status: 'unavailable', client: null };
  slot.signal.revision++;
  slot.connection.state$.last = 'disconnected';
  slot.connection.disconnectCount$.last++;
  slot.connection.revision$.last++;
  p.refreshSelector();
  assert.equal((await p.sample()).state, 'unknown');
  assert.equal(slot.subscriptions.size, 0);
});

test('an unprovisioned remote host cannot take the durable exception', async t => {
  const p = page(t);
  const remote = p.addHost('remote');
  remote.signal.last = { status: 'unavailable', client: null };
  remote.connection.state$.last = 'disconnected';
  p.refreshSelector();
  assert.equal((await p.sample()).state, 'unknown');
});

test('a frozen page, composition and an expired page lifetime cannot authorize a switch', async t => {
  const p = page(t);
  const first = await p.sample();
  assert.equal(first.state, 'idle');
  p.window.dispatchEvent(new Event('compositionstart'));
  assert.equal(p.observer.stable(first.generation), false);
  assert.equal((await p.sample()).state, 'busy');
  p.window.dispatchEvent(new Event('compositionend'));
  const edited = await p.sample();
  assert.equal(edited.state, 'idle');
  p.document.dispatchEvent(new Event('freeze'));
  assert.equal((await p.sample()).state, 'unknown');
  assert.equal(p.subscriptions.size, 0);
  p.document.dispatchEvent(new Event('resume'));
  const resumed = await p.sample();
  assert.equal(resumed.state, 'idle');
  assert.notEqual(resumed.generation, edited.generation);
  p.window.dispatchEvent(new Event('pagehide'));
  assert.equal(p.observer.stable(resumed.generation), false);
  assert.equal((await p.sample()).state, 'unknown');
  assert.equal(p.subscriptions.size, 0);
});

const uncertain: Record<string, (p: ReturnType<typeof page>) => void> = {
  'contradictory idle flags': p => {
    p.responses.read = () => ({thread:{id:threadA,status:{type:'idle',activeFlags:['waitingOnApproval']}}});
  },
  'invalid connection revision': p => { p.connection.revision$.last = -1; },
  'missing app scope': p => { p.scopes.clear(); },
  'page still loading': p => { p.document.readyState = 'loading'; },
  'disconnected client': p => { p.connection.state$.last = 'disconnected'; p.refreshSelector(); },
  'no connected-hosts selector': p => { delete p.connection.state$.subs; },
  'registered host missing its manager': p => { p.addHost('remote'); p.managers.delete('remote'); },
  'registered host missing its connection': p => { p.addHost('remote'); p.connections.delete('remote'); },
  'connected selector missing a live host': p => { p.addHost('remote'); p.connected.last = ['local']; },
  'durable connection history without a disconnect count': p => {
    const slot = p.addHost('durable');
    slot.signal.last = { status: 'unavailable', client: null };
    slot.connection.state$.last = 'disconnected';
    slot.connection.revision$.last = 2;
    p.refreshSelector();
  },
  'unavailable durable slot retaining a request client': p => {
    const slot = p.addHost('durable');
    slot.signal.last = { status: 'unavailable', client: null };
    Object.assign(slot.signal.last, { requestClient: slot.client });
    slot.connection.state$.last = 'disconnected';
    p.refreshSelector();
  },
  'stale host left in the client cache': p => {
    p.addHost('remote');
    p.registered.last = ['local'];
    p.refreshSelector();
  },
  'host list changed while reading status': p => {
    p.responses.read = () => {
      p.addHost('remote');
      return { thread: { id: threadA, status: { type: 'idle' } } };
    };
  },
  'loaded threads changed during inspection': p => {
    let round = 0;
    p.responses.list = () => ({ data: ++round === 1 ? [threadA] : [threadB], nextCursor: null });
  },
  'unready signal': p => { p.signal.last.status = 'loading'; },
  'wrong RPC owner': p => { p.pending.host = 'another-host'; },
  'missing work snapshot': p => { p.pending.work = undefined; },
  'malformed list': p => { p.responses.list = () => ({ data: null, nextCursor: null }); },
  'duplicated loaded thread': p => { p.responses.list = () => ({ data: [threadA, threadA], nextCursor: null }); },
  'incomplete pagination': p => { p.responses.list = () => ({ data: [] }); },
  'missing thread': p => { p.responses.read = () => ({}); },
  'wrong thread': p => { p.responses.read = () => ({ thread: { id: threadB, status: { type: 'idle' } } }); },
  'unsupported state': p => { p.responses.read = () => ({ thread: { id: threadA, status: { type: 'notLoaded' } } }); },
  'RPC error': p => { p.responses.read = () => { throw new Error('private-draft'); }; },
};
for (const [name, configure] of Object.entries(uncertain)) {
  test('activity cannot prove idle with ' + name, async t => {
    const p = page(t);
    configure(p);
    assert.notEqual((await p.sample()).state, 'idle');
  });
}

test('activity rejects cyclic pagination without looping or accepting a partial list', async t => {
  const p = page(t);
  let calls = 0;
  p.responses.list = () => {
    if (++calls > 4) throw new Error('runaway cursor');
    return { data: [], nextCursor: 'repeated' };
  };
  assert.notEqual((await p.sample()).state, 'idle');
  assert.equal(calls, 2);
});

test('activity cannot reuse the quiet period after a reconnect or transport replacement', async t => {
  const p = page(t);
  const initial = await p.sample();
  assert.equal(initial.state, 'idle');
  p.connection.disconnectCount$.last++;
  p.connection.revision$.last++;
  const resumed = await p.sample();
  assert.ok(resumed.state !== 'idle' || resumed.generation !== initial.generation);
  const steady = await p.sample();
  assert.equal(steady.state, 'idle');
  p.client.directPortGeneration = 'replacement-port';
  const changed = await p.sample();
  assert.ok(changed.state !== 'idle' || changed.generation !== steady.generation);
});

test('activity invalidates the prior sample if the subscription breaks', async t => {
  const p = page(t);
  const initial = await p.sample();
  assert.equal(initial.state, 'idle');
  assert.ok(p.broken.size > 0);
  for (const invalidate of [...p.broken]) invalidate();
  const after = await p.sample();
  assert.ok(after.state !== 'idle' || after.generation !== initial.generation);
});

test('activity notices short turns and editing between two idle snapshots and releases listeners', async t => {
  const p = page(t);
  const before = await p.sample();
  assert.equal(before.state, 'idle');
  assert.ok(p.subscriptions.size > 0);
  p.notify('turn-started', { threadId: threadB, turn: { id: 'hidden-turn', status: 'inProgress' } });
  p.notify('turn-completed-metadata', { threadId: threadB, turn: { id: 'hidden-turn', status: 'completed' } });
  const afterTurn = await p.sample();
  assert.notEqual(afterTurn.generation, before.generation);
  p.notify('queued-message-execution', { threadId: threadB });
  assert.equal(p.observer.stable(afterTurn.generation), false);
  const afterQueue = await p.sample();
  const event = Object.assign(new Event('input'), { data: 'private-draft' });
  p.window.dispatchEvent(event);
  const afterInput = await p.sample();
  assert.notEqual(afterInput.generation, afterQueue.generation);
  p.observer.close();
  assert.equal(p.subscriptions.size, 0);
  for (const target of [p.window, p.document]) {
    for (const type of ['input', 'beforeinput', 'keydown', 'pagehide', 'freeze', 'resume', 'compositionstart',
      'compositionend', 'pointerdown', 'wheel', 'paste', 'drop']) {
      assert.equal(getEventListeners(target, type).length, 0, 'left a ' + type + ' listener attached');
    }
  }
});
