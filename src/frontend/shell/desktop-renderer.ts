import type { ComposerReading, Reading, Presentation, RenderResult, SettingsReceipt } from '../../contracts/desktop-bridge.ts';
import type { MaintenanceAction, MaintenanceView } from '../../contracts/maintenance.ts';
import type { MetricsView } from '../../contracts/metrics.ts';
import type { mountMetrics } from '../metrics/metrics-panel.ts';
import type { positionMetrics, overlapsNative } from './composer-toolbar-placement.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { watchDesktopQuota } from '../quota/desktop-quota-observer.ts';
import type { createQuotaUI } from '../quota/quota-panel.ts';
import type { describeQuota } from '../quota/quota-display.ts';
import type { GitAction } from '../../contracts/git.ts';
import type { mountGit } from '../git/branch-menu.ts';
import type { mountNavigation } from './sidebar-navigation.ts';
import type { mountDashboard } from './dashboard.ts';
import type { DashboardAction } from '../../contracts/dashboard.ts';
import type { RadarView } from '../../contracts/reset-radar.ts';
import type { TaskReading } from '../../contracts/desktop-task.ts';
import type { watchDesktopTask } from './desktop-task-observer.ts';
import type { mountOverview } from '../overview/usage-overview.ts';

type Bridge = {
  settingsOnly: (only: boolean, view?: MaintenanceView) => SettingsReceipt;
  sample: (verifyMount?: boolean) => Reading & { settingsAvailable?: boolean };
  waitForChange: () => Promise<boolean>;
  focusTask: (threadId:string, revision:number, epoch:number, ownerRevision:number) => boolean;
  taskStatus: (threadId: string, revision: number) => TaskReading | null;
  validGit: (threadId: string, revision: number, seq: number, taskEpoch?: number, historyVerified?: boolean) => boolean;
  present: (next: Presentation) => RenderResult;
  dispose: () => void;
};

