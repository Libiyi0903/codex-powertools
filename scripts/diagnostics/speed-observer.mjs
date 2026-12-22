// Runs in Powertools' isolated world. Observe only the selected turn.
// No DOM writes, network operations, prototype patches or retained message text.
export function installSpeedProbe(thread, expires, key) {
  const page = globalThis;
  page[key]?.stop();
  const selector = '[data-content-search-turn-key]';
  const anchor = '[data-above-composer-conversation-id="' + thread + '"]';
  const root = document.querySelector(anchor)?.closest('[data-app-action-timeline-scroll]');
  const tail = root?.querySelectorAll('[data-turn-key]');
  const turnNode = tail?.[tail.length - 1];
  const turn = turnNode?.querySelector(selector)?.getAttribute('data-content-search-turn-key');
  if (!turn || !/^[a-f0-9-]{36}$/.test(turn)) return { state: 'no-turn' };
  const events = new Map(), dom = new Map(), previous = new WeakSet();
  const start = performance.now(), wall = Date.now();
  const stats = { notifications: 0, started: 0, completed: 0, chunks: 0, usage: 0, skipped: 0, existing: 0 };
  const now = () => Math.round((performance.now() - start) * 10) / 10;
  const int = x => Number.isSafeInteger(x) && x >= 0 ? x : null;
  const id = x => typeof x === 'string' && x.length > 0 && x.length <= 200;
  const markdown = '[data-markdown-text-style="assistant-message"]';
  const nodes = () => [...turnNode.querySelectorAll(markdown)].filter(node =>
    !node.closest('[contenteditable=true],[data-user-message-bubble]') &&
    node.closest(selector)?.getAttribute('data-content-search-turn-key') === turn);
  for (const node of nodes()) { previous.add(node); stats.existing++; }
  const seen = new WeakMap();
  let stopped = false, seq = 0;
  function current() {
    return Date.now() < expires && root.isConnected && turnNode.isConnected && root.querySelector(anchor) &&
      turnNode.querySelector(selector)?.getAttribute('data-content-search-turn-key') === turn;
  }
  function checkDom() {
    if (stopped || !current()) return stop();
    const time = now();
    if (time < 900 || document.hidden) { for (const node of nodes()) previous.add(node); return; }
    for (const node of nodes()) {
      if (previous.has(node)) continue;
      const ref = node.closest('[data-transcript-key]')?.getAttribute('data-transcript-key');
      if (!seen.has(node)) seen.set(node, '#' + ++seq);
      const token = id(ref) ? ref : seen.get(node);
      const length = node.textContent?.length ?? 0;
      if (!length || dom.size >= 32 && !dom.has(token)) continue;
      const sample = dom.get(token) ?? { first: time, initial: length, length: 0, changes: 0, smaller: false };
      if (sample.length === length) continue;
      sample.smaller ||= length < sample.length;
      sample.length = length;
      sample.changes++;
      sample.last = time;
      dom.set(token, sample);
    }
  }
  function receive(e) {
    if (stopped || e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (d?.hostId !== 'local' || d.isSnapshot === true) return;
    if (['codex-app-server-connection-changed','codex-app-server-fatal-error','codex-app-server-initialized'].includes(d.type)) return stop();
    if (d.type !== 'mcp-notification') return;
    if (['account/updated','account/login/completed','account/logout/completed'].includes(d.method)) return stop();
    const p = d.params;
    if (p?.threadId !== thread) return;
    if (d.method === 'turn/started' || d.method === 'thread/closed') return stop();
    if ((p.turnId ?? p.turn?.id) !== turn) return;
    if (!current()) return stop();
    if (Number.isFinite(d.receivedAtMs) && d.receivedAtMs < wall - 5) { stats.skipped++; return; }
    stats.notifications++;
    if (d.method === 'thread/tokenUsage/updated') stats.usage++;
    const delta = d.method === 'item/agentMessage/delta';
    const opening = d.method === 'item/started';
    if (!delta && (!(opening || d.method === 'item/completed') || p.item?.type !== 'agentMessage')) return;
    const item = delta ? p.itemId : p.item.id;
    if (!id(item) || events.size >= 32 && !events.has(item)) return;
    const t = now();
    const s = events.get(item) ?? { chunks: 0, units: 0, largest: 0, gap: 0, invalid: false };
    events.set(item, s);
    if (s.done != null || (opening && (s.begin != null || s.chunks))) { s.invalid = true; return; }
    if (!opening && s.begin == null) s.invalid = true;
    if (opening) {
      stats.started++;
      s.begin = t;
      s.wall = Date.now();
      s.received = int(d.receivedAtMs);
      s.opened = int(p.item.startedAtMs);
      s.invalid ||= document.hidden === true;
      s.prefix = typeof p.item.text === 'string' ? p.item.text.length : 0;
    } else if (delta) {
      if (typeof p.delta !== 'string' || !p.delta.length) return;
      stats.chunks++;
      s.chunks++;
      s.first ??= t;
      s.initial ??= p.delta.length;
      s.largest = Math.max(s.largest, p.delta.length);
      s.units += p.delta.length;
      if (s.last != null) s.gap = Math.max(s.gap, Math.round(t - s.last));
      s.last = t;
    } else {
      stats.completed++;
      s.done = t;
      s.tokens = int(p.contentTokenCount);
      s.nativeStart = int(p.item.startedAtMs);
      s.nativeEnd = int(p.completedAtMs);
      s.length = typeof p.item.text === 'string' ? p.item.text.length : null;
      s.invalid ||= s.prefix !== 0 || s.units !== s.length || s.nativeStart == null || s.nativeEnd <= s.nativeStart;
    }
  }
  function read() {
    if (stopped || !current()) { stop(); return { state: 'ended' }; }
    return { state: 'observing', turn, epoch: wall, visible: !document.hidden,
      stats, events: Array.from(events, ([item, s]) => ({ item, ...s })),
      dom: Array.from(dom, ([item, s]) => ({ item, ...s })) };
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    watch.disconnect();
    clearTimeout(timer);
    window.removeEventListener('message', receive, true);
    window.removeEventListener('pagehide', stop);
    document.removeEventListener('visibilitychange', visibility);
    events.clear();
    dom.clear();
    delete page[key];
  }
  function visibility() {
    if (document.hidden) for (const s of events.values()) if (s.done == null) s.invalid = true;
  }
  const watch = new MutationObserver(checkDom);
  const timer = setTimeout(stop, Math.max(1, expires - Date.now()));
  watch.observe(turnNode, { childList: true, subtree: true, characterData: true });
  window.addEventListener('message', receive, true);
  window.addEventListener('pagehide', stop);
  document.addEventListener('visibilitychange', visibility);
  page[key] = { read, stop };
  return read();
}

// Three independent questions: do the native fields agree, is delivery
// observable, and how close is the local receipt interval to the native one?
export function compareDelivery({ count, start, end, event, disk }) {
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!positive(count) || !positive(start) || !positive(end) || end <= start) return null;
  const ms = end - start;
  const tps = duration => Number.isFinite(duration) && duration > 0 ? +(count * 1000 / duration).toFixed(1) : null;
  const openingMatch = event?.opened === start;
  const nativeMatch = event?.tokens === count && event.nativeStart === start && event.nativeEnd === end;
  const streamComplete = nativeMatch && openingMatch && !event.invalid && event.prefix === 0 &&
    event.units === event.length && event.units > 0 && Number.isFinite(event.begin) &&
    event.first >= event.begin && event.done >= event.last && event.chunks >= 3 &&
    event.initial > 0 && event.initial <= event.units * .25 && event.last - event.first >= Math.max(500, ms * .7);
  const timed = positive(event?.wall) && positive(disk?.seen) && openingMatch &&
    !event.invalid && disk.seen > event.wall && event.wall >= start && disk.seen >= end;
  const msObserved = timed ? disk.seen - event.wall : null;
  return { tokens:count, ms, raw:tps(ms), openingMatch, nativeMatch, streamComplete,
    arrivalTps:streamComplete ? tps(event.last - event.begin) : null,
    startLag:positive(event?.wall) ? event.wall - start : null,
    writeLag:positive(disk?.seen) ? disk.seen - end : null,
    stampLag:positive(disk?.stamp) ? disk.stamp - end : null,
    msObserved, observedTps:tps(msObserved) };
}
