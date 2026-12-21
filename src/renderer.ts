import type { PersonalPreview } from './personal-reset.ts';
import type { MetricsView } from './metrics.ts';
import type { mountMetrics } from './metrics-ui.ts';
import type { positionMetrics, overlapsNative } from './placement.ts';
import type { DesktopQuota, QuotaOwner, QuotaView } from './quota.ts';
import type { watchDesktopQuota } from './desktop-quota.ts';
import type { CachedUsage, CacheWait } from './usage-cache.ts';
import type { createQuotaUI } from './quota-ui.ts';
import type { describeQuota } from './quota-display.ts';
import type { GitAction, GitView } from './git-controller.ts';
import type { mountGit } from './git-ui.ts';
import type { mountNavigation } from './powertools-navigation.ts';
import type { mountTracker, TrackerAction, TrackerView } from './powertools-ui.ts';
import type { RadarView } from './reset-radar.ts';
import type { TaskReading, watchDesktopTask } from './desktop-task.ts';
import type { mountOverview } from './powertools-overview.ts';

// This function runs in a named, isolated world of a local app: document.
// Keep it self-contained. It can observe composer structure, not app internals.
export type Reading = {
  state: 'identified' | 'no-composer' | 'ambiguous-composer' | 'no-thread' | 'ambiguous-thread' | 'unsupported-id';
  revision: number;
  threadId: string | null;
  pending?: { threadId: string; turnId: string };
  refreshQuota?: boolean;
  quotaEpoch?: number;
  ownerRevision?: number;
  checkingOwner?: boolean;
  quotaOwner?: QuotaOwner;
  quotaSnapshot?: DesktopQuota;
  usageCache?: CachedUsage;
  cacheOwner?: QuotaOwner;
  cacheSubscribed?: boolean;
  cacheWait?: CacheWait;
  desktopTask?: TaskReading;
  gitAction?: GitAction;
  radarRevision?: number;
  radarAvailable?: boolean;
  tracker?: { open: boolean; serial: number; page: 'overview' | 'radar'; radarRevision?: number;
    workspace?: boolean; usageRevision?: number; localRevision?: number; action?: TrackerAction };
};
export type Presentation = {
  revision: number; threadId: string | null; label: string | null; metrics?: MetricsView; quota?: QuotaView; git?: GitView;
  verifiedTurn?: string;
  quotaEpoch?: number;
  ownerRevision?: number;
  personalPreview?: PersonalPreview;
  quotaGeneration?: number;
  canMirror?: boolean;
  publicRadar?: RadarView;
  tracker?: TrackerView & { serial: number };
};
export type RenderResult = {
  accepted: boolean; visible: boolean; mirrored?: boolean; cacheShown?: boolean;
  readings?: { context: boolean; speed: boolean };
};
type Bridge = {
  sample: () => Reading;
  waitForChange: () => Promise<boolean>;
  taskStatus: (threadId: string, revision: number) => TaskReading | null;
  validGit: (threadId: string, revision: number, seq: number, taskEpoch?: number) => boolean;
  present: (next: Presentation) => RenderResult;
  dispose: () => void;
};

