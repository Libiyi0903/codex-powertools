import type { DesktopQuota } from './quota.ts';

// Only this small adapter runs in the app's main world. The host holds its
// handle in the existing per-page CDP session. No client, token, account ID
// or data payload is put on window, in events or in the DOM.
export type CachedUsage = DesktopQuota & { member: string; checkedAt: number };
export type CacheWait = 'empty' | 'inactive' | 'ambiguous' | 'mismatch' | 'pending' | 'error' | 'invalidated' | 'window';

export function observeUsageCache(salt: string, leaseMs: number) {
  type Period = { limit_window_seconds: number; used_percent: number; reset_at: number };
  type Query = {
    queryKey: unknown[]; getObserversCount(): number;
    state: { status: string; dataUpdatedAt: number; isInvalidated?: boolean; data?: {
      user_id?: string; account_id?: string;
      rate_limit?: { primary_window?: Period | null; secondary_window?: Period | null };
    } };
  };
  type Cache = {
    findAll(filter: { queryKey: string[] }): Query[];
    find?(filter: { queryKey: string[]; exact: true }): {
      getObserversCount(): number;
      state: { status: string; isInvalidated?: boolean; data?: {
        authenticatedUserId?: string; accountId?: string; hasChatGptToken?: boolean;
      } };
    } | undefined;
    subscribe(handler: (event: { type: string; query: Query }) => void): () => void;
  };
  type Client = { getQueryCache?: () => Cache };
  type Fiber = { child?: Fiber; sibling?: Fiber; tag?: number;
    memoizedProps?: { client?: Client; value?: Client; queryClient?: Client } };
  const root = window as Window & { __codexRoot?: { _internalRoot?: { current?: Fiber } } };
  const name = 'rate-limit-status';
  // The provider is above the app shell, independent of the sidebar. Read
  // only provider slots in the current tree, never the alternate or messages.
  function findCache() {
    const current = root.__codexRoot?._internalRoot?.current;
    if (!current) return;
    const queue = [current];
    for (let i = 0; i < queue.length && i < 128; i++) {
      const node = queue[i]!;
      if (node.sibling) queue.push(node.sibling);
      if (node.tag === 5) continue; // Stop at host elements.
      const props = node.memoizedProps;
      for (const client of [props?.client, props?.value, props?.queryClient]) {
        if (typeof client?.getQueryCache !== 'function') continue;
        const value = client.getQueryCache();
        if (typeof value?.subscribe === 'function' && typeof value.findAll === 'function') return value;
      }
      if (node.child) queue.push(node.child);
    }
  }
  const scoped = (q: Query) => Array.isArray(q?.queryKey) && q.queryKey.length === 3 &&
    q.queryKey[0] === name && q.queryKey[1] !== 'image-generation';
  const accountKey = ['vscode', 'account-info'];
  const accountEvent = (q: Query) => Array.isArray(q?.queryKey) && q.queryKey.length === 2 &&
    q.queryKey[0] === accountKey[0] && q.queryKey[1] === accountKey[1];
  const valid = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512;
  async function hash(value: string) {
    const data = new TextEncoder().encode(salt + ':' + value);
    const bytes = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  }
  function period(p?: Period | null) {
    if (!p || (p.limit_window_seconds !== 18000 && p.limit_window_seconds !== 604800) ||
        !Number.isFinite(p.used_percent) || p.used_percent < 0 || p.used_percent > 100 ||
        !Number.isSafeInteger(p.reset_at) || p.reset_at <= 0 || p.reset_at >= 100_000_000_000) return;
    return { windowDurationMins: p.limit_window_seconds / 60, usedPercent: p.used_percent, resetsAt: p.reset_at };
  }

  let cache: Cache | undefined, unsubscribe: (() => void) | undefined;
  let version = 0, stopped = false, discoverAt = 0;
  let last: CachedUsage | null = null, dirty = true;
  let owner: Pick<CachedUsage, 'binding' | 'member'> | undefined;
  let waiting: CacheWait | undefined;
  let timer: number;
  function invalidate() {
    version++;
    waiting = undefined;
    owner = undefined;
    last = null;
    dirty = true;
  }
  function disconnect() {
    invalidate();
    cache = undefined;
    try { unsubscribe?.(); } catch { /* A replaced provider may already be gone. */ }
    unsubscribe = undefined;
  }
  function dispose() {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener('pagehide', dispose);
    disconnect();
  }
  function renew() {
    window.clearTimeout(timer);
    timer = window.setTimeout(dispose, leaseMs);
  }
  function connect(now: number) {
    if (now < discoverAt) return;
    discoverAt = now + (cache ? 4000 : 1000);
    const found = findCache();
    if (found === cache) return;
    disconnect();
    if (!found) return;
    cache = found;
    unsubscribe = found.subscribe(event => {
      try {
        if (stopped || cache !== found || (!scoped(event.query) && !accountEvent(event.query)) ||
            !['updated', 'added', 'removed', 'observerAdded', 'observerRemoved'].includes(event.type)) return;
        invalidate();
        window.dispatchEvent(new Event('codex-powertools-usage-changed'));
      } catch { /* Never interrupt a native cache notification. */ }
    });
  }

  async function read(): Promise<CachedUsage | null> {
    if (stopped || !salt) return null;
    renew();
    try {
      connect(Date.now());
      if (!cache || !dirty) return last;
      const before = version;
      dirty = false;
      last = null;
      // Push can disable GET while its observer remains mounted. isActive()
      // tests GET eligibility, so use the observer count instead.
      const entries = cache.findAll({ queryKey: [name] }).filter(scoped);
      waiting = entries.length ? 'inactive' : 'empty';
      const live = entries.filter(q => q.getObserversCount() > 0);
      if (live.length > 1) { waiting = 'ambiguous'; return null; }
      // Account scope is independent of the sidebar and its balance. When
      // both observers are mounted they must identify the same member.
      const info = cache.find?.({ queryKey: accountKey, exact: true });
      const login = info && info.getObserversCount() > 0 ? info.state : undefined;
      if (login && (login.status !== 'success' || login.isInvalidated || login.data?.hasChatGptToken !== true)) return null;
      const user = login ? login.data?.authenticatedUserId : live[0]?.queryKey[1];
      const account = login ? login.data?.accountId : live[0]?.queryKey[2];
      if (!valid(user) || !valid(account)) return null;
      const matches = (q: Query) => q.queryKey[1] === user && q.queryKey[2] === account;
      const query = live[0] ?? entries.find(matches);
      const data = query?.state.data;
      if ((query && !matches(query)) || (data && (data.user_id !== user || data.account_id !== account))) {
        waiting = 'mismatch';
        return null;
      }
      if (!login && !data) { waiting = 'pending'; return null; }
      const [binding, member] = await Promise.all([hash(account), hash(JSON.stringify(['member', user]))]);
      if (stopped || before !== version) return null;
      owner = { binding, member };
      if (!query || !data) return null;
      const { dataUpdatedAt: checkedAt, status, isInvalidated } = query.state;
      waiting = status === 'error' ? 'error' : isInvalidated ? 'invalidated' : 'pending';
      if (status !== 'success' || isInvalidated || !Number.isSafeInteger(checkedAt)) return null;
      waiting = 'window';
      const limits = data.rate_limit;
      const primary = period(limits?.primary_window), secondary = period(limits?.secondary_window);
      if ((!primary && !secondary) || (limits?.primary_window && !primary) ||
          (limits?.secondary_window && !secondary) || primary?.windowDurationMins === secondary?.windowDurationMins) return null;
      waiting = undefined;
      last = { binding, member, checkedAt, primary, secondary };
      return last;
    } catch {
      disconnect();
      return null;
    }
  }
  window.addEventListener('pagehide', dispose, { once: true });
  renew();
  return { read, dispose, get subscribed() { return !!unsubscribe; }, get owner() { return owner; },
    get waiting() { return waiting; } };
}
