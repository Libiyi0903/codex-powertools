import type { UpdateNotice } from '../../contracts/maintenance.ts';

// Serialized into the same isolated world as the composer widgets. The page
// belongs to the document, including when the composer is absent or replaced.
export function mountNavigation(onToggle: (open: boolean) => void, schedule: () => void) {
  const host = document.createElement('div');
  host.dataset.codexPowertoolsPage = '';
  host.hidden = true;
  // Above the page toolbar (30), below the app menu (40), sidebar (42)
  // and native menus portalled to the body (50) in Desktop 26.1215.
  host.style.cssText = 'display:none;position:fixed;z-index:35;isolation:isolate;pointer-events:auto;-webkit-app-region:no-drag';
  const shadow = host.attachShadow({ mode: 'closed' });
  const root = document.createElement('div');
  root.dataset.ptRoot = '';
  root.tabIndex = -1;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Powertools');
  root.style.cssText = 'width:100%;height:100%;overscroll-behavior:contain;outline:none';
  shadow.append(root);

  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.codexPowertoolsNav = '';
  button.setAttribute('aria-expanded', 'false');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'flex:none;stroke:currentColor;stroke-width:2;fill:none';
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d',
    'M3 6h10 M15 3v6 M15 6h6 ' +
    'M3 12h5 M8 9v6 M10 12h11 ' +
    'M3 18h6 M11 15v6 M11 18h10');
  svg.append(path);
  const title = document.createTextNode('Powertools');
  const attention = document.createElement('span');
  attention.style.cssText = 'margin-inline-start:auto;font:inherit;font-size:11px;font-weight:600;white-space:nowrap;color:light-dark(#96500d,#ffc181)';
  let showTasks: (() => void) | undefined;
  button.append(svg, title);
  const style = document.createElement('style');
  style.textContent = `
    button[data-codex-powertools-nav] {
      display:flex;align-items:center;flex:none;box-sizing:border-box;width:100%;min-width:0;
      text-align:start;border:none;background:transparent;cursor:pointer;user-select:none;color:var(--pt-row);
      -webkit-app-region:no-drag;pointer-events:auto;overflow:hidden;
    }
    button[data-codex-powertools-nav]:hover {
      background:var(--color-background-secondary-ghost-hover, color-mix(in srgb,currentColor 6%,transparent));
    }
    button[data-codex-powertools-nav][aria-current=page] {
      background:var(--color-token-interactive-bg-secondary-selected, color-mix(in srgb,currentColor 9%,transparent));
      color:var(--color-text-primary,var(--pt-row));font-weight:500!important;
    }
    button[data-codex-powertools-nav]:focus-visible {outline:2px solid Highlight;outline-offset:-2px}
    body:has(> [data-codex-powertools-page][data-pt-cover-right]:not([hidden]))
      :is([data-app-shell-focus-area=right-panel],[data-browser-sidebar-webview]) {
      visibility:hidden!important;pointer-events:none!important;
    }
    :is(aside,[data-sidebar-navigation-root]):has(button[data-codex-powertools-nav][aria-current=page])
      :is([data-app-action-sidebar-thread-active=true],[data-sidebar-destination][aria-current=page],
          [data-sidebar-primary-navigation] [aria-current=page]):not([data-codex-powertools-nav],:hover,:focus-visible) {
      background-color:transparent!important;
    }
  `;

  const groups = '[data-sidebar-primary-navigation],[data-sidebar-nav-list],aside nav,aside[role=navigation]';
  const destinations = '[data-sidebar-destination],[data-app-action-sidebar-thread-row],[data-sidebar-archive-thread-id]';
  const panes = ['[data-app-shell-main-pane]', '[data-app-shell-main-surface]', 'main,[role=main]'];
  const mainArea = '[data-app-shell-focus-area=main]';
  const rightArea = '[data-app-shell-focus-area=right-panel]';
  const panelToggle = 'button[data-app-shell-workspace-layout-toggle=main]';
  const fullToggle = 'button[data-app-shell-workspace-layout-toggle=right-panel][aria-pressed=true]:enabled';
  const resumeEvent = 'pt-resume-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
  let independent = false;
  let layout: 'entering' | 'restoring' | 'interactive' = 'entering';
  // Codex also sets tab-row on plain page toolbars. Only the shell's
  // full tab strip or a row with actual tab controls needs reserved space.
  const tabControls = '[role=tab],[data-app-shell-tab-strip-controller],[data-app-shell-titlebar-strip]';
  const tabRow = '[data-app-shell-tab-row]:is([data-app-shell-titlebar],[role=tablist],' +
    tabControls + ',:has(' + tabControls + '))';
  const windowBars = '[data-app-shell-titlebar],' + tabRow;
  const pageTitle = '[data-app-shell-main-titlebar]';
  const blocked = new Set<HTMLElement>();
  const hidden = '[hidden],[aria-hidden=true],[data-sidebar-collapsed]:not([data-sidebar-collapsed=false]),' +
    '[inert]:not([data-codex-powertools-inert])';
  const excluded = '[data-sidebar-archive-thread-id],[data-app-action-sidebar-thread-row],[data-app-action-sidebar-section],' +
    '[data-sidebar-archive-chatgpt-id],[contenteditable],[role=menu],[role=dialog],[data-codex-composer-root],article,[role=log],' +
    '[data-message-id],[data-turn-key],' + rightArea;
  const rowSelector = 'button,a,[role=button],[data-sidebar-destination]';
  const moreLabel = /^(更多|More)$/i;
  let active: HTMLElement | undefined;
  let stopped = false, composing = false;
  let restore: (() => void) | undefined;
  let lastStyle = '';

  function visible(el: HTMLElement, sidebarRow = false) {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth &&
      (sidebarRow || (rect.bottom > 0 && rect.top < innerHeight)) && !el.closest(hidden) &&
      getComputedStyle(el).visibility === 'visible' && el.checkVisibility?.({ opacityProperty: true }) !== false;
  }

  function findMore() {
    // In 26.1215 the More control may have no destination id. Restrict the
    // localized fallback to primary navigation, never a thread named More.
    let found: { more: HTMLElement; row: HTMLElement } | undefined;
    for (const group of document.querySelectorAll<HTMLElement>(groups)) {
      if (group.closest(excluded) || group.closest('[data-app-shell-sidebar-open=false]')) continue;
      if (getComputedStyle(group).display !== 'contents' && !visible(group, true)) continue;
      for (const el of group.querySelectorAll<HTMLElement>(rowSelector)) {
        if (el === button || el === found?.more || el.closest(excluded)) continue;
        if (el.dataset.sidebarDestination !== 'more' &&
            !moreLabel.test(el.getAttribute('aria-label')?.trim() ?? '') &&
            !moreLabel.test(el.textContent?.trim() ?? '') &&
            ![...el.querySelectorAll('span')].some(s => moreLabel.test(s.textContent?.trim() ?? ''))) continue;
        // A scrolled row keeps its space. Only collapse/occlusion of the
        // navigation itself should detach the entry.
        if (!visible(el, true)) continue;
        if (found) return;
        const side = el.closest('[data-sidebar-navigation-root],aside') ?? group;
        const headings = side.querySelectorAll<HTMLElement>('[data-app-action-sidebar-section-heading],h2,h3,[role=heading]');
        for (const heading of headings) {
          const label = heading.dataset.appActionSidebarSectionHeading || heading.textContent || '';
          if (/^(置顶|Pinned)$/i.test(label.trim()) && visible(heading, true) &&
              !(el.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
        }
        let row = el;
        while (row.parentElement && !row.parentElement.matches(groups) && row.parentElement.children.length === 1) {
          row = row.parentElement;
        }
        found = { more: el, row };
      }
    }
    return found;
  }

  function align(more: HTMLElement) {
    // Read the actual row metrics. Don't clone a native control, its action
    // attributes or destination id into the client's keyboard navigation.
    const row = getComputedStyle(more);
    const text = [...more.querySelectorAll('span')].find(s => moreLabel.test(s.textContent?.trim() ?? ''));
    const font = text ? getComputedStyle(text) : row;
    const icon = more.querySelector('svg,.icon-leading-slot')?.getBoundingClientRect();
    const rect = more.getBoundingClientRect();
    const size = icon?.width || parseFloat(font.fontSize) * 1.15;
    const start = icon?.width ? (icon.left - rect.left) + 'px' : row.paddingInlineStart;
    const gap = text && icon?.width ? Math.max(0, text.getBoundingClientRect().left - icon.right) + 'px' :
      'var(--spacing-nav-row-content, .6em)';
    const css = `font:${font.fontWeight} ${font.fontSize}/${font.lineHeight} ${font.fontFamily};
      letter-spacing:${font.letterSpacing};--pt-row:${font.color};height:${rect.height}px;
      border-radius:${row.borderRadius};padding:0 ${row.paddingInlineEnd} 0 ${start};margin:${row.margin};gap:${gap}`;
    if (lastStyle !== css) {
      button.style.cssText = css;
      lastStyle = css;
    }
    if (svg.style.width !== size + 'px') svg.style.width = svg.style.height = size + 'px';
  }

  function fullPane() {
    const full = [...document.querySelectorAll<HTMLElement>(
      '[data-app-shell-main-pane]:is([data-app-shell-right-panel-full-width=true],[data-app-shell-workspace-layout=full])'
    )].filter(el => !el.closest('[data-app-shell-active-page=false],' + hidden) && el.getBoundingClientRect().height > 0);
    return full.length === 1 ? full[0]! : null;
  }

  function mainPane(full = fullPane()) {
    // A maximized tool can leave the chat pane at zero width. Its outer
    // surface still bounds the workspace, including on browser Forward.
    const surface = full?.closest<HTMLElement>('[data-app-shell-main-surface]');
    if (surface && visible(surface) && !surface.contains(button) && !surface.querySelector('[data-sidebar-navigation-root]')) {
      return surface;
    }
    for (const selector of panes) {
      const candidates = document.querySelectorAll<HTMLElement>(selector);
      if (!candidates.length) continue;
      const matches = [...candidates].filter(el =>
        !el.contains(button) && !el.closest(excluded) && visible(el));
      const pane = matches[0]!;
      if (matches.length !== 1 || pane.querySelector('[data-sidebar-navigation-root]')) return;
      // The shell owns the split, even on pages without a composer. Never
      // expand over the right pane while the left area is being resized.
      const areas = [...pane.querySelectorAll<HTMLElement>(mainArea)]
        .filter(el => !el.closest(rightArea + ',' + windowBars));
      if (!areas.length) return pane.querySelector(rightArea) ? undefined : pane;
      const shown = areas.filter(el => visible(el));
      if (shown.length === 1) return shown[0];
      return;
    }
  }

  // The host is a body sibling of the app, so it does not inherit tokens
  // scoped to the active pane. Ignore hidden copies of the shell.
  function paneTheme(pane: HTMLElement) {
    const css = getComputedStyle(pane);
    function color(name: string) {
      const value = css.getPropertyValue(name).trim();
      return value && value !== 'transparent' && CSS.supports('color', value) ? value : '';
    }
    const surface = color('--color-surface') || color('--app-color-background-surface');
    const cardColor = color('--color-surface-card') || color('--app-color-background-card');
    const marker = pane.closest('.dark,.light,[data-theme=dark],[data-theme=light]');
    let dark = marker ? marker.matches('.dark,[data-theme=dark]') :
      css.colorScheme === 'dark' ? true : css.colorScheme === 'light' ? false : undefined;
    // Back even translucent theme colors with an opaque surface, never the
    // transcript. Without tokens use the nearest solid native background.
    let backing = '';
    for (let el: HTMLElement | null = pane; el; el = el.parentElement) {
      const bg = getComputedStyle(el).backgroundColor;
      const rgb = bg.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
      if (!rgb) continue;
      backing = bg;
      dark ??= +rgb[1]! * .21 + +rgb[2]! * .72 + +rgb[3]! * .07 < 130;
      break;
    }
    dark ??= matchMedia('(prefers-color-scheme:dark)').matches;
    backing ||= dark ? '#181818' : '#fff';
    return { css, surface, cardColor, dark, backing };
  }
  function syncTheme(pane: HTMLElement) {
    const { surface, cardColor, dark, backing } = paneTheme(pane);
    host.style.backgroundColor = backing;
    root.style.setProperty('--pt-surface', surface || backing);
    root.style.setProperty('--pt-card', cardColor);
    root.classList.toggle('dark', dark);
  }

  function position(pane: HTMLElement) {
    const rect = pane.getBoundingClientRect();
    // The panel can start below the page toolbar. Keep its horizontal
    // bounds (split view), but cover the page from the top of its surface.
    const surface = pane.closest<HTMLElement>('[data-app-shell-main-surface]');
    let top = Math.max(0, surface && visible(surface) ? surface.getBoundingClientRect().top : rect.top);
    const left = Math.max(0, rect.left);
    const covering = host.hasAttribute('data-pt-cover-right');
    const right = covering ? innerWidth : Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    for (const title of document.querySelectorAll<HTMLElement>(windowBars)) {
      if (!visible(title)) continue;
      // With a separate Windows menu, the shell header itself can span
      // the page toolbar. Only a real tab strip needs space in that row.
      if (title.matches('[data-app-shell-application-menu-bar=true]') &&
          !title.matches(tabRow) && title.querySelector(pageTitle)) continue;
      if (title.closest(rightArea)) continue;
      const r = title.getBoundingClientRect();
      if (r.right > left && r.left < right && r.top <= top) top = Math.max(top, r.bottom);
    }
    if (top >= bottom || left >= right) return false;
    if (button.isConnected) {
      const nav = button.getBoundingClientRect();
      if (nav.right > left && nav.left < right && nav.bottom > top && nav.top < bottom) return false;
    }
    Object.assign(host.style, { top: top + 'px', left: left + 'px', width: right - left + 'px', height: bottom - top + 'px' });
    // The page title can be portalled outside the pane and span both sides
    // of the divider. Only make controls under this page inert.
    const covered = new Set<HTMLElement>();
    protect(pane, covered);
    if (covering) {
      for (const node of document.querySelectorAll<HTMLElement>(rightArea + ',[data-browser-sidebar-webview]')) {
        if (!node.parentElement?.closest(rightArea)) covered.add(node);
      }
    }
    const show = independent && !!closedPanelToggle();
    root.toggleAttribute('data-pt-show-tools', show);
    function coverTitle(title: HTMLElement) {
      if (!visible(title) || title.closest(tabRow + ',' + rightArea)) return;
      const r = title.getBoundingClientRect();
      if (r.bottom <= top || r.top >= bottom || r.right <= left || r.left >= right) return;
      if (r.top >= top && r.bottom <= bottom && r.left >= left - 1 && r.right <= right + 1) {
        protect(title, covered);
      } else {
        for (const child of title.children) if (child instanceof HTMLElement) coverTitle(child);
      }
    }
    for (const title of document.querySelectorAll<HTMLElement>(pageTitle)) {
      coverTitle(title);
    }
    for (const node of blocked) if (!covered.has(node)) release(node);
    for (const node of covered) {
      if (!node.inert) {
        node.dataset.codexPowertoolsInert = '';
        node.inert = true;
      }
      blocked.add(node);
    }
    return true;
  }

  function saveFocus(pane: HTMLElement) {
    const focus = document.activeElement;
    const selection = document.getSelection();
    const range = selection?.rangeCount && focus?.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null;
    const scroll = [...pane.querySelectorAll('[data-app-action-timeline-scroll]'), pane].map(el =>
      ({ el, top: el.scrollTop, left: el.scrollLeft }));
    return () => {
      if (focus instanceof HTMLElement && focus !== document.body && focus.isConnected) {
        focus.focus({ preventScroll: true });
        if (selection && range && focus.contains(range.commonAncestorContainer)) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } else button.focus({ preventScroll: true });
      for (const { el, top, left } of scroll) if (el.isConnected) el.scrollTo(left, top);
    };
  }

  // Some versions put the title bar inside the main surface. Apply inert
  // only to its sibling branches, preserving native window controls.
  function protect(pane: HTMLElement, covered: Set<HTMLElement>) {
    if (pane.matches(windowBars + ',' + rightArea)) return;
    if (pane.inert && !pane.hasAttribute('data-codex-powertools-inert')) return;
    if (pane.querySelector(windowBars + ',' + rightArea)) {
      for (const child of pane.children) if (child instanceof HTMLElement) protect(child, covered);
    } else covered.add(pane);
  }

  function release(node: HTMLElement) {
    blocked.delete(node);
    if (!node.hasAttribute('data-codex-powertools-inert')) return;
    node.inert = false;
    delete node.dataset.codexPowertoolsInert;
  }

  function close(restoreFocus = true) {
    if (!active) return;
    const pane = active;
    active = undefined;
    resize.unobserve(pane);
    host.hidden = true;
    host.style.display = 'none';
    host.style.visibility = '';
    host.removeAttribute('data-pt-cover-right');
    independent = false;
    host.dispatchEvent(new Event(restoreFocus ? 'pt-workspace-back' : 'pt-workspace-leave'));
    button.removeAttribute('aria-current');
    button.setAttribute('aria-expanded', 'false');
    for (const node of blocked) release(node);
    // A shell replacement can clone our marker immediately before close.
    for (const node of document.querySelectorAll<HTMLElement>('[data-codex-powertools-inert]')) release(node);
    if (restoreFocus && pane.isConnected) restore?.();
    restore = undefined;
    onToggle(false);
  }

  function toggle(event: MouseEvent) {
    event.stopPropagation();
    if (stopped || !event.isTrusted || composing) return;
    if (active && host.style.visibility === 'hidden') {
      layout = 'entering';
      reconcile();
      root.focus({ preventScroll: true });
      if (event.target === attention) showTasks?.();
      return;
    }
    if (event.target === attention && showTasks) {
      if (active || openPage(event)) showTasks();
      return;
    }
    if (active) return close();
    openPage(event);
    if (active && event.detail === 0 && showTasks) showTasks();
  }

  function openPage(event?: MouseEvent) {
    if (event && findMore()?.row.nextElementSibling !== button) return;
    const pane = mainPane();
    if (!pane || pane.inert) return;
    const focus = saveFocus(pane);
    // Never expose a conversation's summary, tabs or portalled webview
    // while the native renderer switches to the dashboard workspace.
    host.toggleAttribute('data-pt-cover-right', location.protocol === 'app:' ||
      [...document.querySelectorAll<HTMLElement>(rightArea)].some(el => visible(el)));
    if (!position(pane)) return;
    syncTheme(pane);
    restore = focus;
    active = pane;
    layout = 'entering';
    button.setAttribute('aria-current', 'page');
    button.setAttribute('aria-expanded', 'true');
    host.hidden = false;
    host.style.display = 'block';
    onToggle(true);
    host.dispatchEvent(new CustomEvent('pt-workspace-enter', { detail: resumeEvent }));
    // 鼠标打开时聚焦页面容器，避免把选中的标签绘制成键盘焦点。
    const selectedTab = event?.detail === 0 ? root.querySelector<HTMLElement>(
      '[role=tablist]:not([hidden]) [role=tab][aria-selected=true]') : null;
    (selectedTab ?? root).focus({ preventScroll: true });
    resize.observe(pane);
    return true;
  }

  const controller = new AbortController();
  const { signal } = controller;
  function closedPanelToggle() {
    const toggles = [...document.querySelectorAll<HTMLButtonElement>(panelToggle + '[aria-pressed=false]:enabled')]
      .filter(el => !el.closest('[data-app-shell-active-page=false]') && visible(el));
    return toggles.length === 1 ? toggles[0] : undefined;
  }
  host.addEventListener('pt-workspace-ready', () => {
    if (!active) return;
    independent = true;
    reconcile();
  }, { signal });
  // Native layout and toolbar can arrive after the workspace commit.
  // Interacting with the dashboard itself doesn't request native full view.
  function interacted(event: Event) {
    if (!independent || !event.isTrusted || host.hasAttribute('data-pt-cover-right')) return;
    if (event.target !== host || (event instanceof KeyboardEvent && (event.ctrlKey || event.metaKey || event.altKey))) {
      layout = 'interactive';
    }
  }
  addEventListener('pointerdown', interacted, { signal, capture: true });
  addEventListener('keydown', interacted, { signal, capture: true });
  host.addEventListener('pt-workspace-exit', () => close(false), { signal });
  host.addEventListener(resumeEvent, () => {
    if (!active && !stopped) openPage();
  }, { signal });
  root.addEventListener('pt-show-tools', () => {
    if (independent && active) closedPanelToggle()?.click();
  }, { signal });
  // A non-modal menu can leave focus on its trigger. Check visible native
  // surfaces on Escape only, including portals outside the sidebar.
  const nativePopup = '[role=menu],[role=dialog],[role=alertdialog],[role=listbox],dialog[open],:popover-open';
  function nativePopupOpen() {
    for (const el of document.querySelectorAll<HTMLElement>(nativePopup)) {
      if (!el.closest('[inert],[data-state=closed]') && visible(el)) return true;
    }
    return false;
  }
  // A public release notice lives outside the hidden dashboard. It never
  // takes focus from the editor, and it cannot initiate a download.
  let card: HTMLElement | undefined;
  let shown = '', handled = '';
  const noticeGap = 18;
  const noticeTargets = new Set<HTMLElement>();
  const noticeResize = new ResizeObserver(positionNotice);
  function removeNotice() {
    noticeResize.disconnect();
    noticeTargets.clear();
    card?.remove();
    card = undefined;
    shown = '';
  }
  function positionNotice() {
    if (!card) return;
    // The notice belongs to the viewport. Include the other side of a split,
    // but ignore composers covered by the dashboard.
    const boxes = [...noticeTargets].filter(el => !el.closest('[inert]') && visible(el))
      .map(el => el.getBoundingClientRect()).sort((a, b) => b.bottom - a.bottom);
    const right = innerWidth - noticeGap;
    // Use the gutter when there's room for a readable card. Measure the
    // wrapped text at that width without observing our own size changes.
    let width = Math.min(332, right - noticeGap);
    for (const box of boxes) {
      const beside = Math.floor(right - box.right - noticeGap);
      if (beside >= 300) width = Math.min(width, beside);
    }
    card.style.width = width + 'px';
    const height = card.getBoundingClientRect().height;
    let bottom = innerHeight - noticeGap;
    // Work upward from the composer to the Git toolbar floating above it.
    for (const box of boxes) {
      if (box.right <= right - width - noticeGap || box.top >= bottom + noticeGap ||
          box.bottom <= bottom - height - noticeGap) continue;
      bottom = box.top - noticeGap;
    }
    card.style.bottom = innerHeight - bottom + 'px';
    card.style.visibility = bottom - height >= noticeGap ? 'visible' : 'hidden';
  }
  function syncNotice() {
    const pane = active ?? mainPane();
    if (!card || !pane || !card.isConnected || !button.isConnected) return removeNotice();
    const { css, dark, backing } = paneTheme(pane);
    card.toggleAttribute('data-dark', dark);
    card.style.fontFamily = getComputedStyle(button).fontFamily;
    card.style.setProperty('--pt-backing', backing);
    // The notification is a body sibling. Mirror only the theme properties
    // it needs from the active Codex surface, including per-window overrides.
    for (const name of ['--color-surface-elevated', '--color-surface-card', '--app-color-background-elevated-primary-opaque',
      '--color-text-primary', '--color-text-secondary', '--app-color-border', '--shadow-popover-overlay',
      '--color-background-primary-solid', '--color-background-primary-solid-hover', '--color-text-primary-solid',
      '--color-background-secondary-ghost-hover', '--radius-button-action', '--radius-2xl', '--text-sm', '--text-base']) {
      card.style.setProperty(name, css.getPropertyValue(name).trim());
    }
    const targets = [...document.querySelectorAll<HTMLElement>('[data-codex-composer-root],[data-codex-powertools-git]')];
    for (const el of noticeTargets) if (!targets.includes(el)) {
      noticeResize.unobserve(el);
      noticeTargets.delete(el);
    }
    for (const el of targets) if (!noticeTargets.has(el)) {
      noticeTargets.add(el);
      noticeResize.observe(el);
    }
    positionNotice();
  }
  function notice(item: UpdateNotice | null, review: (version: string) => void, later: (version: string) => void) {
    if (!item || stopped || !button.isConnected || !document.hasFocus() || nativePopupOpen()) return removeNotice();
    const key = item.channel + '/' + item.version;
    if (handled === key) return removeNotice();
    if (!card || shown !== key) {
      removeNotice();
      card = document.createElement('div');
      shown = key;
      card.dataset.codexPowertoolsUpdate = '';
      card.style.cssText = 'position:fixed;right:' + noticeGap + 'px;' +
        'overflow:auto;z-index:39;isolation:isolate;-webkit-app-region:no-drag';
      const content = card.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        :host{color-scheme:light;--ink:var(--color-text-primary,light-dark(#181818,#f5f5f5));
          --paper:var(--app-color-background-elevated-primary-opaque,var(--color-surface-elevated,var(--color-surface-card,light-dark(#fff,#2b2b2b))));
          border-radius:var(--radius-2xl,16px);background:var(--pt-backing);color:var(--ink);text-align:left;
          box-shadow:var(--shadow-popover-overlay,0 2px 6px #0000000a,0 8px 24px light-dark(#00000014,#0004))}
        :host([data-dark]){color-scheme:dark}
        section{display:grid;grid-template-columns:18px minmax(0,1fr) 22px;gap:4px 10px;border-radius:inherit;
          border:1px solid var(--app-color-border,light-dark(#00000017,#ffffff20));background:var(--paper);
          padding:15px 15px 12px;color:inherit;font-size:var(--text-sm,13px);line-height:1.5;overflow-wrap:anywhere}
        section>svg{align-self:start;margin-top:2px}
        strong{font-size:var(--text-base,14px);font-weight:600;line-height:1.5}
        p{grid-column:2/-1;margin:0;color:var(--color-text-secondary,light-dark(#656565,#b5b5b5));text-wrap:pretty}
        footer{grid-column:1/-1;display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;margin-top:9px}
        button{font:inherit;font-weight:500;color:inherit;background:transparent;cursor:pointer;border:0;
          border-radius:var(--radius-button-action,10px);min-height:30px;padding:5px 12px}
        button:hover{background:var(--color-background-secondary-ghost-hover,light-dark(#0001,#fff1))}
        .dismiss{display:grid;place-items:center;align-self:start;justify-self:end;width:28px;height:28px;
          min-height:0;padding:0;margin:-4px -6px -3px 0;color:var(--color-text-secondary,light-dark(#656565,#b5b5b5))}
        .dismiss:hover{color:var(--ink)}
        footer button:last-child{background:var(--color-background-primary-solid,var(--ink));color:var(--color-text-primary-solid,light-dark(white,#181818))}
        footer button:last-child:hover{background:var(--color-background-primary-solid-hover,light-dark(#333,#ddd))}
        button:active{opacity:.8}button:focus-visible{outline:2px solid Highlight;outline-offset:2px}`;
      const box = document.createElement('section');
      box.setAttribute('aria-label', 'Powertools 更新');
      const title = document.createElement('strong');
      title.setAttribute('role', 'status');
      title.textContent = 'Powertools ' + (item.channel === 'main' ? '正式版' : '测试版') + ' v' + item.version + ' 可用';
      const detail = document.createElement('p');
      detail.textContent = item.source ? '安装发行包后会暂停源码热更新。' : '可在设置中查看更新说明，确认后再安装。';
      const makeAction = (kind: 'dismiss' | 'later' | 'review') => {
        const action = document.createElement('button');
        action.type = 'button';
        action.onmousedown = event => event.preventDefault();
        action.onclick = event => {
          event.stopPropagation();
          if (!event.isTrusted || stopped || composing || shown !== key) return;
          if (kind === 'review' && !active && !openPage(event)) return;
          handled = key;
          removeNotice();
          if (kind === 'review') review(item.version);
          if (kind === 'later') later(item.version);
        };
        return action;
      };
      const dismiss = makeAction('dismiss');
      dismiss.className = 'dismiss';
      dismiss.title = '关闭更新提示';
      dismiss.setAttribute('aria-label', dismiss.title);
      const cross = svg.cloneNode(false) as SVGSVGElement;
      cross.style.width = cross.style.height = '16px';
      cross.style.strokeLinecap = 'round';
      const lines = document.createElementNS(svg.namespaceURI, 'path');
      lines.setAttribute('d', 'M5 5l14 14M19 5 5 19');
      cross.append(lines);
      dismiss.append(cross);
      const actions = document.createElement('footer');
      const defer = makeAction('later');
      defer.textContent = '稍后';
      const update = makeAction('review');
      update.textContent = '现在更新';
      actions.append(defer, update);
      const mark = svg.cloneNode(true) as SVGSVGElement;
      mark.style.width = mark.style.height = '18px';
      box.append(mark, title, dismiss, detail, actions);
      content.append(style, box);
      document.body.append(card);
    }
    syncNotice();
  }
  button.addEventListener('mousedown', e => e.preventDefault(), { signal });
  button.addEventListener('click', toggle, { signal });
  for (const type of ['keydown', 'keyup', 'beforeinput', 'input']) {
    host.addEventListener(type, e => {
      // An Escape handed to native UI must also reach its bubble listeners.
      if (e instanceof KeyboardEvent && e.key === 'Escape') return;
      e.stopPropagation();
    }, { signal });
  }
  addEventListener('compositionstart', () => { composing = true; }, { signal, capture: true });
  addEventListener('compositionend', () => { composing = false; }, { signal, capture: true });
  addEventListener('keydown', e => {
    if (!active || !e.isTrusted || e.key !== 'Escape' || composing || e.isComposing) return;
    if (e.defaultPrevented || (e.target instanceof Element && e.target.closest(rightArea)) ||
        root.querySelector('select:open,[role=combobox][aria-expanded=true],.pt-confirm:not([hidden])') ||
        nativePopupOpen()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const dragging = root.querySelector('.pill[data-dragging]');
    if (dragging) {
      dragging.dispatchEvent(new Event('cancel'));
      return;
    }
    close();
  }, { signal, capture: true });
  // Only a deliberate destination change leaves this page. A split handle
  // can emit a trusted click on release, as can controls in the right pane.
  addEventListener('click', e => {
    if (!active || independent || !e.isTrusted || !(e.target instanceof Element) || e.target === host || button.contains(e.target) ||
        e.target.closest(rightArea + ',[role=separator]')) return;
    const tab = e.target.closest('[role=tab]');
    if (e.target.closest(destinations) || e.target.closest(rowSelector)?.closest(groups) ||
        (tab?.closest(windowBars) && tab.getBoundingClientRect().left < host.getBoundingClientRect().right)) {
      close(false);
    }
  }, { signal, capture: true });

  const resize = new ResizeObserver(entries => {
    // Follow a live drag before paint, without waiting another animation frame.
    if (active && entries.some(e => e.target === active) && visible(active)) position(active);
    if (entries.some(e => e.target !== active)) schedule();
  });
  const structure = [groups, windowBars, pageTitle, tabControls, mainArea, rightArea, fullToggle, ...panes, '[data-sidebar-navigation-root]'].join(',');
  const changes = new MutationObserver(records => {
    if (stopped) return;
    if (!host.isConnected || (active && !active.isConnected)) return schedule();
    // A fixed Git bar can move or hide without changing size. Reposition
    // only the notice here, as a full reconciliation also moves the bar.
    if (card && records.some(r => r.attributeName && r.target instanceof HTMLElement && noticeTargets.has(r.target))) {
      positionNotice();
    }
    for (const record of records) {
      const el = record.target instanceof Element ? record.target : record.target.parentElement;
      if (!el || el === host || button.contains(el) ||
          el.closest('[data-app-action-timeline-scroll],[data-codex-composer-root]')) continue;
      if (el.closest(groups) || el.matches(structure) || el.matches('aside,[data-app-shell-frame]') ||
          (record.attributeName && ((active && el.contains(active)) || (anchor ? el.contains(anchor) : el.querySelector(groups)))) ||
          [...record.addedNodes, ...record.removedNodes].some(n => n instanceof Element &&
            (n === button || n.matches(structure) || n.querySelector(structure)))) return schedule();
    }
  });
  changes.observe(document.documentElement, {
    childList: true, subtree: true, characterData: true,
    attributeFilter: ['aria-hidden', 'hidden', 'inert', 'aria-label', 'data-sidebar-collapsed',
      'data-app-shell-sidebar-open', 'data-app-shell-focus-area',
      'data-sidebar-primary-navigation', 'data-sidebar-destination', 'data-app-shell-tab-row',
      'data-app-shell-application-menu-bar', 'data-app-shell-right-panel-full-width', 'data-app-shell-workspace-layout',
      'data-app-shell-workspace-layout-toggle', 'aria-pressed', 'data-theme', 'style', 'class'],
  });

  let anchor: HTMLElement | undefined;
  function reconcile() {
    if (stopped || !document.body) return;
    if (!style.isConnected) (document.head ?? document.body).append(style);
    if (!host.isConnected) document.body.append(host);
    for (const copy of document.querySelectorAll('button[data-codex-powertools-nav]')) {
      if (copy !== button) copy.remove();
    }
    const match = findMore();
    const more = match?.more;
    if (more !== anchor) {
      resize.disconnect();
      if (active) resize.observe(active);
      if (more) resize.observe(more);
      anchor = more;
    }
    if (!match) button.remove();
    else {
      align(match.more);
      if (match.row.nextElementSibling !== button) match.row.after(button);
    }
    if (card) syncNotice();
    if (!active) return;
    const full = fullPane();
    const maximized = independent && full && layout === 'interactive';
    host.style.visibility = maximized ? 'hidden' : '';
    if (maximized) return;
    if (independent) {
      // Only the verified dashboard workspace may leave a restored full
      // view. Measure without our own concealment, then keep the dashboard
      // over the tool until the shell actually returns to split view.
      if (full && layout === 'entering') {
        host.removeAttribute('data-pt-cover-right');
        const exits = [...document.querySelectorAll<HTMLButtonElement>(fullToggle)]
          .filter(el => !el.closest('[data-app-shell-active-page=false]') && visible(el));
        if (exits.length === 1) {
          layout = 'restoring';
          exits[0]!.click();
        }
      }
      host.toggleAttribute('data-pt-cover-right', !!full);
    }
    // A missing/zero-width anchor during layout is not a close request.
    // Keep the same shadow tree, scroll position, tab and request serial.
    const pane = mainPane(full);
    if (!pane || !position(pane)) return;
    syncTheme(pane);
    if (pane !== active) {
      resize.unobserve(active);
      active = pane;
      resize.observe(pane);
    }
  }
  function dispose() {
    if (stopped) return;
    stopped = true;
    controller.abort();
    removeNotice();
    changes.disconnect();
    resize.disconnect();
    close();
    host.dispatchEvent(new Event('pt-workspace-dispose'));
    button.remove();
    host.remove();
    style.remove();
  }
  return { root, reconcile, isOpen: () => !!active, available: () => button.isConnected, close, notice, dispose,
    settingsAvailable() {
      if (active) return active.isConnected && visible(host);
      const pane = mainPane();
      return !!pane && !pane.inert && button.isConnected && visible(button, true);
    },
    attention(count: number, open?: () => void) {
      if (!count || !open || !button.isConnected || button.getBoundingClientRect().width < 140) {
        showTasks = undefined;
        attention.remove();
        return;
      }
      showTasks = open;
      const label = '需关注 ' + count;
      if (attention.textContent !== label) attention.textContent = label;
      if (!attention.isConnected) button.append(attention);
    },
    setPaused(paused: boolean) {
      if (paused) { removeNotice(); attention.remove(); showTasks = undefined; }
      title.textContent = paused ? 'Powertools · 已暂停' : 'Powertools';
    },
  };
}
