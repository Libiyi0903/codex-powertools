import type { MetricsView } from './metrics.ts';
import type { mountMetrics } from './metrics-ui.ts';
import type { positionMetrics, overlapsNative } from './placement.ts';
import type { DesktopQuota, QuotaView } from './quota.ts';
import type { watchDesktopQuota } from './desktop-quota.ts';
import type { createQuotaUI } from './quota-ui.ts';
import type { describeQuota } from './quota-display.ts';
import type { GitAction, GitView } from './git-controller.ts';
import type { mountGit } from './git-ui.ts';

// This function runs in a named, isolated world of a local app: document.
// Keep it self-contained. It can observe composer structure, not app internals.
export type Reading = {
  state: 'identified' | 'no-composer' | 'ambiguous-composer' | 'no-thread' | 'ambiguous-thread' | 'unsupported-id';
  revision: number;
  threadId: string | null;
  refreshQuota?: boolean;
  quotaEpoch?: number;
  quotaOwner?: string;
  quotaSnapshot?: DesktopQuota;
  composerBusy?: boolean;
  gitAction?: GitAction;
};
export type Presentation = {
  revision: number; threadId: string | null; label: string | null; metrics?: MetricsView; quota?: QuotaView; git?: GitView;
  quotaEpoch?: number;
  quotaGeneration?: number;
  canMirror?: boolean;
};
export type RenderResult = { accepted: boolean; visible: boolean; mirrored?: boolean };
type Bridge = {
  sample: () => Reading;
  waitForChange: () => Promise<boolean>;
  validGit: (threadId: string, revision: number, seq: number, requireIdle: boolean) => boolean;
  present: (next: Presentation) => RenderResult;
  dispose: () => void;
};