export function installBridge(leaseMs: number, mount: typeof mountMetrics, place: typeof positionMetrics, css: string,
    createQuota: typeof createQuotaUI, describe: typeof describeQuota, gitMount: typeof mountGit, gitCSS: string,
    overlap: typeof overlapsNative, watchQuota: typeof watchDesktopQuota, bindingSalt?: string,
    navigationMount?: typeof mountNavigation, dashboardMount?: typeof mountDashboard, dashboardCSS = '',
    initialRadar?: RadarView, overviewMount?: typeof mountOverview, watchTask?: typeof watchDesktopTask, metricsTemplate = '',
    settingsOnly = false): void {
  const scope = globalThis as typeof globalThis & { __codexPowertoolsBridge?: Bridge };
  scope.__codexPowertoolsBridge?.dispose();
  const rootSelector = '[data-codex-composer-root]';
  const dotAttribute = 'data-dot-composer';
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
  const markerSelector = '[data-codex-powertools="metrics"]';
  let lease: number | undefined;
  let frame = 0;
  let stopped = false;
  let refreshQuota = false;
  let deferUpdate: string | undefined;
  let disableRequest: number | undefined;
  let navigation: ReturnType<typeof mountNavigation> | undefined;
  let tracker: ReturnType<typeof mountDashboard> | undefined;
  const trackerActions: DashboardAction[] = [];
  let serial = 0;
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

  // On first send the local timeline can appear before the composer gets
  // its ID. A row only proposes a session. The reader must verify the turn.
  function pendingThread(root: HTMLElement, rows: HTMLElement[]): ComposerReading['pending'] {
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

  const structural = [rootSelector, editorSelector, activeSelector].join(',');
  const waiting = new MutationObserver(schedule);
  const pendingStructure = '[data-turn-key],[' + turnAttribute + '],[' + sidebarId + ']';
  // One account and dashboard per document. Each composer owns its controls,
  // pending actions and task listener, including during a sibling's remount.
  let version = 0;
  function createPane(paneId: number) {
    let reading: ComposerReading = { paneId, state: 'no-composer', revision: ++version, threadId: null };
    let owner: HTMLElement | null = null;
    let editor: HTMLElement | null = null;
    let marker: HTMLElement | null = null;
    let widget: ReturnType<typeof mountMetrics> | null = null;
    let git: ReturnType<typeof mountGit> | undefined;
    let gitAction: GitAction | undefined;
    let gitSeq = 0;
    let shownMetrics: MetricsView | undefined;
    let shownQuota: QuotaView = { state: 'loading' };
    let suppressedRevision = -1;
    const task = watchTask?.(notify);

    function clear() {
      controls.disconnect();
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

    function sync(roots: HTMLElement[], rows: HTMLElement[], mainId?: string | null, dotOnly = false) {
      const nextOwner = roots.length === 1 ? roots[0]! : null;
      // The question card's free-text answer is also a visible ProseMirror.
      // It shares the root with the chat input but has no composer footer.
      const inputs = nextOwner ? [...nextOwner.querySelectorAll<HTMLElement>(editorSelector)]
        .filter(el => !el.closest('[data-composer-request-card]')) : [];
      const editors = inputs.filter(visible);
      const nextEditor = editors.length === 1 ? editors[0]! : null;
      // A native pane can be retained under display:none. Observe the specific
      // hidden/ambiguous paths, so restoring a class needs no polling round.
      if (!nextOwner || !nextEditor || inputs.length > editors.length) watchHidden([...roots, ...inputs]);
      let id: string | null = null;
      let pending: Reading['pending'];
      let state: Reading['state'] = dotOnly ? 'dot-composer' : 'no-composer';
      if (roots.length > 1 || editors.length > 1) state = 'ambiguous-composer';
      else if (nextOwner && nextEditor) {
        // The home composer can keep its previous ID until the next render.
        const placement = nextOwner.getAttribute(placementAttribute);
        const portals = placement === 'home' ? [] :
          [...nextOwner.children].filter(el => el.matches(portalSelector));
        const ids = new Set(portals.map(el => el.getAttribute(idAttribute)?.trim().toLowerCase() || ''));
        const candidate = [...ids][0];
        // During creation a copied portal can briefly carry the main thread.
        // Wait for the side pane's own ID before reading a second session.
        if (ids.size > 1 || (candidate && candidate === mainId)) state = 'ambiguous-thread';
        else if (!candidate) {
          state = 'no-thread';
          if (paneId === 0 && placement === 'thread' && portals.length === 1 && portals[0]!.hasAttribute(portalAttribute)) {
            pending = pendingThread(nextOwner, rows);
          }
        } else if (!threadIdPattern.test(candidate)) state = 'unsupported-id';
        else {
          // A visible active row may veto a stale composer during navigation.
          // Never use a sidebar row key or infer a missing composer ID from it.
          const conflict = rows.some(el => {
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
        reading = { paneId, state, revision: ++version, threadId: id, pending };
      }
      if ((marker && marker.parentElement !== owner) || (git && !git.connected())) {
        clear();
        reading.revision = ++version;
      }
      // Create the shell and the real quota control together, before sample()
      // returns to the worker. A missing reading must not invent either metric.
      if (owner && editor && !marker && suppressedRevision !== reading.revision &&
          (state === 'identified' || state === 'no-thread')) {
        for (const copy of owner.querySelectorAll(':scope > ' + markerSelector + ',:scope > [data-codex-powertools-git]')) {
          copy.remove();
        }
        marker = document.createElement('span');
        marker.dataset.codexPowertools = 'metrics';
        widget = mount(marker, css, createQuota, describe, () => { refreshQuota = true; notify(); }, metricsTemplate, notify);
        owner.appendChild(marker);
        widget.update(undefined, shownQuota);
        watchControls();
        position();
      }
      task?.bind(reading.threadId, reading.revision);
      return reading.threadId ?? reading.pending?.threadId;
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
        if (r.attributeName === dotAttribute) return r.target === owner;
        const placement = r.attributeName === placementAttribute && r.target === owner;
        const portal = (r.attributeName === idAttribute || r.attributeName === portalAttribute) && r.target.parentNode === owner;
        // Rewriting the same value must not reset the metrics reader. In an
        // A -> B -> A batch at least the second record still has a different oldValue.
        return (placement || portal) && r.target instanceof Element && r.oldValue !== r.target.getAttribute(r.attributeName);
      }
      return r.target === owner && [...r.addedNodes, ...r.removedNodes].some(
        node => node instanceof Element && node.matches(portalSelector));
    }
    function structureChanged(r: MutationRecord) {
      if (r.attributeName) {
        if (r.attributeName === turnAttribute) return reading.state === 'no-thread';
        if (r.attributeName === activeAttribute || r.attributeName === sidebarId) {
          return r.target instanceof Element && (reading.pending || r.target.matches(activeSelector)) &&
            r.oldValue !== r.target.getAttribute(r.attributeName);
        }
        return r.attributeName === 'data-codex-composer-root' || r.attributeName === dotAttribute ||
          r.attributeName === 'data-app-shell-focus-area' ||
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
    function changed(records: MutationRecord[]) {
      // Drafts also need to track native controls and clear on navigation.
      if (!owner || !editor || (reading.state !== 'identified' && reading.state !== 'no-thread')) {
        if (records.some(identityChanged) || records.some(structureChanged)) schedule();
        return;
      }
      // Clear immediately on identity changes, even A -> B -> A in one batch.
      if (!owner.isConnected || !owner.contains(editor) || records.some(identityChanged)) {
        clear();
        reading.revision = ++version;
        notify();
      } else if (marker && records.some(r => r.type === 'childList' && owner!.contains(r.target) && !editor!.contains(r.target))) {
        watchControls();
      } else if (!records.some(structureChanged)) return;
      schedule();
    }

    function render(next: Presentation, matches: boolean): RenderResult {
      const draft = reading.state === 'no-thread';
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
      if (bound && matches && next.enhancements) widget?.update(shownMetrics,shownQuota,next.enhancements);
      else widget?.update(shownMetrics,shownQuota);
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
      return { accepted: true, visible: shown, mirrored: account?.mirrored,
        cacheShown: matches && shownQuota.state === 'ready' && shownQuota.fromCache,
        readings: shown && allowMetrics ? widget?.readings() : undefined };
    }

    return {
      sync, changed, position, render,
      matches: (id: string | null, revision: number) => reading.threadId === id && reading.revision === revision,
      inside: (el: Element) => !!owner && el.contains(owner),
      restore() { suppressedRevision = -1; },
      focusTask() {
        if (!editor?.isConnected || !visible(editor) || reading.state !== 'identified') return false;
        editor.focus({ preventScroll: true });
        return document.activeElement === editor;
      },
      resetAccount() {
        shownQuota = { state: 'loading' };
        widget?.update(shownMetrics, shownQuota);
      },
      sample(): ComposerReading {
        const result = { ...reading, gitAction, chatRequest: widget?.chatRequest?.(), desktopTask: reading.threadId ? task?.read() : undefined };
        gitAction = undefined;
        return result;
      },
      taskStatus: () => task?.read() ?? null,
      validGit(seq: number, taskEpoch?: number, historyVerified?: boolean) {
        const status = task?.read();
        return !!git && seq === gitSeq && git.active(taskEpoch !== undefined) &&
          (taskEpoch === undefined || (status?.epoch === taskEpoch && (status.task === 'idle' ||
            (historyVerified === true && status.task === 'unknown' && status.historyTurn !== undefined))));
      },
      dispose() {
        task?.dispose();
        clear();
      },
    };
  }

  const panes = new Map<number, ReturnType<typeof createPane>>();
  function releasePanes() {
    for (const pane of panes.values()) pane.dispose();
    panes.clear();
    version++;
  }

  function watchHidden(nodes: HTMLElement[]) {
    const watched = new Set<Element>();
    for (const start of nodes) {
      for (let node: Element | null = start; node && !watched.has(node); node = node.parentElement) {
        watched.add(node);
        waiting.observe(node, { attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'inert'] });
      }
    }
  }

  // Prefer the native app shell. With no pane attributes, only two disjoint
  // columns on the same row qualify. Never pair old/new roots by DOM order.
  function columns(roots: HTMLElement[]): [HTMLElement[], HTMLElement[]] {
    const right = roots.filter(el => el.closest?.('[data-app-shell-focus-area="right-panel"]'));
    if (right.length) return [roots.filter(el => !right.includes(el)), right];
    if (roots.length === 2 && !roots.some(el => el.closest?.('[data-app-shell-focus-area="main"]'))) {
      const a = roots[0]!, b = roots[1]!;
      const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
      if (x.bottom > y.top && y.bottom > x.top) {
        if (x.right <= y.left) return [[a], [b]];
        if (y.right <= x.left) return [[b], [a]];
      }
    }
    return [roots, []];
  }

  function reconcile() {
    navigation?.reconcile();
    if (settingsOnly || navigation?.isOpen()) return;
    const candidates = [...document.querySelectorAll<HTMLElement>(rootSelector + ',' + activeSelector)];
    const elements = candidates.filter(visible);
    // An outgoing page can keep a full-size composer outside the viewport.
    // Check only the root here. A tall attachment can push the editor itself
    // offscreen inside the current composer without moving its footer.
    const allRoots = elements.filter(el => el.matches(rootSelector));
    const roots = allRoots.filter(el => {
      const b = el.getBoundingClientRect();
      return b.height > 0 && b.right > 0 && b.left < innerWidth && b.bottom > 0 && b.top < innerHeight;
    });
    waiting.disconnect();
    if (candidates.length > elements.length || roots.length < allRoots.length) {
      watchHidden(candidates);
    }
    // Dot reuses the composer root but has no local Codex session. Exclude it
    // before grouping columns, including when both roots survive a transition.
    // Do not read the Dot room id or infer the surface from a missing thread id.
    const local = roots.filter(el => !el.matches('[' + dotAttribute + ']'));
    const [main, right] = columns(local);
    if (!right.length && panes.has(1)) {
      panes.get(1)!.dispose();
      panes.delete(1);
      version++;
    }
    if (!panes.has(0)) panes.set(0, createPane(0));
    const mainId = panes.get(0)!.sync(main, elements.filter(el => el.matches(activeSelector)),
      undefined, roots.length > 0 && !local.length);
    if (right.length) {
      if (!panes.has(1)) panes.set(1, createPane(1));
      // The active navigation row belongs only to the main conversation.
      panes.get(1)!.sync(right, [], mainId);
    }
  }

  function schedule() {
    if (stopped || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const before = version;
      reconcile();
      if (before !== version) notify();
      for (const pane of panes.values()) pane.position();
    });
  }
  function onScroll(event: Event) {
    const target = event.target;
    if (target === window || target === document ||
        (target instanceof Element && [...panes.values()].some(pane => pane.inside(target)))) schedule();
  }
  const changes = new MutationObserver(records => {
    for (const pane of panes.values()) pane.changed(records);
  });
  function observeComposer() {
    changes.observe(document.documentElement, {
      subtree: true, childList: true, attributeOldValue: true,
      attributeFilter: [idAttribute, placementAttribute, portalAttribute, dotAttribute, 'data-codex-composer-root',
        'contenteditable', 'data-app-shell-focus-area', activeAttribute, sidebarId, turnAttribute],
    });
  }
  addEventListener('pagehide', dispose, { once: true });
  let account: ReturnType<typeof watchDesktopQuota> | undefined;
  function resetAccount(rechecking = false) {
    refreshQuota = false;
    for (const action of ['verify', 'usage', 'local'] as const) {
      const index = trackerActions.indexOf(action);
      if (index !== -1) trackerActions.splice(index, 1);
    }
    navigation?.attention(0);
    tracker?.clearAccount(rechecking);
    for (const pane of panes.values()) pane.resetAccount();
  }
  function startEnhancements() {
    if (!navigation?.isOpen()) observeComposer();
    addEventListener('resize', schedule);
    addEventListener('scroll', onScroll, true);
    // A wake-up only. Values come from the page-scoped handle, never an event.
    addEventListener('codex-powertools-usage-changed', notify);
    account = watchQuota(bindingSalt, resetAccount, notify);
  }
  function stopEnhancements() {
    account?.dispose();
    account = undefined;
    changes.disconnect();
    waiting.disconnect();
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', schedule);
    removeEventListener('codex-powertools-usage-changed', notify);
    releasePanes();
  }

  function renew() {
    window.clearTimeout(lease);
    lease = window.setTimeout(dispose, leaseMs);
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    navigation?.dispose();
    tracker?.dispose();
    stopEnhancements();
    waiter?.(false);
    window.clearTimeout(lease);
    removeEventListener('pagehide', dispose);
    cancelAnimationFrame(frame);
    delete scope.__codexPowertoolsBridge;
  }
  function accountView(view: QuotaView, canMirror?: boolean): QuotaView {
    if (!account) return { state: 'loading' };
    if (view.state === 'ready' && view.fromCache) return account.local(view);
    if (!canMirror) return account.local(view);
    const projected = account.project(view);
    return projected.state === 'ready' ? { ...projected, mirrored: account.mirrored } : projected;
  }
  function present(next: Presentation): RenderResult {
    if (stopped || settingsOnly || !account) return { accepted: false, visible: false };
    const candidate = next.enhancements;
    if (candidate && (candidate.version !== 1 || typeof candidate.verified !== 'boolean' ||
        !candidate.flags || !(['tasks','waiting','sidebar','exportChat','handoff'] as const)
          .every(k=>typeof candidate.flags[k] === 'boolean'))) next = {...next,enhancements:undefined};
    if (next.quota || next.label) findPane(next.threadId, next.revision)?.restore();
    reconcile();
    // Invalidation still applies when unrelated navigation rejects this frame.
    const matches = (next.quotaEpoch ?? 0) === account.epoch && !account.checking &&
      (next.ownerRevision ?? 0) === account.ownerRevision && account.acceptGeneration(next.quotaGeneration ?? 0);
    const ext = next.enhancements;
    const showBadge = matches && ext?.verified && ext.flags.tasks && ext.flags.sidebar;
    const updateAttention = () => {
      if (!showBadge || ext.attention !== undefined)
        navigation?.attention(showBadge ? ext.attention ?? 0 : 0, () => tracker?.openTasks());
    };
    if (next.updateNotice !== undefined && (!next.tracker ? !navigation?.isOpen() : next.tracker.serial === serial)) {
      const inSettings = navigation?.isOpen() && tracker?.page() === 'settings';
      navigation?.notice(inSettings ? null : next.updateNotice,
        version => tracker?.showUpdate(version),
        version => { deferUpdate = version; notify(); });
    }
    // A page reply belongs to this opening, independent of the chat behind it.
    // Never accept a late footer frame or use its quota as a fallback here.
    if (navigation?.isOpen()) {
      if (next.tracker?.serial !== serial) return { accepted: false, visible: false };
      tracker?.enhancements(matches || !ext ? ext : { version:ext.version, flags:ext.flags, verified:false });
      updateAttention();
      if (tracker?.page() === 'settings') {
        // Installation controls have no account dependency. Don't forward
        // private fields when an identity change is still in progress.
        const { settings, radar } = next.tracker;
        tracker.update({ quota: { state: 'loading' }, settings, radar });
      } else if (matches) {
        tracker?.remember(next.personalPreview);
        tracker?.update({ ...next.tracker, quota: accountView(next.tracker.quota, next.canMirror) });
      }
      return { accepted: true, visible: false, mirrored: matches && account.mirrored,
        cacheShown: matches && next.tracker.quota.state === 'ready' && next.tracker.quota.fromCache };
    }
    const pane = !next.tracker && findPane(next.threadId, next.revision);
    if (pane) {
      tracker?.enhancements(matches ? ext : undefined);
      updateAttention();
    }
    return pane ? pane.render(next, matches) : { accepted: false, visible: false };
  }
  function findPane(threadId: string | null, revision: number) {
    return [...panes.values()].find(pane => pane.matches(threadId, revision));
  }

  // Only remove our own marker on a new connection, never native controls.
  for (const old of document.querySelectorAll(rootSelector + ' > ' + markerSelector)) old.remove();
  for (const old of document.querySelectorAll(rootSelector + ' > [data-codex-powertools-git]')) old.remove();
  if (navigationMount && dashboardMount && overviewMount) {
    navigation = navigationMount(open => {
      if (stopped) return;
      serial++;
      // A paused document is polled without a change listener. A trusted
      // settings action can outlive the panel that submitted it.
      if (!settingsOnly) trackerActions.length = 0;
      if (open) {
        // Stop collecting even the old values of conversation ID attributes.
        changes.disconnect();
        waiting.disconnect();
        releasePanes();
      } else if (!settingsOnly) observeComposer();
      tracker?.toggle(open);
      notify();
      schedule();
    }, schedule);
    tracker = dashboardMount(navigation.root, dashboardCSS, describe, action => {
      if (settingsOnly && (!navigation?.isOpen() || tracker?.page() !== 'settings' ||
          (action !== 'pt:check' && !action.startsWith('pt:pref:enabled:1:')))) return;
      if (!settingsOnly && action.startsWith('pt:pref:enabled:0:')) {
        if (!navigation?.isOpen() || tracker?.page() !== 'settings') return;
        // Leaving this page should cancel outstanding page actions, but not
        // a deliberate pause. Never retain an install token or account action.
        disableRequest = Number(action.split(':')[4]);
        trackerActions.length = 0;
        notify();
        return;
      }
      if (!trackerActions.includes(action)) trackerActions.push(action);
      notify();
    }, overviewMount, notify, settingsOnly);
    if (settingsOnly) navigation.setPaused(true);
    else if (initialRadar) tracker.preload(initialRadar);
  }
  if (!settingsOnly) startEnhancements();
  scope.__codexPowertoolsBridge = {
    waitForChange,
    settingsOnly(only, view) {
      if (stopped || !navigation || !tracker) throw new Error('Settings unavailable');
      renew();
      if (only !== settingsOnly) {
        settingsOnly = only;
        serial++;
        trackerActions.length = 0;
        deferUpdate = undefined;
        disableRequest = undefined;
        refreshQuota = pendingChange = false;
        waiter?.(false);
        if (only) stopEnhancements();
        else startEnhancements();
        navigation.setPaused(only);
      }
      reconcile();
      const open = navigation.isOpen();
      const ready = tracker.setMode(only, open, view);
      const action = only ? trackerActions.shift() as MaintenanceAction | undefined : undefined;
      // A closed panel intentionally keeps its old hidden settings DOM until
      // the next opening. A resume receipt confirms that this document is
      // listening again. Settings-only and handover probes also require an entry.
      const available = only ? ready && navigation.settingsAvailable() : !!account && (!open || ready);
      return { available, action };
    },
    sample(verifyMount) {
      const empty: ComposerReading = { state: 'no-composer', revision: version, threadId: null };
      if (stopped || settingsOnly || !account) return empty;
      renew();
      pendingChange = false;
      reconcile();
      const open = !!navigation?.isOpen();
      const [first, ...others] = [...panes.values()].map(pane => pane.sample());
      const page = tracker?.page() ?? 'overview';
      const pause = open && page === 'settings' && disableRequest !== undefined
        ? `pt:pref:enabled:0:${disableRequest}` as const : undefined;
      const sample = { ...(first ?? empty), panes: others.length ? others : undefined,
        deferUpdate, taskTarget: open && page === 'tasks' ? tracker?.takeTaskTarget() : undefined,
        ...(disableRequest !== undefined && !pause ? { disableRequest } : {}),
        ...(open ? {} : { refreshQuota, radarRevision: tracker?.revision() }),
        radarAvailable: navigation?.available(),
        ...(verifyMount ? { settingsAvailable: navigation?.settingsAvailable() === true } : {}),
        tracker: open ? { open, serial, action: pause ?? trackerActions.shift(), radarRevision: tracker?.revision(),
          page, usageRevision: tracker?.usageRevision(),
          localRevision: tracker?.localRevision() } : undefined,
        ownerRevision: account.ownerRevision, checkingOwner: account.checking,
        quotaEpoch: account.epoch, quotaOwner: account.takeOwner(), quotaSnapshot: account.take() };
      if (trackerActions.length) notify();
      deferUpdate = undefined;
      disableRequest = undefined;
      refreshQuota = false;
      return sample;
    },
    focusTask(threadId, revision, epoch, ownerRevision) {
      if (stopped || settingsOnly || navigation?.isOpen() || !account || account.checking ||
          epoch !== account.epoch || ownerRevision !== account.ownerRevision) return false;
      reconcile();
      return findPane(threadId, revision)?.focusTask() ?? false;
    },
    taskStatus(threadId, revision) {
      if (stopped) return null;
      reconcile();
      return findPane(threadId, revision)?.taskStatus() ?? null;
    },
    validGit(threadId, revision, seq, taskEpoch, historyVerified) {
      if (stopped) return false;
      reconcile();
      return findPane(threadId, revision)?.validGit(seq, taskEpoch, historyVerified) ?? false;
    },
    present,
    dispose,
  };
  renew();
  reconcile();
}
