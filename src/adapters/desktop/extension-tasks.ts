import type { TaskSample } from '../../contracts/enhancements.ts';

export type ExtensionTaskRow = Pick<TaskSample, 'source'|'state'|'observed'|'since'|'progress'|'started'|
  'ended'|'plan'|'parent'|'completeSignals'> & { thread: string; turn?: string;
    intervals?: {start:number; end:number}[]; ownerCheckedAt?: number };
export type ExtensionTaskBatch = {
  binding: string; member: string; epoch: string; at: number; rows: ExtensionTaskRow[]; localConnected?: boolean;
};

// Serialized into the main world. Keep raw ids, leases and host objects in this
// closure. Never access a message, command, arbitrary title or conversation turn.
export function observeExtensionTasks(salt: string, leaseMs: number) {
  type Data = Record<string, unknown>;
  type Query = { queryKey: unknown[]; getObserversCount(): number; isActive(): boolean;
    state: { status: string; data: unknown; isInvalidated?: boolean; dataUpdatedAt: number } };
  type Cache = { findAll(filter: {queryKey: unknown[]}): Query[];
    subscribe?(handler: (event: {query?: Query}) => void): () => void };
  type Lease = Disposable & {onRpcBroken?(handler: () => void): void};
  type Client = { hostId: string; directPortGeneration?: string; rpc: {
    getHostId(): Promise<string>;
    sendRequest(method: string, params: object): Promise<Data>;
    subscribe(opts: object): Promise<Lease> & Lease;
  } };
  type Entry = { value: { last?: Data; state$?: {last: string}; revision$?: {last: number};
    disconnectCount$?: {last: number}; revision?: number; subs?: unknown };
    disposal?: {retainCount: number; signal: {last: boolean}}; cacheKey?: string };
  type Scope = {token: object; familyBindings: Map<{kind: string; scope: object}, Map<string, Entry>>;
    queryClient?: {getQueryCache(): Cache} };
  type Fiber = { tag?: number; child?: Fiber; sibling?: Fiber; memoizedProps?: { value?: unknown } };
  type Host = {client: Client; generation?: string; revision?: number; connection: Entry['value']; sequence: number};
  type Context = { scope: Scope; cache: Cache; account: string; member: string; user?: string; local?: Host; dot?: Host };
  type State = TaskSample['state'];
  type Live = Omit<ExtensionTaskRow, 'thread'|'parent'> & {parentRef?: [string,string]; tools?: Map<string,{state:State; start:number}>;
    checkedAt?: number; events?: boolean; sequence?: number};
  const rows = new Map<string, Live>();
  const leases = new Set<Lease>();
  const digests = new Map<string,Promise<string>>();
  const durable = new Map<string,State>();
  let context: Context | undefined, unsubscribe: (() => void) | undefined;
  let stopped = false, subscribed = false, frozen = false, polling = false;
  let epoch = '', revision = 0, nextScan = 0;
  const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && !!value && value.length <= 512 && !/[\s\u0000-\u001f]/.test(value);
  const terminal = (state: unknown): state is 'completed'|'failed'|'interrupted' =>
    state === 'completed' || state === 'failed' || state === 'interrupted';
  function hash(input: string) {
    const cached = digests.get(input);
    if (cached) return cached;
    const bytes = new TextEncoder().encode(salt + ':' + input);
    const digest = crypto.subtle.digest('SHA-256', bytes).then(buffer =>
      Array.from(new Uint8Array(buffer), n => n.toString(16).padStart(2, '0')).join(''));
    if (digests.size >= 768) digests.clear();
    digests.set(input, digest);
    return digest;
  }
  function key(source: Live['source'], thread: string, turn?: string) {
    return hash(JSON.stringify(['task', source, thread, turn ?? null]));
  }
  function release(v: unknown) {
    try { (v as Partial<Disposable>)?.[Symbol.dispose]?.(); } catch { /* Retired handle. */ }
  }
  function clear() {
    context = undefined;
    epoch = '';
    subscribed = polling = false;
    nextScan = 0;
    rows.clear();
    durable.clear();
    digests.clear();
    try { unsubscribe?.(); } catch { /* Replaced provider. */ }
    unsubscribe = undefined;
    for (const lease of leases) release(lease);
    leases.clear();
  }
  function scope() {
    const root = window as Window & {__codexRoot?: {_internalRoot?: {current?: Fiber}}};
    const current = root.__codexRoot?._internalRoot?.current;
    if (!current || document.readyState !== 'complete') return;
    const queue = [current];
    let found: Scope | undefined;
    for (let i = 0; i < queue.length && i < 128; i++) {
      const node = queue[i]!;
      if (node.sibling) queue.push(node.sibling);
      if (node.tag === 5) continue;
      const chain = node.memoizedProps?.value;
      if (chain instanceof Map) for (const value of chain.values()) {
        if (value?.token?.__scopeBrand !== 'AppScope' || !(value.familyBindings instanceof Map)) continue;
        if (found && found !== value) return;
        found = value;
      }
      if (node.child) queue.push(node.child);
    }
    return found;
  }
  function host(app: Scope, name: string): Host | undefined {
    let client: Client | undefined, connection: Entry['value'] | undefined, revision: number | undefined;
    for (const [family, map] of app.familyBindings) {
      if (family.scope !== app.token || !(map instanceof Map)) continue;
      const signal = map.get(name)?.value;
      if (!signal) continue;
      if (signal.state$ && signal.revision$ && signal.disconnectCount$) {
        if (connection) return;
        connection = signal;
      }
      if (family.kind !== 'signal-family' || signal.last?.status !== 'ready') continue;
      const candidate = signal.last.client as Client | undefined;
      if (candidate?.hostId !== name || !candidate.rpc) continue;
      if (client) return;
      client = candidate;
      revision = signal.revision;
    }
    const sequence = connection?.revision$?.last;
    if (!client || !connection || connection.state$?.last !== 'connected' ||
        typeof sequence !== 'number' || !Number.isSafeInteger(sequence)) return;
    return {client, connection, sequence, revision, generation: client.directPortGeneration};
  }
  function exact(cache: Cache, ...queryKey: unknown[]) {
    const matches = cache.findAll({queryKey}).filter(q => q.queryKey.length === queryKey.length &&
      queryKey.every((part, i) => part === q.queryKey[i]));
    if (matches.length !== 1) return;
    const q = matches[0]!;
    return q.state.status === 'success' && q.state.isInvalidated === false ? q : undefined;
  }
  function discover(): Context | undefined {
    if (stopped || frozen || !salt) return;
    const app = scope(), cache = app?.queryClient?.getQueryCache();
    if (!app || !cache) return;
    const q = exact(cache,'vscode','account-info');
    const login = q && q.getObserversCount() > 0 ? object(q.state.data) : undefined;
    if (login?.hasChatGptToken !== true || !valid(login.accountId) || !valid(login.authenticatedUserId)) return;
    return {scope:app, cache, account:login.accountId, member:login.authenticatedUserId,
      user:valid(login.userId) ? login.userId : undefined, local:host(app,'local'), dot:host(app,'durable')};
  }
  function matches(a: Context, b?: Context) {
    const same = (x?: Host,y?: Host) => x?.client === y?.client && x?.generation === y?.generation &&
      x?.connection === y?.connection && x?.sequence === y?.sequence && x?.revision === y?.revision;
    return b && a.scope === b.scope && a.cache === b.cache && a.account === b.account && a.member === b.member &&
      a.user === b.user && same(a.local,b.local) && same(a.dot,b.dot);
  }
  function status(value: unknown): State {
    const s = object(value);
    if (s?.type !== 'active') return 'unknown';
    const flags = s.activeFlags ?? [];
    if (!Array.isArray(flags) || flags.some(f => f !== 'waitingOnApproval' && f !== 'waitingOnUserInput')) return 'unknown';
    if (flags.includes('waitingOnApproval')) return 'approval';
    return flags.includes('waitingOnUserInput') ? 'input' : 'running';
  }
  function change(row: Live, state: State, now: number) {
    if (state === 'running' && row.tools?.size) state = [...row.tools.values()].some(t => t.state === 'child') ? 'child' : 'tool';
    if (row.state !== state) row.since = now;
    row.state = state;
    row.observed = now;
    row.sequence = ++revision;
  }
  function active(thread: string, turn?: string) {
    const previous = rows.get(thread);
    if (previous && (!turn || turn === previous.turn)) return previous;
    if (rows.size >= 128 && !previous) return;
    const now = Date.now();
    // thread/read verifies the owner of this thread within the current connection.
    // A turn event can supply the missing turn id between two snapshots. Keep
    // that fresh account check only, never the previous turn's activity.
    const checkedAt = previous && !terminal(previous.state) && previous.checkedAt !== undefined &&
      previous.checkedAt <= now && now - previous.checkedAt <= 20_000 ? previous.checkedAt : undefined;
    const row: Live = {source:'local', turn, state:'unknown', observed:now, completeSignals:false, checkedAt,
      ownerCheckedAt: checkedAt === undefined ? undefined : previous?.ownerCheckedAt};
    rows.set(thread,row);
    return row;
  }
  function applyStatus(thread: string, raw: unknown, checked = false) {
    const old = rows.get(thread);
    if (object(raw)?.type !== 'active') {
      if (old && !terminal(old.state)) rows.delete(thread);
      return;
    }
    if (old && terminal(old.state)) rows.delete(thread);
    const row = active(thread);
    if (!row) return;
    if (checked) row.checkedAt = Date.now();
    change(row,status(raw),Date.now());
  }
  function notification(value: unknown) {
    const msg = object(value), p = object(msg?.params);
    if (!p || !valid(p.threadId)) return;
    const id = p.threadId, method = msg!.method;
    if (method === 'thread/closed') { rows.delete(id); return; }
    if (method === 'thread/status/changed') { applyStatus(id,p.status); return; }
    const turn = object(p.turn);
    const now = Date.now();
    if (method === 'turn/started' && valid(turn?.id)) {
      const previous = rows.get(id);
      if (previous?.started !== undefined && typeof turn.startedAtMs === 'number' &&
          turn.startedAtMs < previous.started) return;
      const row = active(id,turn.id);
      if (!row || terminal(row.state) || row.events) return;
      row.events = true;
      row.progress = now;
      if (typeof turn.startedAtMs === 'number' && Number.isSafeInteger(turn.startedAtMs) &&
          turn.startedAtMs > 0 && turn.startedAtMs <= now) row.started = turn.startedAtMs;
      change(row,'running',now);
      nextScan = Math.min(nextScan,now + 5000);
      return;
    }
    const row = rows.get(id);
    if (!row || !row.turn || terminal(row.state)) return;
    if (method === 'turn/completed') {
      if (turn?.id !== row.turn || !terminal(turn.status)) return;
      row.ended = now;
      change(row,turn.status,now);
      return;
    }
    if (p.turnId !== row.turn) return;
    if (method === 'turn/plan/updated' && Array.isArray(p.plan) && p.plan.length > 0 && p.plan.length <= 256 &&
        p.plan.every(step => ['pending','inProgress','completed'].includes(step?.status))) {
      const done = p.plan.filter(step => step.status === 'completed').length;
      if (done !== row.plan?.done || p.plan.length !== row.plan.total) row.progress = now;
      row.plan = {done,total:p.plan.length};
    } else if (method === 'item/agentMessage/delta') {
      // Do not inspect or retain the delta itself.
      row.progress = now;
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = object(p.item);
      if (!item || !valid(item.id)) return;
      if (['commandExecution','mcpToolCall','dynamicToolCall','collabAgentToolCall','fileChange','webSearch'].includes(String(item.type))) {
        row.tools ??= new Map();
        if (method === 'item/started') {
          if (row.tools.has(item.id)) return;
          if (row.tools.size >= 128) { row.events = false; return; }
          row.tools.set(item.id,{state:item.type === 'collabAgentToolCall' ? 'child' : 'tool', start:now});
        } else {
          const open = row.tools.get(item.id);
          if (!open) return;
          row.tools.delete(item.id);
          if (open.start <= now && (row.intervals?.length ?? 0) < 128)
            (row.intervals ??= []).push({start:open.start,end:now});
        }
        if (row.state !== 'approval' && row.state !== 'input') change(row,'running',now);
      }
      row.progress = now;
    } else return;
    row.observed = now;
    row.sequence = ++revision;
  }
  // Reads run outside the presentation path. No update observer, native query
  // invalidation, or includeTurns request is used to discover live work.
  async function scan(c: Context) {
    if (!c.local || polling || Date.now() < nextScan) return;
    const {rpc} = c.local.client;
    polling = true;
    nextScan = Date.now() + 20_000;
    const baseline = revision;
    const current = () => context === c && matches(c,discover());
    try {
      if (await rpc.getHostId() !== 'local' || !current()) return;
      const ids = new Set<string>(), seen = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = await rpc.sendRequest('thread/loaded/list',{cursor,limit:32});
        try {
          if (!current() || !Array.isArray(page.data) || page.data.length > 32) return;
          for (const id of page.data) {
            if (!valid(id) || ids.has(id)) return;
            ids.add(id);
          }
          if (page.nextCursor === null) break;
          if (!valid(page.nextCursor) || seen.has(page.nextCursor)) return;
          cursor = page.nextCursor;
          seen.add(cursor);
        } finally { release(page); }
      } while (seen.size < 4);
      const list = [...ids];
      for (let i = 0; i < list.length && current(); i += 4) {
        await Promise.all(list.slice(i, i+4).map(async id => {
          const result = await rpc.sendRequest('thread/read',{threadId:id, includeTurns:false});
          try {
            if (!current() || (rows.get(id)?.sequence ?? -1) > baseline) return;
            const t = object(result.thread);
            if (t?.id !== id) return;
            if ((t.creatorAccountId != null && t.creatorAccountId !== c.account) ||
                (t.creatorUserId != null && t.creatorUserId !== c.member)) { rows.delete(id); return; }
            if (object(t.status)?.type === 'active' && valid(t.activeTurnId)) active(id,t.activeTurnId);
            applyStatus(id,t.status,true);
            const row = rows.get(id);
            if (row && !terminal(row.state)) {
              // The loaded list alone says nothing about membership. Only an
              // exact creator pair can corroborate a thread with no open pane.
              row.ownerCheckedAt = t.creatorAccountId === c.account && t.creatorUserId === c.member
                ? row.checkedAt : undefined;
              const spawn = object(object(object(t.source)?.subAgent)?.thread_spawn);
              if (valid(spawn?.parent_thread_id) && valid(spawn.parent_turn_id) && spawn.parent_thread_id !== id)
                row.parentRef = [spawn.parent_thread_id,spawn.parent_turn_id];
            }
          } finally { release(result); }
        }));
      }
    } catch { /* Incomplete snapshots expire. Do not infer completion. */ }
    finally { if (context === c) polling = false; }
  }
  async function listen(c: Context) {
    if (!c.local) return;
    const rpc = c.local.client.rpc;
    const broken = () => { if (context === c) clear(); };
    try {
      if (await rpc.getHostId() !== 'local' || context !== c) return;
      const lease = rpc.subscribe({type:'notification', key:{hostId:'local'}, methods:[
        'thread/status/changed','thread/closed','turn/started','turn/completed','turn/plan/updated',
        'item/started','item/completed','item/agentMessage/delta',
      ], listener(value: unknown) {
        if (context !== c) return;
        try { notification(value); } catch { broken(); }
      }});
      leases.add(lease);
      lease.onRpcBroken?.(broken);
      const ready = await lease;
      if (context !== c) { release(ready); return; }
      leases.add(ready);
      ready.onRpcBroken?.(broken);
      subscribed = true;
    } catch {
      // A host without this subscription may still support bounded snapshots.
      if (context === c) subscribed = false;
    }
  }

  // The durable RPC does not implement thread/loaded/list. Subscribe to
  // primitive runtime statuses, and never expose a thread not linked by a
  // fresh, account-scoped attachment query below.
  async function listenDurable(c: Context) {
    const rpc = c.dot?.client.rpc;
    if (!rpc?.subscribe || !rpc.getHostId) return;
    const broken = () => { if (context === c) durable.clear(); };
    try {
      if (await rpc.getHostId() !== 'durable' || context !== c) return;
      const lease = rpc.subscribe({type:'host',key:{hostId:'durable'},field:'threadStatuses',listener(data:unknown) {
        if (context !== c) return;
        durable.clear();
        if (!Array.isArray(data) || data.length > 2048) return;
        const seen = new Set<string>();
        for (const item of data) {
          const id = item?.conversationId;
          if (!valid(id) || seen.has(id)) { durable.clear(); return; }
          seen.add(id);
          const current = status(item.threadRuntimeStatus);
          if (current !== 'unknown') durable.set(id,current);
        }
      }});
      leases.add(lease);
      lease.onRpcBroken?.(broken);
      const ready = await lease;
      if (context !== c) { release(ready); return; }
      leases.add(ready);
      ready.onRpcBroken?.(broken);
    } catch { broken(); }
  }

  function cloud(c: Context, now: number) {
    const found = new Map<string,Live>();
    if (!c.dot || !c.user || window.navigator?.onLine !== true) return found;
    const {cache,account,user,scope:app} = c;
    function fresh(q?: Query) {
      const at = q?.state.dataUpdatedAt;
      return !!q && q.isActive() && typeof at === 'number' && Number.isSafeInteger(at) && at <= now &&
        now - at < 60_000 && q.state.status === 'success' && q.state.isInvalidated === false;
    }
    const profiles = exact(cache,'cloud-aeon-profiles',account,user);
    const list = profiles?.state.data;
    if (!profiles || !profiles.isActive() || !Array.isArray(list) || list.length > 128) return found;
    const linked = new Set<string>();
    const ambiguous = new Set<string>();
    for (const profile of list) {
      if (!valid(profile?.id) || profile.status !== 'active' || profile.is_paused ||
          !valid(profile.active_root_thread_id)) continue;
      const index = exact(cache,'cloud-aeon-attached-threads',account,user,profile.id);
      if (fresh(index) && Array.isArray(index?.state.data) && index.state.data.length <= 128 &&
          index.state.data.some(link => link?.thread_id === profile.active_root_thread_id)) {
        for (const link of index.state.data) if (valid(link?.thread_id)) linked.add(link.thread_id);
      }
      // Shared Dot rooms require a separate authenticated DM mapping.
      if (document.hidden || profile.scope !== 'personal' || profile.is_managed_dot ||
          profile.service_account_account_user_id != null || !valid(profile.messaging_room_id)) continue;
      const room = profile.messaging_room_id;
      for (const [family,map] of app.familyBindings) {
        if (family.scope !== app.token || family.kind !== 'readable-family') continue;
        const entry = map.get(room);
        const live = entry?.value.last;
        if (!entry || entry.cacheKey !== room || !entry.disposal || entry.disposal.retainCount <= 0 ||
            entry.disposal.signal.last !== false || !entry.value.subs ||
            live?.type !== 'calpico-room-live-state' || live.version !== 1 || live.room_id !== room ||
            !valid(live.subscription_id) || live.is_throttled || !Array.isArray(live.threads) ||
            live.threads.length > 128 || !live.threads.some(t => t?.thread_id === profile.active_root_thread_id)) continue;
        for (const item of live.threads) {
          const id = item?.thread_id;
          if (!valid(id) || item.stream_state !== 'attached') continue;
          if (found.has(id)) { ambiguous.add(id); continue; }
          linked.add(id);
          const turn = valid(item.turn_id) ? item.turn_id : undefined;
          const active = item.is_active === true || item.turn_status === 'in_progress';
          const state: State = terminal(item.turn_status) ? active ? 'unknown' : item.turn_status :
            item.computer_status === 'using_computer' ? 'tool' : active ? 'running' : 'unknown';
          if (!turn && !active) continue;
          found.set(id,{source:'dot', state, turn, observed:now, completeSignals:false});
        }
      }
    }
    // No owner is embedded in the child query key. Only join a currently
    // linked durable child of this exact account. Never infer a parent turn.
    for (const id of linked) {
      const runtime = durable.get(id);
      const visible = found.get(id);
      if (runtime && !visible)
        found.set(id,{source:'dot',state:runtime,observed:now,completeSignals:false});
      else if (visible && runtime && visible.state === 'running' && (runtime === 'approval' || runtime === 'input')) {
        visible.state = runtime;
        visible.completeSignals = !!visible.turn;
      }
      const q = exact(cache,'aeon-created-thread-status','durable',id);
      if (!fresh(q)) continue;
      const child = object(q!.state.data);
      if (!child) continue;
      const state: State = child.status === 'needsInput' ? 'input' :
        child.status === 'inProgress' || child.turnStatus === 'inProgress' ? 'running' :
        !child.outcomePending && terminal(child.status) ? child.status : 'unknown';
      const old = found.get(id);
      if (old && old.state !== 'running' && old.state !== state) { ambiguous.add(id); continue; }
      found.set(id,{source:'dot',state,turn:old?.turn,observed:q!.state.dataUpdatedAt,completeSignals:false});
    }
    for (const id of ambiguous) found.delete(id);
    return found;
  }

  async function project(id: string,row: Live): Promise<ExtensionTaskRow> {
    const {source,state,turn,observed,started,ended,since,progress,plan,parentRef,ownerCheckedAt} = row;
    // Snapshot all mutable fields before awaiting the per-window digests.
    const intervals = row.intervals?.slice();
    const completeSignals = !!(subscribed && row.checkedAt !== undefined && observed >= row.checkedAt &&
      observed - row.checkedAt <= 60_000 && source === 'local' &&
      (state === 'approval' || state === 'input' || (row.events && state === 'running')));
    const [thread,run,parent] = await Promise.all([key(source,id),turn && key(source,id,turn),
      parentRef && key(source,...parentRef)]);
    return {thread,source,state,observed,turn:run,parent,started,ended,since,progress,plan,intervals,completeSignals,ownerCheckedAt};
  }
  let timer = window.setTimeout(dispose,leaseMs);
  function visibility(e: Event) {
    if (e.type === 'freeze' || e.type === 'resume') frozen = e.type === 'freeze';
    clear();
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('pagehide',dispose);
    window.removeEventListener('offline',visibility);
    document.removeEventListener('freeze',visibility);
    document.removeEventListener('resume',visibility);
    clear();
  }
  window.addEventListener('pagehide',dispose);
  window.addEventListener('offline',visibility);
  document.addEventListener('freeze',visibility);
  document.addEventListener('resume',visibility);
  async function read(): Promise<ExtensionTaskBatch|null> {
    if (stopped) return null;
    window.clearTimeout(timer);
    timer = window.setTimeout(dispose,leaseMs);
    try {
      const current = discover();
      if (!current) { clear(); return null; }
      if (!context || !matches(context,current)) {
        clear();
        context = current;
        epoch = crypto.randomUUID();
        unsubscribe = current.cache.subscribe?.(e => {
          try {
            const key = e.query?.queryKey;
            if (context === current && key?.[0] === 'vscode' && key[1] === 'account-info' &&
                !matches(current,discover())) clear();
          } catch { if (context === current) clear(); }
        });
        void listen(current);
        void listenDurable(current);
      }
      const c = context;
      void scan(c);
      const at = Date.now();
      const jobs: Promise<ExtensionTaskRow>[] = [];
      for (const [id,row] of rows) {
        if (row.observed > at || at - row.observed > (terminal(row.state) ? 600_000 : 60_000)) rows.delete(id);
        else jobs.push(project(id,row));
      }
      for (const [id,row] of cloud(c,at)) {
        if (jobs.length >= 256) break;
        jobs.push(project(id,row));
      }
      const [binding, member, samples] = await Promise.all([hash(c.account),hash(JSON.stringify(['member',c.member])),Promise.all(jobs)]);
      if (context !== c || !matches(c,discover())) return null;
      return {binding,member,rows:samples,at,epoch,localConnected:!!c.local};
    } catch { clear(); return null; }
  }
  return {read, dispose, get disposed() { return stopped; }};
}