export function installBridge(leaseMs: number, mount: typeof mountMetrics, place: typeof positionMetrics, css: string,
    createQuota: typeof createQuotaUI, describe: typeof describeQuota, gitMount: typeof mountGit, gitCSS: string,
    overlap: typeof overlapsNative, watchQuota: typeof watchDesktopQuota, bindingSalt?: string): void {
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

  function composerBusy() {
    if (!owner || owner.matches('[aria-busy="true"]') || owner.querySelector('[aria-busy="true"]')) return true;
    return [...owner.querySelectorAll<HTMLElement>('button,[role=button]')].some(button => {
      const label = [button.getAttribute('aria-label'), button.title, button.dataset.testid].join(' ');
      return /\bstop\b|\binterrupt\b|停止|中断|终止/i.test(label) && visible(button);
    });
  }

  function reconcile() {
    const elements = [...document.querySelectorAll<HTMLElement>(rootSelector + ',' + activeSelector)].filter(visible);
    // An outgoing page can keep a full-size composer outside the viewport.
    // Check only the root here. A tall attachment can push the editor itself
    // offscreen inside the current composer without moving its footer.
    const roots = elements.filter(el => {
      if (!el.matches(rootSelector)) return false;
      const b = el.getBoundingClientRect();
      return b.height > 0 && b.right > 0 && b.left < innerWidth && b.bottom > 0 && b.top < innerHeight;
    });
    const nextOwner = roots.length === 1 ? roots[0]! : null;
    const editors = nextOwner ? [...nextOwner.querySelectorAll<HTMLElement>(editorSelector)].filter(visible) : [];
    const nextEditor = editors.length === 1 ? editors[0]! : null;
    let id: string | null = null;
    let state: Reading['state'] = 'no-composer';
    if (roots.length > 1 || editors.length > 1) state = 'ambiguous-composer';
    else if (nextOwner && nextEditor) {
      // The home composer can keep its previous ID until the next render.
      // Only the composer's own portal identifies a thread. An empty portal
      // is a draft, even if an outgoing page still has a valid ID.
      const portals = nextOwner.getAttribute(placementAttribute) === 'home' ? [] :
        [...nextOwner.children].filter(el => el.matches(portalSelector));
      const ids = new Set(portals.map(el => el.getAttribute(idAttribute)?.trim().toLowerCase() || ''));
      const candidate = [...ids][0];
      if (ids.size > 1) state = 'ambiguous-thread';
      else if (!candidate) state = 'no-thread';
      else if (!threadIdPattern.test(candidate)) state = 'unsupported-id';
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
    if (nextOwner !== owner || nextEditor !== editor || id !== reading.threadId || state !== reading.state) {
      clear();
      owner = nextOwner;
      editor = nextEditor;
      reading = { state, revision: reading.revision + 1, threadId: id };
    }
    if ((marker && marker.parentElement !== owner) || (git && !git.connected())) {
      clear();
      reading.revision++;
    }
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
  function structureChanged(r: MutationRecord) {
    if (r.attributeName) {
      if (r.attributeName === activeAttribute || r.attributeName === sidebarId) {
        return r.target instanceof Element && r.target.matches(activeSelector) &&
          r.oldValue !== r.target.getAttribute(r.attributeName);
      }
      return r.attributeName === 'data-codex-composer-root' ||
        (r.attributeName === 'contenteditable' && owner?.contains(r.target));
    }
    // A detached composer/editor was already detected by the caller. Don't
    // walk entire discarded transcripts when switching away from a long chat.
    return [...r.addedNodes].some(node => node instanceof Element &&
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
  changes.observe(document.documentElement, {
    subtree: true, childList: true, attributeOldValue: true,
    attributeFilter: [idAttribute, placementAttribute, portalAttribute, 'data-codex-composer-root',
      'contenteditable', activeAttribute, sidebarId],
  });
  addEventListener('resize', schedule);
  addEventListener('scroll', onScroll, true);
  addEventListener('pagehide', dispose, { once: true });
  const account = watchQuota(bindingSalt, () => {
    refreshQuota = false;
    shownQuota = { state: 'loading' };
    widget?.update(shownMetrics, shownQuota);
  }, notify);

  function renew() {
    window.clearTimeout(lease);
    lease = window.setTimeout(dispose, leaseMs);
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    account.dispose();
    waiter?.(false);
    window.clearTimeout(lease);
    changes.disconnect();
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', schedule);
    removeEventListener('pagehide', dispose);
    cancelAnimationFrame(frame);
    clear();
    delete scope.__codexPowertoolsP1;
  }
  function present(next: Presentation): RenderResult {
    reconcile();
    const draft = reading.state === 'no-thread';
    if (stopped || !owner || !editor || (!draft && reading.state !== 'identified') ||
        next.revision !== reading.revision || next.threadId !== reading.threadId) {
      return { accepted: false, visible: false };
    }
    const bound = !draft && !!next.label;
    if (!bound && !next.quota) {
      clear();
      return { accepted: true, visible: false };
    }
    if (!marker) {
      marker = document.createElement('span');
      marker.dataset.codexPowertools = 'p1';
      widget = mount(marker, css, createQuota, describe, () => { refreshQuota = true; notify(); });
      owner.appendChild(marker);
      watchControls();
    }
    shownMetrics = bound ? next.metrics : undefined;
    if ((next.quotaEpoch ?? 0) === account.epoch && account.acceptGeneration(next.quotaGeneration ?? 0)) {
      const view = next.quota ?? { state: 'unavailable' };
      if (next.canMirror) {
        shownQuota = account.project(view);
        if (shownQuota.state === 'ready') shownQuota = { ...shownQuota, mirrored: account.mirrored };
      }
      else {
        account.project({ state: 'loading' }); // Revoke any previous calibration.
        shownQuota = view;
      }
    }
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
    return { accepted: true, visible: shown, mirrored: account.mirrored };
  }

  // Only remove our own marker on a new connection, never native controls.
  for (const old of document.querySelectorAll(rootSelector + ' > ' + markerSelector)) old.remove();
  for (const old of document.querySelectorAll(rootSelector + ' > [data-codex-powertools-git]')) old.remove();
  scope.__codexPowertoolsP1 = {
    waitForChange,
    sample() {
      if (stopped) return { state: 'no-composer', revision: reading.revision, threadId: null };
      renew();
      pendingChange = false;
      reconcile();
      const sample = { ...reading, refreshQuota, gitAction, composerBusy: !reading.threadId || composerBusy(),
        quotaEpoch: account.epoch, quotaOwner: account.takeOwner(), quotaSnapshot: account.take() };
      refreshQuota = false;
      gitAction = undefined;
      return sample;
    },
    validGit(threadId, revision, seq, requireIdle) {
      reconcile();
      return !stopped && !!git && seq === gitSeq && reading.threadId === threadId && reading.revision === revision &&
        git.active(requireIdle) && (!requireIdle || !composerBusy());
    },
    present,
    dispose,
  };
  renew();
}
