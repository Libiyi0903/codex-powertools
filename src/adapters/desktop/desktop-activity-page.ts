import type { ActivitySnapshot } from '../../backend/maintenance/idle-update.ts';
import { dotProof } from './dot-activity.ts';

// The owning host keeps its own observer across both workers. A manual
// diagnostic uses a separate, short-lived instance of the same adapter.
// Keep the registry, native handles and thread ids inside this closure.
export function observeDesktopActivity(leaseMs: number, readDot = dotProof, diagnostic = false) {
  type Status = ActivitySnapshot['state'];
  type Lease = Disposable & { onRpcBroken(callback: () => void): void };
  type Client = {hostId: string; directPortGeneration?: string; rpc: {
    getHostId(): Promise<string>;
    subscribe(options: object): Promise<Lease> & Lease;
    getWorkInProgress(): Promise<unknown[]>;
    sendRequest(method: string, params: object): Promise<{
      data?: string[]; nextCursor?: string | null; thread?: {id:string; status?:{type:string; activeFlags?:unknown}};
    }>;
  }};
  type Edge = { sub: Signal; dep: Signal; nextSub?: Edge; nextDep?: Edge };
  type Signal<T = unknown> = { last:T; revision:number; subs?:Edge; deps?:Edge };
  type Manager = Signal<{status:string; client:Client|null; requestClient?: Client}>;
  type Connection = { state$:Signal<string>; revision$:Signal<number>; disconnectCount$:Signal<number> };
  type Family<T> = Map<string, {value:T}>;
  type Scope = {token:{__scopeBrand:string}; familyBindings:Map<{kind?:string; scope:object},Family<unknown>>};
  type Fiber = { child?:Fiber; sibling?:Fiber; tag?:number; memoizedProps?:{value?:unknown} };
  const root = window as Window & { __codexRoot?:{_internalRoot?:{current?:Fiber}} };
  // The packaged detached renderer mirrors a tool from its source window.
  // It has input events but no session registry. Never exempt a main page
  // just because it lacks a composer or has lost its AppScope.
  function detachedTool(){
    const loc=root.location;
    if(!loc || loc.protocol!=='app:' || loc.host!=='-' || loc.pathname!=='/detached-window.html' ||
       loc.hash || document.readyState!=='complete' || root.__codexRoot ||
       document.documentElement?.dataset.codexWindowType!=='electron')return false;
    const params=new URLSearchParams(loc.search);
    return params.size===1 && params.get('initialRoute')==='/detached-window' &&
      !document.querySelector('[data-dot-composer],[contenteditable=true],textarea,[role=textbox]');
  }
  function requireValue(condition: unknown): asserts condition {
    if (!condition) throw new Error('Incomplete activity snapshot');
  }
  const counter=(value:number)=>Number.isSafeInteger(value) && value>=0;
  function appScope() {
    const current = root.__codexRoot?._internalRoot?.current;
    requireValue(current && document.readyState === 'complete');
    const queue = [current];
    for (let i=0; i<queue.length && i<128; i++) {
      const node=queue[i]!;
      if (node.sibling) queue.push(node.sibling);
      if (node.tag===5) continue;
      const chain=node.memoizedProps?.value;
      if (chain instanceof Map) {
        for (const scope of chain.values()) {
          if (scope?.token?.__scopeBrand==='AppScope' && scope.familyBindings instanceof Map) return scope as Scope;
        }
      }
      if (node.child) queue.push(node.child);
    }
    throw new Error('AppScope unavailable');
  }

  // Read the existing connected-hosts selector. Its first dependency is the
  // registered-host list, followed by one derived connection state per host.
  // Cache keys alone may include retired hosts or omit a newly added one.
  function* edges(signal:Signal, kind:'subs'|'deps') {
    let count=0;
    for (let e=signal[kind]; e; e=kind==='subs'?e.nextSub:e.nextDep) {
      requireValue(++count<=1024);
      yield kind==='subs'?e.sub:e.dep;
    }
  }
  function registry(connections:Family<Connection>) {
    const local=connections.get('local')!.value.state$;
    let found:Signal<string[]>|undefined;
    for (const state of edges(local,'subs')) {
      if (state.last!==local.last) continue;
      for (const selector of edges(state,'subs')) {
        const source=selector.deps?.dep;
        const ids=source?.last;
        if (!source || !Array.isArray(ids) || !ids.includes('local') || !Array.isArray(selector.last)) continue;
        const states=Array.from(edges(selector,'deps')).filter(s=>typeof s.last==='string');
        if (states.length!==ids.length || !ids.every((id,i)=>{
          const connection=connections.get(id)?.value.state$;
          return !!connection && states[i]!.last===connection.last &&
            Array.from(edges(states[i]!,'deps')).includes(connection);
        })) continue;
        const connected=ids.filter(id=>connections.get(id)!.value.state$.last==='connected');
        requireValue(connected.length===selector.last.length && selector.last.every((id,i)=>id===connected[i]));
        requireValue(!found || source===found);
        found=source as Signal<string[]>;
      }
    }
    requireValue(found && counter(found.revision) && new Set(found.last).size===found.last.length);
    return found;
  }

  function discover() {
    const scope=appScope();
    let managers:Family<Manager>|undefined, connections:Family<Connection>|undefined;
    for (const [key,map] of scope.familyBindings) {
      if (key.scope!==scope.token || !(map instanceof Map)) continue;
      const m=(map as Family<Manager>).get('local')?.value?.last;
      if (key.kind==='signal-family' && m?.status==='ready' && m.client?.hostId==='local') {
        requireValue(!managers);
        managers=map as Family<Manager>;
      }
      const c=(map as Family<Connection>).get('local')?.value;
      if (c?.state$ && c.revision$ && c.disconnectCount$) {
        requireValue(!connections);
        connections=map as Family<Connection>;
      }
    }
    requireValue(managers && connections);
    const list=registry(connections);
    requireValue(managers.size===list.last.length && connections.size===list.last.length);
    const identity:unknown[]=[scope,list,list.revision,managers,connections];
    const clients:Client[]=[];
    for (const id of list.last) {
      const m=managers.get(id)?.value, c=connections.get(id)?.value;
      requireValue(typeof id==='string' && id && m && c && counter(m.revision) &&
        counter(c.revision$.last) && counter(c.disconnectCount$.last));
      const {client,status,requestClient}=m.last;
      identity.push(id,m,m.revision,c,c.revision$.last,c.disconnectCount$.last,c.state$.last,status);
      // Codex registers an unprovisioned durable slot even in an offline
      // profile. It has never held a manager. A dropped connection must block.
      if (id==='durable' && status==='unavailable' && client===null && !requestClient &&
          c.state$.last==='disconnected' && c.disconnectCount$.last===0 && c.revision$.last<=1) continue;
      requireValue(c.state$.last==='connected' && status==='ready' && client?.hostId===id && client.rpc);
      identity.push(client,client.rpc,client.directPortGeneration);
      clients.push(client);
    }
    return {identity,clients,scope};
  }

  let generation=0, closed=false, composing=false, frozen=false;
  let identity: unknown[]=[];
  let dotStamp:unknown[]=[];
  let verifiedLists=new WeakMap<object,number>();
  const sameDot=(next:unknown[])=>next.length===dotStamp.length && next.every((v,i)=>v===dotStamp[i]);
  const membership=new Map<Client,Set<string>>();
  type Durable = {ready?:boolean; ids?:Set<string>; statuses?:Map<string,Status>};
  let durable:Durable={};
  const resources=new Set<Disposable>();
  const bump=()=>{ generation++; };
  // Only fixed categories can cross the page boundary. The status and
  // generation are always authoritative, even if a diagnostic is missing.
  let issue:string|undefined;
  function blocked(reason:string, status:Status='unknown') {
    if (diagnostic && status!=='idle') issue??=reason;
    return status;
  }
  async function checked<T>(reason:string, pending:Promise<T>) {
    try { return await pending; }
    catch (error) { blocked(reason); throw error; }
  }
  function release(value:unknown) {
    try { (value as Partial<Disposable>)?.[Symbol.dispose]?.(); } catch { bump(); }
  }
  function disconnect() {
    identity=[];
    dotStamp=[];
    verifiedLists=new WeakMap();
    membership.clear();
    durable={};
    bump();
    for (const item of resources) release(item);
    resources.clear();
  }
  function matches(next:unknown[]) {
    return identity.length===next.length && identity.every((item,i)=>item===next[i]);
  }
  // The cloud transport rejects thread/loaded/list. Its native host fields
  // publish an initial snapshot and changes. Copy only identity and status.
  function cloudField(field:string,data:unknown) {
    if(field==='hasFetchedRecentConversations'){
      durable.ready=data===true;
    }else if(field==='cachedThreadIds'){
      durable.ids=Array.isArray(data) && data.every(id=>typeof id==='string'&&id) &&
        new Set(data).size===data.length?new Set(data):undefined;
    }else{
      durable.statuses=undefined;
      if(!Array.isArray(data))return;
      const statuses=new Map<string,Status>();
      for(const item of data){
        const id=item?.conversationId,runtime=item?.threadRuntimeStatus,turn=item?.lastTurnStatus;
        if(typeof id!=='string'||!id||statuses.has(id))return;
        const busy=runtime?.type==='active'||turn==='inProgress';
        const idle=runtime?.type==='idle' && (runtime.activeFlags===undefined ||
          Array.isArray(runtime.activeFlags)&&!runtime.activeFlags.length) &&
          (turn===null || ['completed','failed','interrupted'].includes(turn));
        statuses.set(id,busy?'busy':idle?'idle':'unknown');
      }
      durable.statuses=statuses;
    }
  }
  function cloudStatus():Status {
    const {ready,ids,statuses}=durable;
    if(!ready||!ids||!statuses||ids.size!==statuses.size)return 'unknown';
    let state:Status='idle';
    for(const id of ids){
      const status=statuses.get(id);
      if(!status||status==='unknown')return 'unknown';
      if(status==='busy')state='busy';
    }
    return state;
  }
  async function subscribe({hostId,rpc}:Client, owner:unknown[]) {
    requireValue(await rpc.getHostId()===hostId && identity===owner);
    const key={hostId};
    const broken=()=>{ if (identity===owner) disconnect(); };
    async function listen(options:object,listener:(data:unknown)=>void){
      const pending=rpc.subscribe({...options,key,listener});
      resources.add(pending);
      pending.onRpcBroken(broken);
      const lease=await pending;
      if (identity!==owner) { release(lease); throw new Error('Subscription obsolete'); }
      resources.add(lease);
      lease.onRpcBroken(broken);
    }
    for (const options of [
      {type:'notification',methods:['thread/status/changed','thread/started','thread/closed']},
      {type:'event',event:'turn-started',submissionRequests:{listener:bump}},
      {type:'event',event:'turn-completed-metadata'},
      {type:'event',event:'queued-message-execution'},
      {type:'event',event:'approval-request'},
      {type:'event',event:'approval-resolved'},
      {type:'event',event:'user-input-request'},
      {type:'event',event:'mcp-elicitation-request'},
    ]) {
      await listen(options,bump);
    }
    if(hostId==='durable'){
      // A lease can resolve before its first value. A handover closes the
      // observer on an unknown sample, so retrying alone can miss every value.
      const fields=['cachedThreadIds','threadStatuses','hasFetchedRecentConversations'];
      const missing=new Set(fields);
      const initial=Promise.withResolvers<boolean>();
      for(const field of fields){
        await listen({type:'host',field}, data=>{
          if(identity!==owner)return;
          try{cloudField(field,data);}catch{durable={};}
          if(!missing.delete(field))bump();
          else if(!missing.size)initial.resolve(true);
        });
      }
      if(missing.size){
        const cancel=()=>initial.resolve(false);
        const pending={ [Symbol.dispose]: cancel };
        const timeout=window.setTimeout(cancel,400);
        resources.add(pending);
        try {
          if (!await initial.promise) {
            blocked('cloud-timeout');
            throw new Error('Incomplete initial subscription');
          }
        }
        finally { window.clearTimeout(timeout); resources.delete(pending); }
      }
    }
  }
  async function hasWork({rpc}: Client) {
    const work=await rpc.getWorkInProgress();
    try {
      requireValue(Array.isArray(work));
      return work.length>0;
    } finally { release(work); }
  }
  async function loaded({rpc}:Client, owner:unknown[]) {
    const ids=new Set<string>(), cursors=new Set<string>();
    let cursor:string|null=null;
    do {
      requireValue(identity===owner && cursors.size<64);
      const page=await rpc.sendRequest('thread/loaded/list',{cursor,limit:100});
      try {
        requireValue(Array.isArray(page.data) && page.data.length<=100);
        for (const id of page.data) {
          requireValue(typeof id==='string' && id && !ids.has(id));
          ids.add(id);
        }
        const next=page.nextCursor;
        if (next===null) break;
        requireValue(typeof next==='string' && next && !cursors.has(next));
        cursors.add(next);
        cursor=next;
      } finally { release(page); }
    } while (true);
    return ids;
  }
  async function threadStates(client:Client,ids:string[],owner:unknown[]):Promise<Status>{
    for (let i=0; i<ids.length; i+=8) {
      requireValue(identity===owner);
      const states=await Promise.all(ids.slice(i,i+8).map(async threadId=>{
        const response=await client.rpc.sendRequest('thread/read',{threadId,includeTurns:false});
        try {
          requireValue(response.thread?.id===threadId);
          const status=response.thread.status;
          if (status?.type==='idle' && status.activeFlags!==undefined)
            requireValue(Array.isArray(status.activeFlags) && !status.activeFlags.length);
          return status?.type;
        } finally { release(response); }
      }));
      if (states.some(s=>s!=='idle' && s!=='active')) return blocked('thread-status');
      if (states.includes('active')) return blocked('active-thread','busy');
    }
    return 'idle';
  }
  async function inspect(client: Client, owner:unknown[]): Promise<Status> {
    if (await checked('work',hasWork(client))) return blocked('work','busy');
    if(client.hostId==='durable'){
      const initial=cloudStatus();
      if(initial!=='idle')return blocked('cloud-status',initial);
      const active=await checked('work',hasWork(client));
      requireValue(identity===owner);
      return active?blocked('work','busy'):blocked('cloud-status',cloudStatus());
    }
    const ids=[...await checked('thread-list',loaded(client,owner))];
    const state=await checked('thread-status',threadStates(client,ids,owner));
    if(state!=='idle')return state;
    const final=await checked('thread-list',loaded(client,owner));
    if (final.size!==ids.length || !ids.every(id=>final.has(id))) return blocked('thread-list');
    requireValue(identity===owner);
    const previous=membership.get(client);
    if (previous && (previous.size!==final.size || ids.some(id=>!previous.has(id)))) bump();
    membership.set(client,final);
    return await checked('work',hasWork(client))?blocked('work','busy'):'idle';
  }

  function input(event:Event) {
    if (event.type==='offline' || event.type==='online' || event.type==='visibilitychange') verifiedLists=new WeakMap();
    if (event.type==='compositionstart' || (event as InputEvent).isComposing) composing=true;
    if (event.type==='compositionend') composing=false;
    if (event.type==='freeze' || event.type==='resume') {
      frozen=event.type==='freeze';
      disconnect();
    }
    bump();
  }
  const events=['beforeinput','input','compositionstart','compositionend','keydown','pointerdown','paste','drop','wheel',
    'visibilitychange','offline','online','popstate','hashchange'];
  // A programmatic trip through Dot between two polls also breaks quiet.
  const changes=typeof MutationObserver==='undefined'?undefined:new MutationObserver(records=>{
    const dot='[data-dot-composer]';
    if (records.some(r=>r.type==='attributes' || [...r.addedNodes,...r.removedNodes].some(
      node=>node instanceof Element && (node.matches(dot)||node.querySelector(dot))))) bump();
  });
  changes?.observe(document,{subtree:true,childList:true,attributeFilter:['data-dot-composer','data-app-shell-active-page']});
  for (const name of events) window.addEventListener(name,input,{capture:true});
  document.addEventListener('freeze',input);
  document.addEventListener('resume',input);
  window.addEventListener('pagehide',close);
  let timer=window.setTimeout(close,leaseMs);
  function close() {
    if (closed) return;
    closed=true;
    changes?.disconnect();
    disconnect();
    window.clearTimeout(timer);
    for (const name of events) window.removeEventListener(name,input,{capture:true});
    document.removeEventListener('freeze',input);
    document.removeEventListener('resume',input);
    window.removeEventListener('pagehide',close);
  }
  async function sample(confirm=false):Promise<ActivitySnapshot & {auxiliary?:true; issue?:string}> {
    issue=undefined;
    let step='registry';
    let dot:Status|undefined;
    try {
      requireValue(!closed && !frozen);
      window.clearTimeout(timer);
      timer=window.setTimeout(close,leaseMs);
      if(detachedTool() && !identity.length){
        return {state:composing?'busy':'idle',generation,auxiliary:true};
      }
      const current=discover();
      if (!matches(current.identity)) {
        disconnect();
        identity=current.identity;
        const starting=generation;
        step='subscription';
        await Promise.all(current.clients.map(c=>subscribe(c,current.identity)));
        step=generation!==starting?'input':'registry';
        requireValue(!closed && !frozen && generation===starting && matches(discover().identity));
      }
      step='dot';
      const refresh:Promise<unknown>[]=[];
      let proof=readDot(current.scope,refresh,verifiedLists,confirm);
      if(refresh.length){
        // A native read of the same unchanged task list need not restart
        // the clock. The validated stamp and intervening events decide.
        await Promise.all(refresh);
        requireValue(!closed && !frozen && matches(discover().identity));
        proof=readDot(current.scope,undefined,verifiedLists);
      }
      dot=proof.state;
      if (!sameDot(proof.stamp)) bump();
      dotStamp=proof.stamp;
      const before=generation;
      step='activity-unknown';
      const states=await Promise.all(current.clients.map(client=>inspect(client,identity)));
      if(proof.background){
        const cloud=current.clients.find(client=>client.hostId==='durable');
        requireValue(cloud && matches(current.identity));
        if(proof.background.busy)states.push('busy');
        // The durable cache can lag a background start. Recheck even cached
        // threads before reporting idle. Never request conversation turns.
        if(dot==='idle' || (!composing && states.every(state=>state==='idle'))){
          const linked=await threadStates(cloud,proof.background.threads,identity);
          states.push(linked);
          if(dot==='idle')dot=linked;
        }
      }
      step='stability';
      const after=discover();
      const final=readDot(after.scope,undefined,verifiedLists);
      requireValue(matches(after.identity) && !closed && !frozen && final.state===proof.state && sameDot(final.stamp));
      if (dot) states.push(dot);
      const state=!states.length || states.includes('unknown')?'unknown':
        composing || before!==generation || states.includes('busy')?'busy':'idle';
      if (state!=='idle') {
        const dotBlocked=(dot && dot!=='idle') || proof.background?.busy;
        blocked(composing || before!==generation?'input':dotBlocked?'dot':'activity-unknown');
        bump();
      }
      return {state,generation,...dot?{dot}:{},...final.issue?{dotIssue:final.issue}:{},
        ...diagnostic && state!=='idle'?{issue}:{}};
    } catch {
      disconnect();
      return {state:'unknown',generation,...diagnostic?{issue:issue??step}:{},
        ...dot || document.querySelector('[data-dot-composer]')?{dot:'unknown'}:{}};
    }
  }
  function stable(expected:number) {
    if(closed || frozen || composing || generation!==expected)return false;
    if(!identity.length)return detachedTool();
    const current=discover(),dot=readDot(current.scope,undefined,verifiedLists);
    return matches(current.identity) && !dot.background?.busy && (!dot.state || dot.state==='idle') && sameDot(dot.stamp);
  }
  return {sample,stable,close};
}