export function installBridge(leaseMs: number, mount: typeof mountMetrics, place: typeof positionMetrics, css: string,
    createQuota: typeof createQuotaUI, describe: typeof describeQuota, gitMount: typeof mountGit, gitCSS: string,
    overlap: typeof overlapsNative, watchQuota: typeof watchDesktopQuota, bindingSalt?: string,
    navigationMount?: typeof mountNavigation, trackerMount?: typeof mountTracker, trackerCSS = '',
    initialRadar?: RadarView, overviewMount?: typeof mountOverview, watchTask?: typeof watchDesktopTask): void {
  const scope = globalThis as typeof globalThis & { __codexPowertoolsP1?: Bridge };
  scope.__codexPowertoolsP1?.dispose();
  const rootSelector = '[data-codex-composer-root]';
  const editorSelector = '[contenteditable="true"][data-codex-composer],.ProseMirror[contenteditable="true"],[contenteditable="true"][role="textbox"]';
  const idAttribute = 'data-above-composer-conversation-id';
  const placementAttribute = 'data-composer-placement';
  const portalAttribute = 'data-above-composer-portal';
  const portalSelector = '[' + portalAttribute + '],[' + idAttribute + ']';
  const activeAttribute = 'data-app-action-sidebar-thread-active';
  const sidebarId = 'data-sidebar-archive-thread-id';
  const activeSelector = '[' + activeAttribute + '="true"][' + sidebarId + ']';
  const turnAttribute = 'data-content-search-turn-key';
  const timelineSelector = '[data-app-action-timeline-scroll]';
  const threadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const markerSelector = '[data-codex-powertools="p1"]';
  let reading: Reading = { state: 'no-composer', revision: 0, threadId: null };
  let owner: HTMLElement | null = null;
  let editor: HTMLElement | null = null;
  let marker: HTMLElement | null = null;
  let widget: ReturnType<typeof mountMetrics> | null = null;
  let git: ReturnType<typeof mountGit> | undefined;
  let gitAction: GitAction | undefined;
  let gitSeq = 0;
  let lease: number | undefined;
  let frame = 0;
  let stopped = false;
  let refreshQuota = false;
  let shownMetrics: MetricsView | undefined;
  let shownQuota: QuotaView = { state: 'loading' };
  let navigation: ReturnType<typeof mountNavigation> | undefined;
  let tracker: ReturnType<typeof mountTracker> | undefined;
  const trackerActions: TrackerAction[] = [];
  let serial = 0;
  let suppressedRevision = -1;
  let pendingChange = false;
  let waiter: ((changed: boolean) => void) | undefined;
  function notify() {
    pendingChange = true;
    waiter?.(true);
  }
  // At most one outstanding wait per page. Only a boolean crosses the
  // connection. The worker always samples and validates the actual ID again.
  function waitForChange(): Promise<boolean> {
    waiter?.(false); // release any wait that timed out in the host
    if (pendingChange || stopped) {
      pendingChange = false;
      return Promise.resolve(!stopped);
    }
    return new Promise(resolve => {
      waiter = changed => {
        window.clearTimeout(timer);
        waiter = undefined;
        pendingChange = false;
        resolve(changed);
      };
      const timer = window.setTimeout(() => waiter?.(false), 1800);
    });
  }
  const visible = (el: HTMLElement) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility === 'visible';

  function clear() {
    controls.disconnect();
    refreshQuota = false;
    gitAction = undefined;
    gitSeq++;
    git?.dispose();
    git = undefined;
    widget?.dispose();
    widget = null;
    shownMetrics = undefined;
    shownQuota = { state: 'loading' };
    marker?.remove();
    marker = null;
  }

  function position() {
    if (!marker || !owner || !editor) return;
    place(marker, owner, editor, overlap);
    widget?.locate();
    git?.locate();
  }

  // On first send the local timeline can appear before the composer gets
  // its ID. A row only proposes a session. The reader must verify the turn.
  function pendingThread(root: HTMLElement, elements: HTMLElement[]): Reading['pending'] {
    const rows = elements.filter(el => el.matches(activeSelector));
    const row = rows[0];
    if (rows.length !== 1 || row?.getAttribute('data-app-action-sidebar-thread-kind') !== 'local' ||
        row.getAttribute('data-app-action-sidebar-thread-host-id') !== 'local') return;
    const threadId = row.getAttribute(sidebarId)?.trim().toLowerCase();
    if (!threadId || !threadIdPattern.test(threadId)) return;
    const timeline = root.closest(timelineSelector);
    if (!timeline || root.closest('[data-thread-scroll-footer]')?.closest(timelineSelector) !== timeline) return;
    const turns = timeline.querySelectorAll<HTMLElement>('[data-turn-key]');
    const last = turns[turns.length - 1];
    if (!last || !visible(last) || root.contains(last) || last.closest(timelineSelector) !== timeline) return;
    const turn = last.querySelector('[' + turnAttribute + ']');
    if (!turn ||
        turn.closest('[hidden],[inert]:not([data-codex-powertools-inert]),[aria-hidden="true"],[contenteditable="true"]')) return;
    const turnId = turn.getAttribute(turnAttribute)?.trim().toLowerCase();
    if (turnId && threadIdPattern.test(turnId)) return { threadId, turnId };
  }

  function reconcile() {
    navigation?.reconcile();
    if (navigation?.isOpen()) return;
    const candidates = [...document.querySelectorAll<HTMLElement>(rootSelector + ',' + activeSelector)];
    const elements = candidates.filter(visible);
    // An outgoing page can keep a full-size composer outside the viewport.
    // Check only the root here. A tall attachment can push the editor itself
    // offscreen inside the current composer without moving its footer.
    const roots = elements.filter(el => {
      if (!el.matches(rootSelector)) return false;
      const b = el.getBoundingClientRect();
      return b.height > 0 && b.right > 0 && b.left < innerWidth && b.bottom > 0 && b.top < innerHeight;
    });
    const nextOwner = roots.length === 1 ? roots[0]! : null;
    // The question card's free-text answer is also a visible ProseMirror.
    // It shares the root with the chat input but has no composer footer.
    const inputs = nextOwner ? [...nextOwner.querySelectorAll<HTMLElement>(editorSelector)]
      .filter(el => !el.closest('[data-composer-request-card]')) : [];
    const editors = inputs.filter(visible);
    const nextEditor = editors.length === 1 ? editors[0]! : null;
    // A native pane can be retained under display:none. Observe the specific
    // hidden/ambiguous paths, so restoring a class needs no polling round.
    waiting.disconnect();
    if (!nextOwner || !nextEditor || candidates.length > elements.length || inputs.length > editors.length) {
      const watched = new Set<Element>();
      for (const start of [...inputs, ...candidates]) {
        for (let node: Element | null = start; node && !watched.has(node); node = node.parentElement) {
          watched.add(node);
          waiting.observe(node, { attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'inert'] });
        }
      }
    }
    let id: string | null = null;
    let pending: Reading['pending'];
    let state: Reading['state'] = 'no-composer';
    if (roots.length > 1 || editors.length > 1) state = 'ambiguous-composer';
    else if (nextOwner && nextEditor) {
      // The home composer can keep its previous ID until the next render.
      const placement = nextOwner.getAttribute(placementAttribute);
      const portals = placement === 'home' ? [] :
        [...nextOwner.children].filter(el => el.matches(portalSelector));
      const ids = new Set(portals.map(el => el.getAttribute(idAttribute)?.trim().toLowerCase() || ''));
      const candidate = [...ids][0];
      if (ids.size > 1) state = 'ambiguous-thread';
      else if (!candidate) {
        state = 'no-thread';
        if (placement === 'thread' && portals.length === 1 && portals[0]!.hasAttribute(portalAttribute)) {
          pending = pendingThread(nextOwner, elements);
        }
      } else if (!threadIdPattern.test(candidate)) state = 'unsupported-id';
      else {
        // A visible active row may veto a stale composer during navigation.
        // Never use a sidebar row key or infer a missing composer ID from it.
        const conflict = elements.some(el => {
          const active = el.getAttribute(sidebarId)?.trim().toLowerCase();
          return active && threadIdPattern.test(active) && active !== candidate;
        });
        state = conflict ? 'ambiguous-thread' : 'identified';
        if (!conflict) id = candidate;
      }
    }
    if (nextOwner !== owner || nextEditor !== editor || id !== reading.threadId || state !== reading.state ||
        pending?.threadId !== reading.pending?.threadId || pending?.turnId !== reading.pending?.turnId) {
      clear();
      owner = nextOwner;
      editor = nextEditor;
      reading = { state, revision: reading.revision + 1, threadId: id, pending };
    }
    if ((marker && marker.parentElement !== owner) || (git && !git.connected())) {
      clear();
      reading.revision++;
    }
    // Create the shell and the real quota control together, before sample()
    // returns to the worker. A missing reading must not invent either metric.
    if (owner && editor && !marker && suppressedRevision !== reading.revision &&
        (state === 'identified' || state === 'no-thread')) {
      for (const copy of owner.querySelectorAll(':scope > ' + markerSelector + ',:scope > [data-codex-powertools-git]')) {
        copy.remove();
      }
      marker = document.createElement('span');
      marker.dataset.codexPowertools = 'p1';
      widget = mount(marker, css, createQuota, describe, () => { refreshQuota = true; notify(); });
      owner.appendChild(marker);
      widget.update(undefined, shownQuota);
      watchControls();
      position();
    }
    task?.bind(reading.threadId, reading.revision);
  }

  function schedule() {
    if (stopped || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const before = reading.revision;
      reconcile();
      if (before !== reading.revision) notify();
      position();
    });
  }
  function onScroll(event: Event) {
    // Scrolling the transcript or sidebar cannot move the composer.
    if (marker && owner && (event.target === window || event.target === document ||
        (event.target instanceof Element && event.target.contains(owner)))) schedule();
  }
  // ResizeObserver runs after layout and before paint. Waiting another frame
  // here leaves the chips at the previous width during a continuous resize.
  // Only the fixed widgets move. Their size is not an input to this observer.
  const controls = new ResizeObserver(() => {
    if (stopped || !marker) return;
    if (!owner || !editor || !visible(owner) || !visible(editor)) schedule();
    else position();
  });
  function watchControls() {
    controls.disconnect();
    if (!owner || !editor || !marker) return;
    controls.observe(owner);
    controls.observe(editor);
    for (const el of owner.querySelectorAll('button,[role=button],a,input,select,[role=menuitem]')) {
      if (!editor.contains(el)) controls.observe(el);
    }
  }
  function identityChanged(r: MutationRecord) {
    if (r.attributeName) {
      const placement = r.attributeName === placementAttribute && r.target === owner;
      const portal = (r.attributeName === idAttribute || r.attributeName === portalAttribute) && r.target.parentNode === owner;
      // Rewriting the same value must not reset the metrics reader. In an
      // A -> B -> A batch at least the second record still has a different oldValue.
      return (placement || portal) && r.target instanceof Element && r.oldValue !== r.target.getAttribute(r.attributeName);
    }
    return r.target === owner && [...r.addedNodes, ...r.removedNodes].some(
      node => node instanceof Element && node.matches(portalSelector));
  }
  const structural = [rootSelector, editorSelector, activeSelector].join(',');
  const waiting = new MutationObserver(schedule);
  const pendingStructure = '[data-turn-key],[' + turnAttribute + '],[' + sidebarId + ']';
  function structureChanged(r: MutationRecord) {
    if (r.attributeName) {
      if (r.attributeName === turnAttribute) return reading.state === 'no-thread';
      if (r.attributeName === activeAttribute || r.attributeName === sidebarId) {
        return r.target instanceof Element && (reading.pending || r.target.matches(activeSelector)) &&
          r.oldValue !== r.target.getAttribute(r.attributeName);
      }
      return r.attributeName === 'data-codex-composer-root' ||
        (r.attributeName === 'contenteditable' && owner?.contains(r.target));
    }
    // A detached composer/editor was already detected by the caller. Don't
    // walk entire discarded transcripts when switching away from a long chat.
    if (reading.state === 'no-thread' && [...r.addedNodes, ...r.removedNodes].some(node =>
      node instanceof Element && (node.matches(pendingStructure) || !!node.querySelector(pendingStructure)))) return true;
    const nodes = reading.state === 'ambiguous-composer' || reading.state === 'ambiguous-thread' ?
      [...r.addedNodes, ...r.removedNodes] : [...r.addedNodes];
    return nodes.some(node => node instanceof Element &&
      (node.matches(structural) || !!node.querySelector(structural)));
  }
  const changes = new MutationObserver(records => {
    // Drafts also need to track native controls and clear on navigation.
    if (!owner || !editor || (reading.state !== 'identified' && reading.state !== 'no-thread')) {
      if (records.some(identityChanged) || records.some(structureChanged)) schedule();
      return;
    }
    // Clear immediately on identity changes, even A -> B -> A in one batch.
    if (!owner.isConnected || !owner.contains(editor) || records.some(identityChanged)) {
      clear();
      reading.revision++;
      notify();
    } else if (marker && records.some(r => r.type === 'childList' && owner!.contains(r.target) && !editor!.contains(r.target))) {
      watchControls();
    } else if (!records.some(structureChanged)) return;
    schedule();
  });
  function observeComposer() {
    changes.observe(document.documentElement, {
      subtree: true, childList: true, attributeOldValue: true,
      attributeFilter: [idAttribute, placementAttribute, portalAttribute, 'data-codex-composer-root',
        'contenteditable', activeAttribute, sidebarId, turnAttribute],
    });
  }
  observeComposer();
  addEventListener('resize', schedule);
  addEventListener('scroll', onScroll, true);
  addEventListener('pagehide', dispose, { once: true });
  // A wake-up only. Values come from the page-scoped handle, never an event.
  addEventListener('codex-powertools-usage-changed', notify);
  const account = watchQuota(bindingSalt, () => {
    refreshQuota = false;
    for (const action of ['verify', 'usage', 'local'] as const) {
      const index = trackerActions.indexOf(action);
      if (index !== -1) trackerActions.splice(index, 1);
    }
    shownQuota = { state: 'loading' };
    tracker?.clearAccount();
    widget?.update(shownMetrics, shownQuota);
  }, notify);

  const task = watchTask?.(notify);

  function renew() {
    window.clearTimeout(lease);
    lease = window.setTimeout(dispose, leaseMs);
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    navigation?.dispose();
    tracker?.dispose();
    account.dispose();
    task?.dispose();
    waiter?.(false);
    window.clearTimeout(lease);
    changes.disconnect();
    waiting.disconnect();
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', schedule);
    removeEventListener('pagehide', dispose);
    removeEventListener('codex-powertools-usage-changed', notify);
    cancelAnimationFrame(frame);
    clear();
    delete scope.__codexPowertoolsP1;
  }
  function accountView(view: QuotaView, canMirror?: boolean): QuotaView {
    if (view.state === 'ready' && view.fromCache) return account.local(view);
    if (!canMirror) return account.local(view);
    const projected = account.project(view);
    return projected.state === 'ready' ? { ...projected, mirrored: account.mirrored } : projected;
  }
  function present(next: Presentation): RenderResult {
    if (stopped) return { accepted: false, visible: false };
    if (next.quota || next.label) suppressedRevision = -1;
    reconcile();
    const draft = reading.state === 'no-thread';
    // Invalidation still applies when unrelated navigation rejects this frame.
    const matches = (next.quotaEpoch ?? 0) === account.epoch && !account.checking &&
      (next.ownerRevision ?? 0) === account.ownerRevision && account.acceptGeneration(next.quotaGeneration ?? 0);
    // A page reply belongs to this opening, independent of the chat behind it.
    // Never accept a late footer frame or use its quota as a fallback here.
    if (navigation?.isOpen()) {
      if (next.tracker?.serial !== serial) return { accepted: false, visible: false };
      if (matches) {
        tracker?.remember(next.personalPreview);
        tracker?.update({ ...next.tracker, quota: accountView(next.tracker.quota, next.canMirror) });
      }
      return { accepted: true, visible: false, mirrored: matches && account.mirrored,
        cacheShown: matches && next.tracker.quota.state === 'ready' && next.tracker.quota.fromCache };
    }
    if (next.tracker || next.revision !== reading.revision || next.threadId !== reading.threadId) {
      return { accepted: false, visible: false };
    }
    if (next.publicRadar) {
      tracker?.preload(next.publicRadar);
    }
    const bound = !draft && !!next.label;
    const allowMetrics = bound || (draft && !!reading.pending && next.verifiedTurn === reading.pending.turnId);
    shownMetrics = allowMetrics ? next.metrics : undefined;
    if (matches) {
      tracker?.remember(next.personalPreview);
      shownQuota = accountView(next.quota ?? { state: 'unavailable' }, next.canMirror);
    }
    if (!owner || !editor || (!draft && reading.state !== 'identified')) {
      return { accepted: !!next.publicRadar || next.quotaGeneration !== undefined, visible: false };
    }
    if (!allowMetrics && !next.quota) {
      suppressedRevision = reading.revision;
      clear();
      return { accepted: true, visible: false };
    }
    if (!marker) return { accepted: false, visible: false };
    widget?.update(shownMetrics, shownQuota);
    if (bound && next.git) {
      git ??= gitMount(owner, marker, css + gitCSS, action => {
        gitAction = { ...action, seq: ++gitSeq };
        notify();
        return gitSeq;
      }, overlap);
      git.update(next.git);
    } else if (git) {
      git.dispose();
      git = gitAction = undefined;
      gitSeq++;
    }
    position();
    const rect = marker.getBoundingClientRect();
    const shown = marker.style.visibility === 'visible' && rect.width > 0 && rect.height > 0 &&
      rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
      widget?.clickable() === true;
    return { accepted: true, visible: shown, mirrored: account.mirrored,
      cacheShown: matches && shownQuota.state === 'ready' && shownQuota.fromCache,
      readings: shown && allowMetrics ? widget?.readings() : undefined };
  }

  // Only remove our own marker on a new connection, never native controls.
  for (const old of document.querySelectorAll(rootSelector + ' > ' + markerSelector)) old.remove();
  for (const old of document.querySelectorAll(rootSelector + ' > [data-codex-powertools-git]')) old.remove();
  if (navigationMount && trackerMount && overviewMount) {
    navigation = navigationMount(open => {
      if (stopped) return;
      serial++;
      trackerActions.length = 0;
      if (open) {
        // Stop collecting even the old values of conversation ID attributes.
        changes.disconnect();
        waiting.disconnect();
        clear();
        owner = editor = null;
        reading = { state: 'no-composer', revision: reading.revision + 1, threadId: null };
        task?.bind(null, reading.revision);
      } else observeComposer();
      tracker?.toggle(open);
      notify();
      schedule();
    }, schedule);
    tracker = trackerMount(navigation.root, trackerCSS, describe, action => {
      if (!trackerActions.includes(action)) trackerActions.push(action);
      notify();
    }, overviewMount, notify);
    if (initialRadar) tracker.preload(initialRadar);
  }
  scope.__codexPowertoolsP1 = {
    waitForChange,
    sample() {
      if (stopped) return { state: 'no-composer', revision: reading.revision, threadId: null };
      renew();
      pendingChange = false;
      reconcile();
      const open = !!navigation?.isOpen();
      const sample = { ...reading,
        ...(open ? {} : { refreshQuota, gitAction, desktopTask: reading.threadId ? task?.read() : undefined,
          radarRevision: tracker?.revision() }),
        radarAvailable: navigation?.available(),
        tracker: open ? { open, serial, action: trackerActions.shift(), radarRevision: tracker?.revision(),
          page: tracker?.page() ?? 'overview', usageRevision: tracker?.usageRevision(),
          localRevision: tracker?.localRevision() } : undefined,
        ownerRevision: account.ownerRevision, checkingOwner: account.checking,
        quotaEpoch: account.epoch, quotaOwner: account.takeOwner(), quotaSnapshot: account.take() };
      if (trackerActions.length) notify();
      refreshQuota = false;
      gitAction = undefined;
      return sample;
    },
    taskStatus(threadId, revision) {
      reconcile();
      return !stopped && !navigation?.isOpen() && reading.threadId === threadId && reading.revision === revision ?
        task?.read() ?? null : null;
    },
    validGit(threadId, revision, seq, taskEpoch) {
      const status = this.taskStatus(threadId, revision);
      return !stopped && !navigation?.isOpen() && !!git && seq === gitSeq && reading.threadId === threadId && reading.revision === revision &&
        git.active(taskEpoch !== undefined) && (taskEpoch === undefined || (status?.task === 'idle' && status.epoch === taskEpoch));
    },
    present,
    dispose,
  };
  renew();
  reconcile();
}
