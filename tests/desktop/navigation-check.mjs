// Run by tracker-check.mjs in an empty offline page. This fixture models the
// native navigation attributes and nested wrappers, not an authenticated app.
import assert from 'node:assert/strict';
import { mountNavigation } from '../../src/frontend/shell/sidebar-navigation.ts';
import { attachPanelWorkspace } from '../../src/adapters/desktop/panel-workspace.ts';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';

export async function checkNavigation(page) {
  const entry = page.locator('[data-codex-powertools-nav]');
  const panel = page.locator('[data-codex-powertools-page]');
  const drain = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent(`<style>
    body{display:flex;margin:0}aside{width:210px;overflow:auto;height:100vh}
    button{display:flex;width:100%;padding:5px 8px;gap:8px;border-radius:8px}
    main{flex:1;height:100vh}#pane{height:calc(100vh - 36px)}header{height:36px}
    [data-app-action-timeline-scroll]{height:35%;overflow:auto}
    [data-app-action-sidebar-thread-active=true]{background:#333}
  </style>
  <aside data-sidebar-navigation-root>
    <div data-sidebar-primary-navigation>
      <button id="new-chat">New chat</button>
      <div id="wrapper"><button aria-label="More"><svg width="18" height="18"></svg><span>More</span></button></div>
    </div>
    <div data-app-action-sidebar-section data-app-action-sidebar-section-heading="Pinned">Pinned</div>
    <button id="row" data-app-action-sidebar-thread-active="true" data-sidebar-archive-thread-id="aaa">More</button>
    <div style="height:140vh"></div>
  </aside>
  <main data-app-shell-main-pane>
    <header data-app-shell-titlebar>Codex</header>
    <div id="pane" data-app-shell-focus-area="main">
      <div data-app-action-timeline-scroll><div style="height:240vh">Transcript</div></div>
      <div data-codex-composer-root>
        <div data-above-composer-conversation-id="aaa"></div><input id="file" type="file">
        <div id="editor" contenteditable="true">unsent draft</div><button>Stop</button>
      </div>
    </div>
  </main>`);
  // Keep the production shadow closed. Navigation works without a Back button.
  await page.addScriptTag({ content: mountNavigation.toString() + `
    let frame;
    const nav = mountNavigation(() => {}, () => {
      frame ??= requestAnimationFrame(() => { frame = null; nav.reconcile(); });
    });
    nav.root.textContent = 'Powertools';
    const transcript = document.querySelector('[data-app-action-timeline-scroll]');
    transcript.scrollTop = 98;
    nav.reconcile();
  ` });
  const state = () => page.evaluate(() => ({
    open: nav.isOpen(), inert: pane.inert, active: document.activeElement.id, caret: getSelection().focusOffset,
    top: transcript.scrollTop, file: file.files[0]?.name, draft: editor.textContent, selected: getComputedStyle(row).backgroundColor,
  }));
  assert.equal(await page.locator('#wrapper + [data-codex-powertools-nav]').count(), 1);
  assert.equal(await panel.isVisible(), false);
  await entry.evaluate(el => el.click());
  assert.equal((await state()).open, false, 'untrusted click');
  await page.locator('#file').setInputFiles({ name: 'demo.txt', mimeType: 'text/plain', buffer: Buffer.from('test') });
  await page.evaluate(() => {
    editor.focus();
    getSelection().collapse(editor.firstChild, 4);
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  });
  await entry.click();
  assert.equal((await state()).open, false, 'leave input composition alone');
  await page.evaluate(() => editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
  const initial = await state();
  assert.equal(initial.caret, 4);
  assert.equal(initial.file, 'demo.txt');
  for (const exit of ['Escape', 'toggle']) {
    await entry.click();
    assert.equal((await state()).inert, true);
    assert.equal((await state()).selected, 'rgba(0, 0, 0, 0)');
    assert.deepEqual(await panel.boundingBox(), await page.locator('#pane').boundingBox());
    if (exit === 'toggle') await entry.click();
    else await page.keyboard.press(exit);
    assert.deepEqual(await state(), initial, 'restore after ' + exit);
  }
  // Entering from an already split chat used to leave the conversation
  // summary interactive. Even an unsupported shell must isolate that panel.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend',
      '<aside id="summary" data-app-shell-focus-area="right-panel"><button>Changes</button></aside>');
  });
  const summary = page.locator('#summary');
  await drain();
  await entry.click();
  assert.equal(await summary.isVisible(), false, 'conversation summary carried over into Powertools');
  assert.ok(await summary.evaluate(el => el.inert));
  const bounds = await panel.boundingBox();
  assert.equal(bounds.x + bounds.width, page.viewportSize().width);
  await page.keyboard.press('Escape');
  assert.equal(await summary.isVisible(), true);
  assert.equal(await summary.evaluate(el => el.inert), false);
  await summary.evaluate(el => el.remove());
  await drain();
  assert.deepEqual(await state(), initial, 'summary, cursor, attachment and draft survive the round trip');
  await entry.click();
  await page.locator('#new-chat').click();
  assert.equal((await state()).active, 'new-chat', 'native navigation retains focus');
  await entry.click();
  await page.evaluate(() => {
    row.dataset.sidebarArchiveThreadId = 'bbb';
    document.querySelector('[data-above-composer-conversation-id]').dataset.aboveComposerConversationId = 'bbb';
    nav.reconcile();
  });
  await drain();
  assert.equal((await state()).open, true, 'background thread changes are not navigation');
  // A native splitter can live inside the shell and emit a click after
  // pointer capture. The right-hand tab and divider must stay interactive.
  await page.evaluate(() => {
    pane.parentElement.style.cssText = 'display:grid;grid-template-columns:700px 8px 1fr';
    document.querySelector('header').style.gridColumn = '1 / -1';
    pane.insertAdjacentHTML('afterend',
      '<div id="grip" role="separator" aria-orientation="vertical" style="cursor:col-resize"></div>' +
      '<section data-app-shell-focus-area="right-panel"><button role="tab">Browser</button></section>');
    const grip = document.getElementById('grip');
    grip.onpointerdown = e => grip.setPointerCapture(e.pointerId);
    grip.onpointermove = e => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      const main = grip.parentElement;
      main.style.gridTemplateColumns = (e.clientX - main.getBoundingClientRect().left - 4) + 'px 8px 1fr';
    };
  });
  await drain();
  const grip = await page.locator('#grip').boundingBox();
  await page.mouse.move(grip.x + 4, 400);
  await page.mouse.down();
  await page.mouse.move(grip.x - 40, 400, { steps: 6 });
  await page.evaluate(() => {
    const old = document.getElementById('pane');
    window.previousPane = old;
    const replacement = document.createElement('div');
    replacement.id = 'pane';
    replacement.dataset.appShellFocusArea = 'main';
    replacement.append(...old.childNodes);
    old.replaceWith(replacement);
  });
  await drain();
  assert.equal(await panel.isVisible(), true, 'splitter remount keeps Powertools open');
  assert.equal(await page.evaluate(() => previousPane.inert), false);
  await page.locator('#pane').evaluate(el => el.style.width = '0');
  await drain();
  assert.equal((await state()).open, true, 'transient zero width');
  await page.locator('#pane').evaluate(el => el.style.width = '');
  await page.mouse.move(grip.x + 34, 400, { steps: 8 });
  await page.mouse.up();
  await drain();
  assert.equal((await state()).inert, true);
  assert.deepEqual(await panel.boundingBox(), await page.locator('#pane').boundingBox());
  await page.getByRole('tab', {name:'Browser'}).click();
  assert.equal((await state()).open, true, 'right-hand tab is independent');
  await page.keyboard.press('Escape');
  assert.equal((await state()).open, true, 'right-hand keyboard focus is independent');
  await page.locator('aside').evaluate(el =>
    el.insertAdjacentHTML('afterbegin', '<button id="fold">Collapse sidebar</button>'));
  await page.locator('#fold').click();
  assert.equal((await state()).open, true, 'a sidebar layout button is not navigation');
  await page.evaluate(() => {
    document.getElementById('grip').remove();
    document.querySelector('section').remove();
    document.querySelector('main').style.cssText = '';
  });
  const side = page.locator('aside').first();
  await side.evaluate(el => el.replaceWith(el.cloneNode(true)));
  await drain();
  assert.equal(await entry.count(), 1);
  assert.equal((await state()).open, true);
  await side.evaluate(el => { el.scrollTop = 430; nav.reconcile(); });
  assert.equal(await entry.count(), 1, 'vertical scroll retains the row');
  await side.evaluate(el => { el.style.display = 'none'; });
  await drain();
  assert.equal(await entry.count(), 0);
  assert.equal((await state()).inert, true);
  await side.evaluate(el => { el.style.display = ''; el.scrollTop = 0; });
  await drain();
  assert.equal(await entry.count(), 1);
  await entry.click();
  await side.evaluate(el => el.after(el.cloneNode(true)));
  await drain();
  assert.equal(await entry.count(), 0, 'ambiguous navigation');
  await side.evaluate(el => el.remove());
  await drain();
  await page.evaluate(() => pane.removeAttribute('data-app-shell-focus-area'));
  await entry.click();
  assert.equal(await page.locator('header').evaluate(n => !!n.closest('[inert]')), false, 'keep native title bar active');
  assert.equal((await state()).inert, true, 'only the pane under the title bar is locked');
  await page.evaluate(() => {
    pane.replaceWith(pane.cloneNode(true));
    nav.dispose();
  });
  assert.equal(await page.evaluate(() => pane.inert), false);
  assert.equal(await panel.count(), 0);
  assert.equal(await entry.count(), 0);
  assert.deepEqual(errors, []);

  // In Windows the shell can put the page toolbar below the application
  // menu, either over the page or above an inset content pane.
  await page.setContent(`<style>
    body{margin:0}aside{width:210px;padding-top:30px}aside button{display:block;width:100%}
    #menu{position:fixed;top:0;left:220px;z-index:40}
    header{position:fixed;inset:30px 0 auto;height:8px;pointer-events:none;z-index:30}
    #quota{position:fixed;bottom:8px;left:140px;width:60px}
    [data-radix-popper-content-wrapper]{position:fixed;bottom:48px;left:40px;width:260px;z-index:50}
    #manage{width:100%;height:40px;text-align:right}
    header button{pointer-events:auto}
    [data-app-shell-main-titlebar]{position:absolute;inset:8px 0 auto 210px;height:40px}
    main{position:fixed;inset:30px 0 0 210px;overflow:hidden}
    [data-app-shell-main-pane]{position:absolute;inset:0;overflow:auto}
    #plugins{padding-top:36px;height:150vh}
  </style>
  <aside data-sidebar-navigation-root><div data-sidebar-primary-navigation>
    <button id="plugins-link">Plugins</button><button id="chat-link">Chat</button>
    <button>More</button>
  </div><button id="quota">Quota</button></aside>
  <button id="menu">Menu</button>
  <main data-app-shell-main-surface="default">
    <div data-app-shell-main-pane><div data-app-shell-focus-area="main"></div></div>
  </main>
  <header data-app-shell-titlebar data-app-shell-application-menu-bar="true">
    <div data-app-shell-main-titlebar></div>
  </header>`);
  await page.addScriptTag({ content: mountNavigation.toString() + `
    const windowsNav = mountNavigation(() => {}, () => windowsNav.reconcile());
    const content = document.querySelector('[data-app-shell-focus-area=main]');
    const title = document.querySelector('[data-app-shell-main-titlebar]');
    document.getElementById('plugins-link').onclick = () => {
      title.replaceChildren();
      content.innerHTML = '<div id="plugins">Plugins <input placeholder="Search"></div>';
    };
    document.getElementById('chat-link').onclick = () => {
      title.innerHTML = '<button>Conversation title</button>';
      content.innerHTML = '<div style="height:100vh" data-codex-composer-root></div>';
    };
    windowsNav.reconcile();
  ` });
  const gaps = {};
  for (const route of ['plugins', 'chat', 'inset']) {
    if (route === 'inset') {
      await page.locator('header').evaluate(el => el.style.height = '48px');
      await page.locator('[data-app-shell-main-pane]').evaluate(el => el.style.top = '48px');
    }
    await page.locator(route === 'plugins' ? '#plugins-link' : '#chat-link').click();
    await entry.click();
    await drain();
    const overlay = await panel.boundingBox();
    const main = await page.locator('main').boundingBox();
    gaps[route] = overlay.y - main.y;
    assert.equal(overlay.y + overlay.height, main.y + main.height);
    assert.equal(overlay.x, main.x);
    await page.locator('#menu').click({ trial: true });
    if (route !== 'plugins') {
      assert.equal(await page.locator('[data-app-shell-main-titlebar] button').evaluate(el => {
        el.focus();
        return document.activeElement === el;
      }), false, 'covered page controls cannot take keyboard focus');
    }
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(), false);
    if (route !== 'plugins') {
      await page.getByRole('button', { name: 'Conversation title' }).click({ trial: true });
    }
  }
  assert.deepEqual(gaps, { plugins: 0, chat: 0, inset: 0 }, 'exposed pixels above Powertools');
  // Desktop 26.1215 also marks a plain toolbar as a tab row, even when
  // there is no tab strip. Match its measured 36px menu and 46px toolbar.
  await page.addStyleTag({ content: `
    header,main{top:36px}header{height:46px}
    [data-app-shell-main-titlebar]{top:0;height:46px}
    [data-app-shell-tab-row] > [data-app-shell-header-toolbar]{height:100%}
  ` });
  await page.locator('header').evaluate(el => el.style.height = '');
  await page.locator('[data-app-shell-main-pane]').evaluate(el => el.style.top = '46px');
  const desktopGaps = {};
  for (const route of ['plugins', 'chat']) {
    await page.locator('#' + route + '-link').click();
    await page.locator('[data-app-shell-main-titlebar]').evaluate(el => {
      const row = document.createElement('div'), toolbar = document.createElement('div');
      row.dataset.appShellTabRow = '';
      row.style.height = '100%';
      toolbar.dataset.appShellHeaderToolbar = '';
      toolbar.append(...el.childNodes);
      row.append(toolbar);
      el.append(row);
    });
    await entry.click();
    await drain();
    desktopGaps[route] = (await panel.boundingBox()).y - (await page.locator('main').boundingBox()).y;
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(desktopGaps, { plugins: 0, chat: 0 }, 'plain toolbar mistaken for tab strip');
  // Desktop 26.1215 portals the sidebar readout across the pane boundary.
  // An inert toolbar can still paint over our page, so check its layer too.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', `<div data-radix-popper-content-wrapper hidden>
      <div role="menu"><button id="manage" role="menuitem">Manage usage</button></div>
    </div>`);
    const wrapper = document.querySelector('[data-radix-popper-content-wrapper]');
    document.querySelector('#quota').onclick = () => { wrapper.hidden = false; };
    document.querySelector('#manage').onclick = e => { e.currentTarget.dataset.hit = 'true'; };
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !e.defaultPrevented && !wrapper.hidden) wrapper.hidden = true;
    }, true);
  });
  const manage = page.locator('#manage');
  for (const focusMenu of [true, false]) {
    await entry.click();
    await page.locator('#quota').click();
    if (focusMenu) {
      const rect = await manage.boundingBox();
      const x = rect.x + rect.width - 12;
      const boundary = (await panel.boundingBox()).x;
      assert(rect.x < boundary && x > boundary);
      await page.mouse.click(x, rect.y + rect.height / 2);
      assert.equal(await manage.getAttribute('data-hit'), 'true', 'right edge of quota menu must receive clicks');
      assert(await panel.evaluate(el => {
        const level = node => Number(getComputedStyle(node).zIndex);
        return level(document.querySelector('header')) < level(el) && level(el) < level(document.querySelector('#menu'));
      }), 'Powertools must cover the page toolbar and stay below the application menu');
    }
    assert.equal(await manage.evaluate(el => document.activeElement === el), focusMenu);
    await page.keyboard.press('Escape');
    assert.equal(await manage.isVisible(), false, 'native menu handles first Escape even when trigger retains focus');
    assert.equal(await panel.isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(), false, 'hidden portal must not block second Escape');
  }
  await entry.click();
  assert.equal(await page.locator('[data-app-shell-header-toolbar] button').evaluate(el => {
    el.focus();
    return document.activeElement === el;
  }), false, 'plain toolbar under Powertools cannot take focus');
  // A shared title bar can span both panes. Only its covered controls
  // should be inert, including when the divider moves back to full width.
  await page.evaluate(() => {
    document.querySelector('[data-app-shell-main-pane]').style.right = '360px';
    title.insertAdjacentHTML('beforeend',
      '<button id="right-control" style="position:absolute;right:6px;top:2px">Right control</button>');
  });
  await drain();
  await page.locator('#right-control').click();
  assert.equal(await panel.isVisible(), true);
  assert.equal(await page.locator('[data-app-shell-header-toolbar] button').evaluate(el => !!el.closest('[inert]')), true);
  await page.evaluate(() => {
    document.querySelector('#right-control').remove();
    document.querySelector('[data-app-shell-main-pane]').style.right = '';
  });
  await drain();
  await page.locator('[data-app-shell-header-toolbar]').evaluate(el => {
    el.insertAdjacentHTML('beforeend', '<button role="tab">Tab</button>');
  });
  await drain();
  assert.equal((await panel.boundingBox()).y, 82, 'keep nested tabs accessible');
  await page.getByRole('tab').click({ trial: true });
  await page.getByRole('tab').evaluate(el => el.remove());
  await drain();
  assert.equal((await panel.boundingBox()).y, 36, 'cover toolbar again when tabs disappear');
  await page.locator('header').evaluate(el => el.setAttribute('data-app-shell-tab-row', ''));
  await drain();
  assert.equal((await panel.boundingBox()).y, 82, 'keep the native tab strip accessible');
  await page.getByRole('button', { name: 'Conversation title' }).click({ trial: true });
  await page.evaluate(() => windowsNav.dispose());
  await checkPanelWorkspace(page);
  assert.deepEqual(errors, []);
}

async function checkPanelWorkspace(page) {
  // Separate JS worlds, as on Desktop. Delay the native view commit so a
  // location change alone cannot authorize changing the old chat's layout.
  const url = 'https://workspace.test/';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: `
    <style>body{display:flex;margin:0}aside{width:200px}button{display:block;width:100%}
    #surface{display:flex;flex:1;min-width:0}main{flex:1;min-width:0}#center,#right{height:100vh}
    main button{position:absolute;right:0;top:0;width:auto}
    #right{width:320px}main[data-app-shell-right-panel-full-width=true]{flex:0;overflow:hidden}
    main[data-app-shell-right-panel-full-width=true]+#right{flex:1}</style>
    <aside data-sidebar-navigation-root><div data-sidebar-primary-navigation>
      <button>New chat</button><button>More</button>
    </div></aside>
    <div id="surface" data-app-shell-main-surface="default">
      <main data-app-shell-main-pane><div id="center" data-app-shell-focus-area="main">Chat</div>
        <button data-app-shell-workspace-layout-toggle="main" aria-pressed="false" hidden>Tools</button>
      </main>
      <aside id="right" data-app-shell-focus-area="right-panel">
        <button data-thread-summary-panel-toggle aria-pressed="true">Summary</button>
      </aside>
    </div>` }));
  await page.goto(url);
  await page.evaluate(() => {
    const chat = {key:'a',pathname:'/local/a'};
    const state = {location:chat,navigation:{state:'idle'}};
    const subscriptions = new Set();
    const panel = document.querySelector('#right');
    const summary = panel.firstElementChild;
    const scope = {token:{__scopeBrand:'ThreadScope'},value:{clientThreadId:'original'}};
    const tab = document.createElement('input');
    tab.placeholder = 'Search files or enter a URL';
    const tools = document.querySelector('main button');
    const toggle = document.createElement('button');
    toggle.dataset.appShellWorkspaceLayoutToggle = 'right-panel';
    toggle.dataset.appShellFocusArea = 'right-panel';
    function layout(full) {
      const main = document.querySelector('main');
      main.dataset.appShellRightPanelFullWidth = String(full);
      main.dataset.appShellWorkspaceLayout = full ? 'full' : 'split';
      toggle.setAttribute('aria-pressed', String(full));
      toggle.textContent = full ? 'Exit full view' : 'Full view';
    }
    window.toggles = [];
    toggle.onclick = () => {
      window.toggles.push(scope.value.clientThreadId === 'original' ? 'chat' : 'tools');
      layout(toggle.getAttribute('aria-pressed') !== 'true');
    };
    window.fullChat = () => {
      panel.replaceChildren(toggle, summary);
      layout(true);
    };
    let opened = false;
    function openTab(full) {
      opened = true;
      tools.hidden = panel.hidden = false;
      tools.setAttribute('aria-pressed', 'true');
      panel.replaceChildren(toggle, tab);
      layout(full);
    }
    tools.onclick = () => openTab(false);
    const router = {
      state,
      subscribe(handler) { subscriptions.add(handler); return () => subscriptions.delete(handler); },
      async navigate(path, options) {
        window.calls.push(path);
        if (window.delayed && path === '/') await new Promise(resolve => {window.finish = resolve;});
        if (path === '/') window.destination = {key:'tools',pathname:path,state:options.state};
        state.location = path === -1 ? chat : window.destination;
        for (const handler of subscriptions) handler();
        if (path === -1) {
          scope.value.clientThreadId = 'original';
          layout(false);
          panel.hidden = false;
          tools.hidden = true;
          panel.replaceChildren(summary);
        }
      },
    };
    window.calls = [];
    window.opens = [];
    window.commit = (full = false) => {
      scope.value.clientThreadId = state.location.state.homeDraftClientThreadId;
      if (full || opened) return openTab(full);
      panel.replaceChildren();
      panel.hidden = true;
      tools.hidden = false;
      tools.setAttribute('aria-pressed', 'false');
    };
    window.back = () => router.navigate(-1);
    window.forward = () => router.navigate(1);
    window.count = () => subscriptions.size;
    document.querySelector('#center').__reactFiber$fixture = {
      memoizedProps:{value:new Map([[1,scope]])},return:{memoizedProps:{value:{router}}}
    };
    window.addEventListener('message', e => {
      if (e.data?.type !== 'open-browser-tab') return;
      window.opens.push(e.data.conversationId);
      // A split request can still land in a full-width native new tab.
      if (scope.value.clientThreadId === e.data.conversationId) openTab(true);
    });
  });
  const session = await page.context().newCDPSession(page);
  const {frameTree} = await session.send('Page.getFrameTree');
  const {executionContextId:contextId} = await session.send('Page.createIsolatedWorld', {
    frameId:frameTree.frame.id,worldName:'CodexPowertools.DesktopBridge'
  });
  const result = await session.send('Runtime.evaluate', {contextId,
    expression:bridgeScript(60000).replaceAll("mode: 'closed'", "mode: 'open'")});
  assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
  await page.evaluate(attachPanelWorkspace);
  const entry = page.locator('[data-codex-powertools-nav]');
  const summary = page.getByRole('button',{name:'Summary'});
  const search = page.getByPlaceholder('Search files or enter a URL');
  const host = page.locator('[data-codex-powertools-page]');
  const overview = host.getByRole('tab',{name:'概览'});
  async function checkDashboard(covered = false) {
    await page.waitForFunction(expected =>
      document.querySelector('[data-codex-powertools-page]').hasAttribute('data-pt-cover-right') === expected, covered);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await entry.getAttribute('aria-current'), 'page');
    assert.equal(await host.evaluate(el => document.elementFromPoint(360, 300) === el), true,
      'Powertools selected but native new tab covers the dashboard');
    assert.equal(await overview.getAttribute('aria-selected'), 'true');
    await overview.click({trial:true});
    assert.deepEqual(await page.evaluate(() => opens), [], 'entry must not request a browser tab');
  }
  let draft;
  for (const exit of ['Escape','Back']) {
    if (exit === 'Back') await page.evaluate(() => fullChat());
    await entry.click();
    assert.equal(await summary.isVisible(), false);
    assert.deepEqual(await page.evaluate(() => opens), []);
    if (exit === 'Back') {
      await checkDashboard(true);
      assert.deepEqual(await page.evaluate(() => toggles), [], 'do not exit full view in the original chat');
    }
    await page.evaluate(full => commit(full), exit === 'Back');
    await checkDashboard();
    const id = await page.evaluate(() => destination.state.homeDraftClientThreadId);
    if (exit === 'Escape') {
      assert.match(id, /^client-new-thread:[0-9a-f-]{36}$/);
      draft = id;
      assert.equal(await search.isVisible(), false);
      await host.getByRole('button',{name:'打开右侧栏'}).click();
      await search.fill('preserved');
      await overview.click();
    } else {
      assert.equal(id, draft, 'reuse the dashboard workspace');
      assert.deepEqual(await page.evaluate(() => toggles), ['tools']);
      assert.equal(await search.inputValue(), 'preserved');
      for (const trigger of [page.getByRole('button',{name:'Exit full view'}), entry]) {
        await page.getByRole('button',{name:'Full view',exact:true}).click();
        await host.waitFor({state:'hidden'});
        await trigger.click();
        await checkDashboard();
      }
    }
    if (exit === 'Escape') await page.keyboard.press('Escape');
    else await page.evaluate(() => back());
    assert.equal(await entry.getAttribute('aria-expanded'),'false',exit);
    assert.equal(await summary.isVisible(),true);
  }
  assert.deepEqual(await page.evaluate(() => calls),['/',-1,'/',-1]);
  await page.evaluate(async () => { await forward(); commit(); });
  await checkDashboard();
  // The shell restores its layout and mounts the exit control on later frames.
  await page.evaluate(() => {
    commit(true);
    document.querySelector('#right button').hidden = true;
  });
  await checkDashboard(true);
  await page.locator('#right button').evaluate(el => { el.hidden = false; });
  await checkDashboard();
  await search.waitFor({state:'visible'});
  await page.getByRole('button',{name:'More'}).click();
  assert.equal(await entry.getAttribute('aria-expanded'),'true','a menu did not change the native route');
  await entry.click();
  assert.equal(await summary.isVisible(),true);
  await page.evaluate(() => {window.delayed = true;});
  await entry.click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => finish());
  await page.waitForFunction(() => window.calls.at(-1) === -1);
  assert.equal(await entry.getAttribute('aria-expanded'),'false','late native commit after Escape');
  await session.send('Runtime.evaluate',{contextId,expression:'globalThis.__codexPowertoolsBridge.dispose()'});
  assert.equal(await page.evaluate(() => count()),0);
  await session.detach();
}
