// Runs in the desktop renderer's main world. Keep the router and the local
// draft key inside this document. The isolated UI only receives lifecycle
// events, never a location, a conversation id, or a native object.
export function attachPanelWorkspace() {
  type Router = {
    state: { location: { key: string; pathname: string; state?: { homeDraftClientThreadId?: string } };
      navigation: { state: string }; blockers?: Map<unknown, unknown> };
    navigate(path: string | number, options?: { state: { homeDraftClientThreadId: string } }): Promise<void>;
    subscribe(listener: () => void): () => void;
  };
  type Fiber = { return?: Fiber; memoizedProps?: { value?: { router?: Router } } };
  const pages = document.querySelectorAll<HTMLElement>('[data-codex-powertools-page]');
  if (pages.length !== 1) return;
  const host = pages[0]!;
  const draft = 'client-new-thread:' + crypto.randomUUID();
  type Visit = { router: Router; from?: string; cancelled?: boolean };
  let current: Visit | undefined, last: Visit | undefined;
  let watched: Router | undefined, unsubscribe: (() => void) | undefined;
  let frame = 0, initialized = false;

  // The desktop uses an in-memory router. Its location changes before
  // React commits the new pane. Check the mounted provider as well.
  function workspace() {
    const panes = [...document.querySelectorAll<HTMLElement>(
      '[data-app-shell-main-pane] [data-app-shell-focus-area=main]'
    )].filter(el => !el.closest('[data-app-shell-active-page=false],[data-app-shell-titlebar]') &&
      el.getClientRects().length && el.getBoundingClientRect().height > 0);
    if (panes.length !== 1) return;
    const pane = panes[0]!;
    const key = Object.keys(pane).find(k => k.startsWith('__reactFiber$'));
    if (!key) return;
    let owned: boolean | undefined;
    for (let node = Reflect.get(pane, key) as Fiber | undefined; node; node = node.return) {
      const value = node.memoizedProps?.value;
      if (owned === undefined && value instanceof Map) {
        for (const scope of value.values()) {
          if (scope?.token?.__scopeBrand === 'ThreadScope') {
            owned = scope.value?.clientThreadId === draft;
            break;
          }
        }
      }
      const router = value?.router;
      if (router && typeof router.navigate === 'function' && typeof router.subscribe === 'function') {
        return { router, owned };
      }
    }
  }
  function ours(router: Router) {
    const location = router.state.location;
    return location.pathname === '/' && location.state?.homeDraftClientThreadId === draft;
  }
  function back(router: Router) {
    if (ours(router) && router.state.navigation.state === 'idle') {
      void router.navigate(-1).catch(() => {});
    }
  }
  function stop(restore: boolean) {
    const visit = current;
    current = undefined;
    cancelAnimationFrame(frame);
    if (!visit || !restore) return;
    if (ours(visit.router)) back(visit.router);
    else if (visit.from === visit.router.state.location.key) visit.cancelled = true;
  }

  // Back and Forward also visit this memory-history entry. Keep exactly
  // one listener for the life of the host, including between visits.
  function watch(router: Router, resume: string) {
    if (watched === router) return;
    unsubscribe?.();
    watched = router;
    unsubscribe = router.subscribe(() => {
      if (!host.isConnected) return unsubscribe?.();
      if (ours(router)) {
        if (current) current.from = undefined;
        else if (host.hidden && !last?.cancelled) host.dispatchEvent(new Event(resume));
      } else if (current && router.state.location.key !== current.from) {
        stop(false);
        host.dispatchEvent(new Event('pt-workspace-exit'));
      }
    });
  }
  function enter(event: Event) {
    if (current || !host.isConnected || host.hidden) return;
    const resume = (event as CustomEvent).detail;
    if (typeof resume !== 'string' || !resume.startsWith('pt-resume-')) return;
    const previous = workspace();
    if (previous?.owned === undefined) return;
    const { router } = previous;
    if (router.state.navigation.state !== 'idle' || router.state.blockers?.size) return;
    const visit: Visit = { router, from: ours(router) ? undefined : router.state.location.key };
    current = last = visit;
    watch(router, resume);
    const deadline = performance.now() + 4000;
    // Seed the first visit only. After that Codex remembers this scope's
    // collapsed state, selected tab and tool contents independently.
    const show = !initialized && [...document.querySelectorAll(
      '[data-thread-summary-panel-toggle][aria-pressed=true],button[data-app-shell-workspace-layout-toggle=main][aria-pressed=true]'
    )].some(el => !el.closest('[data-app-shell-active-page=false]') && el.getClientRects().length);
    function ready() {
      if (current !== visit || host.hidden || !host.isConnected) return;
      const active = ours(router) && workspace();
      if (active && active.router === router && active.owned) {
        visit.from = undefined;
        initialized = true;
        host.dispatchEvent(new Event('pt-workspace-ready'));
        if (show) {
          window.postMessage({ type: 'open-browser-tab', conversationId: draft, source: 'manual',
            initiator: 'side_panel_menu', presentationIntent: 'split' }, '/');
        }
      } else if (performance.now() < deadline) frame = requestAnimationFrame(ready);
      else stop(true);
    }
    frame = requestAnimationFrame(ready);
    if (!ours(router)) void router.navigate('/', { state: { homeDraftClientThreadId: draft } }).then(() => {
      // Escape/disposal can precede the first native commit. Never rewind
      // a different destination or a newer request for this same scope.
      if (last === visit && visit.cancelled) {
        visit.cancelled = false;
        back(router);
      }
    }).catch(() => {
      if (current === visit && !ours(router)) stop(false);
    });
  }
  host.addEventListener('pt-workspace-enter', enter);
  host.addEventListener('pt-workspace-back', () => stop(true));
  host.addEventListener('pt-workspace-leave', () => stop(false));
  host.addEventListener('pt-workspace-dispose', () => unsubscribe?.(), { once: true });
}
