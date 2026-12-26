// One controller per desktop document. A native browser tab belongs to the
// local shell, never to the shared radar cache or a background worker.
export function createRadarLinks(pane: HTMLElement) {
  const tabs = new Map<string, string>();
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.className = 'card warning';
  notice.hidden = true;
  notice.style.cssText = 'position:absolute;bottom:20px;left:50%;transform:translateX(-50%);' +
    'width:max-content;max-width:90%;padding:10px 16px;z-index:2;pointer-events:none';
  pane.append(notice);
  let timer: number | undefined, pending: string | undefined;
  let mounting: MutationObserver | undefined;
  function reset() {
    window.clearTimeout(timer);
    mounting?.disconnect();
    mounting = undefined;
    pending = undefined;
    notice.hidden = true;
  }
  function failed() {
    reset();
    notice.textContent = '未能在当前窗口显示网页。请检查 Codex 内置浏览器是否可用。';
    notice.hidden = false;
    timer = window.setTimeout(reset, 5500);
  }
  const inactive = '[hidden],[inert],[aria-hidden=true],[data-app-shell-active-page=false]';
  function visible(node: HTMLElement) {
    return !node.closest(inactive) && node.getClientRects().length > 0 &&
      node.checkVisibility?.({visibilityProperty:true}) !== false;
  }
  function tab(id: string) {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(
      '[data-app-shell-tab-controller][data-tab-id="' + id + '"] button[role=tab]:enabled'
    )].filter(visible);
    return buttons.length === 1 ? buttons[0] : undefined;
  }
  function view(id: string) {
    const views = document.querySelectorAll<HTMLElement>('webview[data-browser-sidebar-browser-tab-id="' + id + '"]');
    return views.length === 1 ? views[0] : undefined;
  }
  // The desktop keeps background webviews mounted, sometimes nearly
  // transparent for capture. Don't use one as proof of an active tab.
  function displayed(view: HTMLElement) {
    const portal = view.closest<HTMLElement>('[data-browser-sidebar-webview]') ?? view;
    const style = getComputedStyle(portal);
    const rect = view.getBoundingClientRect();
    return visible(view) && style.pointerEvents !== 'none' && Number(style.opacity) > 0.01 &&
      rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth &&
      rect.bottom > 0 && rect.top < innerHeight;
  }
  function open(url: string) {
    if (pending === url || !pane.isConnected || pane.hidden) return;
    if ((pane.getRootNode() as ShadowRoot).host?.hasAttribute('data-pt-cover-right')) return failed();
    reset();
    const previous = tabs.get(url);
    const local = previous ? view(previous) : undefined;
    const button = previous ? tab(previous) : undefined;
    // Never send an old ID to the shell. Its tab may now be in a detached
    // window. Only an attached local webview may be reused, even after a redirect.
    const reuse = previous && local && (button || displayed(local));
    if (!reuse && !crypto.randomUUID) return failed();
    const id = reuse ? previous : 'manual:' + crypto.randomUUID();
    pending = url;
    try {
      if (reuse) {
        if (button && (button.getAttribute('aria-selected') !== 'true' || !displayed(local))) button.click();
      } else {
        tabs.set(url, id);
        // The renderer's open-browser-tab handler stays in this window. No
        // conversation ID, target-window lookup or global URL matching.
        window.postMessage({ type:'open-browser-tab', browserTabId:id, initialUrl:url,
          active:true, source:'manual', initiator:'open_in_browser_bridge', presentationIntent:'split' }, '/');
      }
    } catch { failed(); return; }

    const deadline = performance.now() + 4000;
    let toggled = false, wasActive = false;
    function check() {
      window.clearTimeout(timer);
      if (!pane.isConnected || pane.hidden || !pane.getClientRects().length) return reset();
      const webview = view(id);
      const control = tab(id);
      if (webview) {
        // A close/reopen can happen before the split animation settles.
        // The attached view, rather than the pending flag, now handles reuse.
        mounting?.disconnect();
        pending = undefined;
      }
      const shown = webview && displayed(webview);
      // Codex can retain full view from a previous tab. Change the layout
      // only after this request owns the active local browser surface.
      if (control ? control.getAttribute('aria-selected') === 'true' : shown) {
        wasActive = true;
        const exits = [...document.querySelectorAll<HTMLButtonElement>(
          'button[data-app-shell-workspace-layout-toggle=right-panel][aria-pressed=true]:enabled'
        )].filter(visible);
        if (!toggled && exits.length === 1) {
          toggled = true;
          exits[0]!.click();
        } else if (!exits.length && shown &&
            webview.getBoundingClientRect().left >= (pane.getRootNode() as ShadowRoot).host.getBoundingClientRect().right - 1) {
          return reset();
        }
      } else if (wasActive && (!webview || control)) return reset();
      if (performance.now() >= deadline) return failed();
      timer = window.setTimeout(check, 80);
    }
    if (!reuse) {
      mounting = new MutationObserver(() => { if (view(id)) check(); });
      mounting.observe(document.body, { childList:true, subtree:true });
    }
    check();
  }

  function bind(node: HTMLAnchorElement, url: string) {
    if (url !== 'https://codex-resets.com/' && url !== 'https://resetbeacon.com/' &&
        !/^https:\/\/x\.com\/thsottiaux\/status\/\d{1,24}$/.test(url)) {
      node.hidden = true;
      return;
    }
    node.href = url;
    node.rel = 'noopener noreferrer';
    // Standalone downloadable previews have no desktop tab controller.
    if (location.protocol === 'file:') {
      node.target = '_blank';
      return;
    }
    node.title = '在当前窗口右侧打开';
    node.draggable = false;
    function activate(event: MouseEvent) {
      if (event.button > 1) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.isTrusted && node.isConnected && pane.contains(node)) open(url);
    }
    node.addEventListener('click', activate);
    node.addEventListener('auxclick', activate);
  }
  return { bind, reset };
}
