import type { DotIssue } from '../../backend/maintenance/dot-issues.ts';

// Serialized into a single renderer. Never return this local proof to CDP.
// Never resolve a missing family: doing so can join a room or create a DM.
// Only the first pass of a sample may refresh existing, active read queries.
export function dotProof(scope:unknown, refresh?:Promise<unknown>[], verified?:WeakMap<object,number>, confirm=false): {
  state?:'idle'|'busy'|'unknown'; issue?:DotIssue; stamp:unknown[];
  background?:{threads:string[];busy:boolean};
} {
  type RecordValue = Record<string,unknown>;
  type Query = {
    queryKey:unknown[];
    state:{status:string;isInvalidated:boolean;fetchStatus:string;dataUpdatedAt:number;dataUpdateCount:number;data:unknown};
    isActive():boolean;
    fetch?():Promise<unknown>;
    getObserversCount():number;
  };
  type Member={cacheKey?:string;value:RecordValue;disposal?:{retainCount:number;signal:{last:boolean}}};
  type Family = {scope:object;kind:string};
  type Bindings=Map<Family,Map<string,Member>>;
  const stamp:unknown[]=[];
  let issue:DotIssue='page';
  function check(value:unknown):asserts value {
    if (!value) throw new Error('Incomplete Dot state');
  }
  function record(value:unknown) {
    check(value && typeof value==='object' && !Array.isArray(value));
    return value as RecordValue;
  }
  const id=(value:unknown):value is string=>typeof value==='string' && value.length>0 && value.length<=512;
  const counter=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
  const isOneOf=(value:unknown,...choices:string[])=>typeof value==='string' && choices.includes(value);
  let busy=false,topicBusy=false;
  try {
    const app=scope as {token:object;familyBindings:Bindings;
      signalBindings?:Map<{scope:object;cache:string},{last:unknown;revision:number}>;
      queryClient:{getQueryCache():{
      findAll(options:{queryKey:unknown[]}):Query[];
    }}};
    const selector='[data-dot-composer]';
    const composer=document.querySelector(selector);
    const cache=app.queryClient?.getQueryCache();
    // In the activity panel the native input may have been unmounted.
    const cached=cache?.findAll({queryKey:['dot-activity']})??[];
    const activity=cached.filter(q=>q.isActive());
    const unmounted=!composer && !activity.length;
    const indexes=unmounted?cache?.findAll({queryKey:['cloud-aeon-attached-threads']}).filter(q=>q.isActive())??[]:[];
    if(unmounted && !cached.length && !indexes.length)return {stamp};
    const nodes=Array.from(document.querySelectorAll(selector));
    check(cache && (!composer || nodes.length));
    // Hiding a normal window does not detach its durable client. A mounted
    // Dot, however, may have suspended streams and cannot be polled here.
    const hidden=document.hidden;
    check(!hidden || (unmounted && nodes.length===0));
    issue='offline';
    check(hidden ? window.navigator?.onLine===true : window.navigator?.onLine!==false);
    if(hidden){
      issue='child';
      check(indexes.length>0);
      stamp.push('background');
    }
    issue='page';
    const opened=new Set(nodes.map(node=>node.getAttribute('data-dot-composer')));
    check([...opened].every(id));
    stamp.push(...nodes,...opened);
    // Codex retains a previous Dot root under an explicitly inactive page.
    // An invisible editor alone could also be a loading Dot or a side pane.
    const inactive='[data-app-shell-active-page="false"]';
    const ordinary=!activity.length && nodes.length>0 && nodes.every(node=>
      node.matches('[data-codex-composer-root]') && node.closest(inactive) && !node.getClientRects().length)
      ? Array.from(document.querySelectorAll('[data-codex-composer-root][data-composer-placement]:not([data-dot-composer])'))
        .find(node=>!node.closest(inactive) && node.closest('[data-app-shell-focus-area="main"]') &&
          (node.getAttribute('data-composer-placement')==='home' ||
            node.getAttribute('data-composer-placement')==='thread' &&
            node.querySelector(':scope > [data-above-composer-portal][data-above-composer-conversation-id]')) &&
          node.getClientRects().length && node.checkVisibility({checkVisibilityCSS:true}))
      : undefined;
    if(ordinary)stamp.push(ordinary,ordinary.getAttribute('data-composer-placement'));
    const backgroundThreads=new Set<string>();
    let backgroundOnly=false;
    const bindings=app.familyBindings;
    stamp.push(cache);
    const now=Date.now();
    function exact(...queryKey:unknown[]) {
      const matches=cache.findAll({queryKey}).filter(q=>q.queryKey.length===queryKey.length);
      check(matches.length<=1);
      return matches[0];
    }
    function current(q:Query|undefined,ttl?:number,compareRows=false) {
      check(q);
      const s=q.state;
      check(s.status==='success' && s.isInvalidated===false && s.fetchStatus==='idle' &&
        counter(s.dataUpdatedAt) && s.dataUpdatedAt>0 && s.dataUpdatedAt<=now &&
        (!ttl || now-s.dataUpdatedAt<=ttl) && counter(s.dataUpdateCount));
      if(compareRows)stamp.push(q);
      else stamp.push(q,s.dataUpdateCount,s.dataUpdatedAt);
      return s.data;
    }
    issue='account';
    const login=exact('vscode','account-info');
    check(login && login.getObserversCount()>0);
    const {accountId,userId,authenticatedUserId,hasChatGptToken}=record(current(login));
    check(id(accountId) && id(userId) && id(authenticatedUserId) && hasChatGptToken===true);
    for (const {queryKey:key} of [...activity,...indexes]) {
      check(key[1]===accountId && key[2]===userId && id(key[3]));
      opened.add(key[3]);
    }
    if(unmounted && !opened.size){
      for(const {queryKey:key} of cached){
        if(key[1]===accountId && key[2]===userId && id(key[3]))opened.add(key[3]);
      }
      if(!opened.size)return {stamp:[]};
    }
    stamp.push(accountId,userId,authenticatedUserId);
    const members=(key:string,kind?:string)=>{
      const found:Member[]=[];
      for(const [family,map] of bindings) {
        if(family.scope!==app.token || kind && family.kind!==kind) continue;
        const entry=map.get(key);
        if(entry)found.push(entry);
      }
      return found;
    };
    function retain(entry:Member|undefined) {
      check(entry && counter(entry.value.revision) && entry.value.subs && entry.disposal &&
        counter(entry.disposal.retainCount) && entry.disposal.retainCount>0 && entry.disposal.signal.last===false);
      stamp.push(entry,entry.value.revision);
      return record(entry.value.last);
    }
    const subscriptions=(dot:string)=>members(dot,'readable-family').filter(m=>{
      const v=m.value.last as RecordValue|undefined;
      return typeof v?.refresh==='function' && typeof v?.cancel==='function';
    });
    // Only unfiltered owner lists or the two work filters can attest to
    // coverage. Search, previews, viewer and hide-scheduled queries cannot.
    function coverage(key:unknown[]){
      const tail=key.slice(5);
      const filters=tail.filter(Array.isArray);
      if(tail.some(x=>!Array.isArray(x) && x!=='status' && x!=='owner') ||
          filters.length>1 || filters.some(f=>f.some(x=>!['needs_attention','in_progress','completed'].includes(x))))return;
      const selected=filters[0];
      return {progress:!selected?.length || selected.includes('in_progress'),
        attention:!selected?.length || selected.includes('needs_attention')};
    }
    // Poll at ten seconds. Allow five more seconds for the enclosing sample
    // to finish its checks. A handover always forces a new read.
    const pollMs=10000;
    const verifiedRead=(q:Query)=>verified?.get(q)===q.state.dataUpdateCount &&
      now-q.state.dataUpdatedAt<=pollMs+5000;
    // A full profile query has already exhausted the cursor. The short
    // first-page query is sufficient only with an explicit end of listing.
    issue='profiles';
    const all=exact('cloud-aeon-profiles',accountId,userId);
    const first=exact('cloud-aeon-profiles',accountId,userId,'first-page');
    const ttl=300000;
    // A visible panel can stay mounted past the native stale time without
    // refetching. Keep the age limits. Never fetch conversations, search
    // results, unobserved queries, or another account's keys.
    if(refresh){
      const reads=new Set<Query>();
      const polled=new Set<Query>();
      function schedule(q:Query|undefined,limit=ttl){
        if(!q?.isActive()||!q.fetch)return;
        const s=q.state;
        if(s.status==='success' && s.isInvalidated===false && s.fetchStatus==='idle' &&
          counter(s.dataUpdatedAt) && s.dataUpdatedAt>0 && s.dataUpdatedAt<=now &&
          (polled.has(q) || now-s.dataUpdatedAt>limit))reads.add(q);
      }
      function poll(q:Query){
        if(confirm || !verifiedRead(q) || now-q.state.dataUpdatedAt>=pollMs){
          verified?.delete(q);
          polled.add(q);
          schedule(q);
        }
      }
      if(all)schedule(all);
      else schedule(first,60000);
      for(const dot of opened){
        const links=exact('cloud-aeon-attached-threads',accountId,userId,dot);
        if(hidden && links)poll(links);
        else schedule(links);
      }
      for(const q of activity){
        const k=q.queryKey;
        if(k[4]==='topics' && id(k[3])){
          const covers=coverage(k);
          if(covers && (covers.progress || covers.attention) && !subscriptions(k[3]).length){
            // A preload has no push subscription. Demand a successful native
            // read in this observer before accepting even a recent empty page.
            poll(q);
          }else if(covers)schedule(q);
        }
        if(k.length===8 && k[4]==='items' && k[6]==='automation' && id(k[5]) && id(k[7])){
          schedule(q);
        }
      }
      check(reads.size<=12);
      for(const q of reads){
        const before=q.state.dataUpdateCount;
        refresh.push(q.fetch!().then(()=>{
          if(polled.has(q) && q.state.dataUpdateCount===before+1 && q.state.dataUpdatedAt>=now)
            verified?.set(q,q.state.dataUpdateCount);
        }));
      }
    }
    const profiles=all?current(all,ttl):(()=>{
      const page=record(current(first,60000));
      check(page.cursor===null);
      return page.items;
    })();
    check(Array.isArray(profiles) && profiles.length && profiles.length<=128);
    issue='messages';
    const account=members(JSON.stringify([accountId,userId])).map(m=>m.value)
      .filter(v=>v.elicitations instanceof Map && v.calls instanceof Map && v.threadAttachments instanceof Map);
    check(account.length===1);
    const messaging=account[0]!;
    check(record(messaging.signal).aborted===false);
    stamp.push(messaging);
    for(const item of (messaging.elicitations as Map<unknown,RecordValue>).values()){
      if(item.status==='pending')busy=true;
      else check(isOneOf(item.status,'completed','resolved','declined','cancelled','expired','accepted','dismissed'));
    }
    for(const item of (messaging.calls as Map<unknown,RecordValue>).values())if(item.summarizing)busy=true;
    // The account-wide creation signal can precede both the lazy room
    // selector and a durable id for the new thread.
    if(app.signalBindings instanceof Map)for(const [key,signal] of app.signalBindings){
      if(key.scope!==app.token||key.cache!=='signal')continue;
      const value=signal.last as RecordValue|undefined;
      if(value?.accountId!==accountId||value.userId!==userId||!Array.isArray(value.tasks))continue;
      stamp.push(signal,signal.revision);
      if(value.tasks.length)busy=true;
    }
    const roomStates=bindings.get(record(messaging.data).room$ as Family);
    check(roomStates);
    for(const item of roomStates.values()){
      const deliveries=record(item.value.last).deliveries;
      check(deliveries instanceof Map);
      for(const delivery of deliveries.values()){
        if(delivery.state==='pending')busy=true;
        else check(['sent','failed','delivered','confirmed'].includes(delivery.state));
      }
      stamp.push(item,item.value.revision);
    }
    const seen=new Set<string>(),rooms=new Set<string>();
    // Run history is optional in Dot. When the desktop has it, a queued
    // or overlapping invocation vetoes the scheduled-topic exception.
    function conflictingRun(auto:string){
      const unfinished=(run:unknown)=>!isOneOf(record(run).status,'completed','no_update','verified_quiet');
      for(const q of cache.findAll({queryKey:['cloud-automations']})){
        const [,kind,account,owner,user,key]=q.queryKey;
        if(account!==accountId)continue;
        if(kind==='accepted-run' && owner===auto && q.state.data===true)return true;
        if(kind==='page-latest-run' && owner===userId && key===auto){
          const last=record(record(current(q)).result).last_run;
          if(last!=null && unfinished(last))return true;
        }
        if(owner!==auto || user!==userId)continue;
        if(kind==='run-result'){
          const last=record(current(q)).last_run;
          if(last!=null && unfinished(last))return true;
        }
        if(kind==='runs'||kind==='recent-runs'){
          const data=record(current(q)),pages=kind==='runs'?data.pages:[data];
          check(Array.isArray(pages));
          for(const page of pages){
            check(Array.isArray(page.runs));
            if(page.runs.some(unfinished))return true;
          }
        }
      }
      return false;
    }
    // A repeating topic can remain in_progress between runs. Its active
    // detail must prove the same version and a complete, finished item list.
    // A future timestamp alone says nothing about an overlapping run.
    function betweenRuns(row:RecordValue,dot:string,root:string){
      const auto=row.automation_id;
      if(!id(auto)||!id(row.id)||!isOneOf(row.timing_mode,'exact_schedule','flexible_schedule'))return false;
      const time=(v:unknown)=>typeof v==='string'?Date.parse(v):NaN;
      const version=time(row.last_meaningful_update_time);
      const matches=(item:RecordValue)=>item.id===row.id && item.status==='in_progress' &&
        item.is_shimmering===false && (item.optimistic==null || item.optimistic===false) &&
        item.automation_id===auto && Array.isArray(item.automation_ids) &&
        item.automation_ids.length===1 && item.automation_ids[0]===auto &&
        item.timing_mode===row.timing_mode && item.scheduled_next_run_at===row.scheduled_next_run_at &&
        item.last_meaningful_update_time===row.last_meaningful_update_time;
      if(!matches(row) || !(time(row.scheduled_next_run_at)>now && version>0 && version<=now))return false;
      const q=exact('dot-activity',accountId,userId,dot,'items',row.id,'automation',auto);
      if(!q?.isActive())return false;
      const {pages,pageParams}=record(current(q,ttl));
      if(!Array.isArray(pages)||pages.length!==1||!Array.isArray(pageParams)||
          pageParams.length!==1||pageParams[0]!==null)return false;
      const page=record(pages[0]);
      if(page.next_cursor!==null||page.refreshFailed||!matches(record(page.topic))||
          !Array.isArray(page.data)||!page.data.length)return false;
      const ids=new Set<string>();
      for(const raw of page.data){
        const item=record(raw),end=time(item.completed_at);
        if(!id(item.id)||ids.has(item.id)||item.status!=='complete'||!(end>0 && end<=version)||
            item.is_shimmering||item.optimistic)return false;
        ids.add(item.id);
      }
      const links=exact('cloud-aeon-attached-threads',accountId,userId,dot);
      if(!links?.isActive())return false;
      const attached=current(links,ttl);
      if(!Array.isArray(attached)||attached.length!==1||attached[0]?.thread_id!==root)return false;
      if(conflictingRun(auto))return false;
      stamp.push(auto,row.id,row.scheduled_next_run_at,version);
      return true;
    }
    function status(row:RecordValue,dot:string,root:string){
      check((row.is_shimmering==null || typeof row.is_shimmering==='boolean') &&
        (row.optimistic==null || typeof row.optimistic==='boolean'));
      // The native status filter groups failed topics under needs_attention.
      if(row.status==='in_progress' && betweenRuns(row,dot,root))return false;
      if (row.is_shimmering===true || row.optimistic===true ||
          isOneOf(row.status,'needs_attention','failed','blocked','in_progress','active')) {
        topicBusy=busy=true;
        return true;
      }
      check(isOneOf(row.status,'complete','inactive'));
      return false;
    }
    // A retained room can outlive its activity panel. Keep its live checks,
    // and independently verify the attached index and every cloud thread.
    function background(dot:string,root:string,live:Set<string>,complete:boolean){
      issue='child';
      const index=exact('cloud-aeon-attached-threads',accountId,userId,dot);
      check(index && index.isActive());
      // A hidden window needs independent, recent evidence from its active
      // index. Compare membership, not fetch timestamps, over the quiet period.
      if(hidden)check(verifiedRead(index));
      const linked=current(index,ttl,hidden);
      check(Array.isArray(linked) && linked.some(item=>item?.thread_id===root));
      const ids=new Set<string>();
      for(const item of linked){
        check(id(item?.thread_id) && !ids.has(item.thread_id));
        ids.add(item.thread_id);
      }
      for(const thread of live)ids.add(thread);
      for(const thread of ids){
        check(!backgroundThreads.has(thread));
        backgroundThreads.add(thread);
      }
      if(complete)return;
      // Inactive queries can veto idle, never establish it. Do not wake a
      // retired observer or inspect the contents of conversations.
      backgroundOnly=true;
      issue='topics';
      for(const q of cached){
        const [,account,user,owner,kind]=q.queryKey;
        if(account!==accountId || user!==userId || owner!==dot || q.isActive() ||
            (kind!=='topics' && kind!=='topic') || !q.state.data)continue;
        stamp.push(q,q.state.dataUpdateCount);
        const data=record(q.state.data);
        if(kind==='topic'){status(data,dot,root);continue;}
        check(Array.isArray(data.pages));
        for(const page of data.pages){
          check(Array.isArray(page.data));
          for(const row of page.data)status(record(row),dot,root);
        }
      }
    }
    function topics(dot:string,root:string,threads:Set<string>) {
      let progress=false,attention=false,freshWork=false,hasList=false;
      let checkedProgress=false,checkedAttention=false;
      const source=subscriptions(dot);
      for(const q of activity) {
        const key=q.queryKey;
        if(key[3]!==dot)continue;
        if(key[4]==='topic') {status(record(current(q)),dot,root);continue;}
        if(key[4]!=='topics')continue;
        // A latest-only preview is not an open task list. Its positive
        // signals still veto idle; it cannot cover the rest of the room.
        if(key.length!==6 || key[5]!=='latest')hasList=true;
        const covers=coverage(key);
        // Polling a non-live query increments its update count even if no
        // work changed. Compare task identity and status across those reads.
        const polled=!source.length && verifiedRead(q);
        const {pages,pageParams}=record(current(q,ttl,polled));
        check(Array.isArray(pages) && pages.length && pages.length<=128 && Array.isArray(pageParams)
          && pages.length===pageParams.length);
        let next:unknown=null;
        const seenPages=new Set<unknown>(),ids=new Set<string>();
        for(let i=0;i<pages.length;i++){
          check(!seenPages.has(next) && pageParams[i]===next && (i===0 || id(next)));
          seenPages.add(next);
          const page=record(pages[i]);
          check(!page.refreshFailed && Array.isArray(page.data));
          if(polled)stamp.push(next,page.data.length);
          for(const row of page.data){
            check(id(row.id) && !ids.has(row.id));
            ids.add(row.id);
            if(polled)stamp.push(row.id,row.status,row.is_shimmering,row.optimistic,row.last_meaningful_update_time);
            if(status(row,dot,root) && now-q.state.dataUpdatedAt<=60000)freshWork=true;
          }
          next=page.next_cursor;
        }
        if(next!==null || !covers) continue;
        progress ||= covers.progress;
        attention ||= covers.attention;
        if(polled){
          checkedProgress ||= covers.progress;
          checkedAttention ||= covers.attention;
        }
      }
      const overlays=members(JSON.stringify({accountId,tboId:dot,userId}),'signal-family')
        .filter(m=>m.value.last instanceof Map);
      if(!hasList){
        check(overlays.length<=1 && source.length<=1);
        if(source.length)retain(source[0]);
        for(const m of overlays){
          stamp.push(m,m.value.revision);
          if((m.value.last as Map<unknown,unknown>).size)busy=true;
        }
        background(dot,root,threads,false);
        return;
      }
      check(overlays.length===1 || (!overlays.length && !source.length));
      if(overlays[0]){
        check((overlays[0].value.last as Map<unknown,unknown>).size===0);
        stamp.push(overlays[0],overlays[0].value.revision);
      }
      check(progress && attention);
      issue='subscription';
      if(!source.length){
        if(freshWork)return;
        check(checkedProgress && checkedAttention);
        background(dot,root,threads,true);
        return;
      }
      check(source.length===1);
      retain(source[0]);
    }
    for(const raw of profiles) {
      issue='profiles';
      const profile=record(raw);
      const dot=profile.id,root=profile.active_root_thread_id;
      check(id(dot) && !seen.has(dot) && profile.status==='active' && id(root) && !profile.is_paused);
      const detail=exact('cloud-aeon',accountId,userId,dot);
      if(detail?.isActive()){
        const currentProfile=record(current(detail));
        check(currentProfile.id===dot && currentProfile.status==='active' && !currentProfile.is_paused &&
          currentProfile.active_root_thread_id===root && currentProfile.messaging_room_id===profile.messaging_room_id);
      }
      seen.add(dot);
      issue='room';
      const shared=profile.scope==='shared' || profile.is_managed_dot || profile.service_account_account_user_id!=null;
      const room=shared?current(exact('orbit-shared-dot-dm',accountId,userId,dot)):profile.messaging_room_id;
      check(id(room) && !rooms.has(room) && roomStates.has(room));
      rooms.add(room);
      stamp.push(dot,room,root);
      // The native creating-task family is lazy. It can be populated before
      // a task has a durable thread id and before it appears in loaded/list.
      for (const m of members(JSON.stringify({dotId:dot,projectId:null,roomId:room}),'readable-family')){
        if(!Array.isArray(m.value.last))continue;
        stamp.push(m,m.value.revision);
        if(m.value.last.length)busy=true;
      }
      const streams=members(room,'readable-family').filter(m=>
        (m.value.last as RecordValue|undefined)?.type==='calpico-room-live-state');
      if((ordinary || unmounted) && !streams.length){
        issue='topics';
        topics(dot,root,new Set());
        continue;
      }
      check(streams.length===1 && streams[0]?.cacheKey===room);
      const live=retain(streams[0]);
      check(live.version===1 && live.room_id===room && id(live.subscription_id) && counter(live.revision) &&
        (live.is_throttled==null || live.is_throttled===false) && Array.isArray(live.threads) && live.threads.length);
      stamp.push(live.subscription_id,live.revision);
      if(live.inline_activity!=null)busy=true;
      const threads=new Set<string>();
      for(const item of live.threads){
        check(id(item.thread_id) && !threads.has(item.thread_id) && item.stream_state==='attached');
        threads.add(item.thread_id);
        const activityType=item.activity_status?.status_type;
        if(item.is_active===true || item.turn_status==='in_progress' || item.computer_status==='using_computer' ||
          (typeof activityType==='string' && activityType.toLowerCase()!=='ready'))busy=true;
        else check(item.is_active===false && (item.turn_status==null && item.turn_id==null ||
          ['completed','failed','interrupted'].includes(item.turn_status)) &&
          (item.computer_status==null || item.computer_status==='stopped_using_computer') &&
          (item.activity_status==null || typeof activityType==='string'));
      }
      check(threads.has(root));
      issue='topics';
      topics(dot,root,threads);
    }
    issue='profiles';
    check([...opened].every(dot=>dot && seen.has(dot)));
    issue='child';
    for(const q of cache.findAll({queryKey:['aeon-created-thread-status']})){
      if(!q.isActive())continue;
      const child=record(current(q));
      if(child.outcomePending || child.turnStatus==='inProgress' || child.status==='inProgress' || child.status==='needsInput')busy=true;
      else check(isOneOf(child.status,'completed','failed','interrupted') &&
        (child.turnStatus==null || child.turnStatus===child.status));
    }
    if(backgroundThreads.size){
      // Thread evidence alone cannot clear a previously observed busy topic.
      stamp.push(...backgroundThreads,busy);
      return {stamp,background:{threads:[...backgroundThreads],busy},
        state:backgroundOnly && !topicBusy?undefined:busy?'busy':'idle'};
    }
    return {state:busy?'busy':'idle',stamp};
  } catch { return {state:'unknown',stamp,issue}; }
}
