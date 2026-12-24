import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';

// Exercise the installed bridge in its own world. Only the local window's
// browser handler and shell geometry are simulated. No URL leaves Chromium.
export async function checkRadarLinks(browser, fixture) {
  const context = await browser.newContext({offline:true, viewport:{width:1550,height:890}});
  context.setDefaultTimeout(3500);
  const errors = [];
  const html = await readFile(new URL(fixture), 'utf8');
  await context.route('**/*', route => {
    if (route.request().url() === 'https://powertools.test/?manual') {
      return route.fulfill({contentType:'text/html', body:html});
    }
    errors.push(route.request().url());
    return route.abort();
  });
  async function create() {
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('https://powertools.test/?manual');
    const radar = await page.evaluate(() => {
      const main = document.querySelector('main');
      main.dataset.appShellMainPane = '';
      main.dataset.appShellFocusArea = 'main';
      document.querySelector('#editor').textContent = 'unsent';
      document.body.insertAdjacentHTML('beforeend',
        '<section id="right" hidden data-app-shell-focus-area="right-panel" style="width:560px">' +
        '<div data-app-shell-tab-strip-controller="right"></div>' +
        '<button data-app-shell-workspace-layout-toggle="right-panel" aria-pressed="true" hidden>退出全屏视图</button></section>');
      const right = document.querySelector('#right');
      const exit = right.querySelector('button');
      exit.onclick = () => {
        exit.setAttribute('aria-pressed','false');
        main.dataset.appShellRightPanelFullWidth = 'false';
        main.dataset.appShellWorkspaceLayout = 'split';
        exit.hidden = true;
      };
      window.requests = [];
      window.addEventListener('message', event => {
        const msg = event.data;
        if (msg?.type !== 'open-browser-tab' || event.source !== window || event.origin !== location.origin) return;
        window.requests.push(msg);
        if (window.unavailable) return;
        const id = msg.browserTabId;
        right.hidden = false;
        const tab = document.createElement('div');
        tab.dataset.appShellTabController = 'right';
        tab.dataset.tabId = id;
        tab.innerHTML = '<button role="tab">Source</button>';
        right.firstChild.append(tab);
        // The native guest is in a fixed portal separate from the tab strip.
        const portal = document.createElement('div');
        portal.dataset.browserSidebarWebview = id;
        portal.style.cssText = 'position:fixed;right:0;top:75px;width:560px';
        const view = document.createElement('webview');
        view.dataset.browserSidebarBrowserTabId = id;
        view.style.cssText = 'display:block;height:500px;width:100%';
        portal.append(view);
        document.body.append(portal);
        tab.firstChild.onclick = () => {
          for (const el of right.querySelectorAll('[role=tab]')) el.setAttribute('aria-selected',String(el === tab.firstChild));
          for (const el of document.querySelectorAll('[data-browser-sidebar-webview]')) {
            el.style.opacity = el === portal ? '1' : '0.001';
            el.style.pointerEvents = el === portal ? 'auto' : 'none';
          }
        };
        tab.firstChild.click();
        if (window.requests.length === 1) {
          main.dataset.appShellRightPanelFullWidth = 'true';
          main.dataset.appShellWorkspaceLayout = 'full';
          exit.hidden = false;
        }
      });
      const data = demo({}).publicRadar;
      data.scheduled = null;
      data.history[0].url = 'https://x.com/thsottiaux/status/123';
      data.history[0].observed = false;
      data.history[0].source = 'primary';
      data.history[1].url = 'https://not-a-source.test/';
      return data;
    });
    const cdp = await context.newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
      frameId:frameTree.frame.id, worldName:'CodexPowertools.DesktopBridge'
    });
    const installed = await cdp.send('Runtime.evaluate', {contextId:executionContextId,
      expression:bridgeScript(60000,undefined,radar).replaceAll("mode: 'closed'", "mode: 'open'")});
    assert.ok(!installed.exceptionDetails,installed.exceptionDetails?.exception?.description);
    await page.click('[data-codex-powertools-nav]');
    await page.getByRole('tab',{name:'重置雷达'}).click();
    return page;
  }
  try {
    const other = await create(), page = await create();
    const host = page.locator('[data-codex-powertools-page]');
    const source = host.locator('.hero .sources a').first();
    const requests = () => page.evaluate(() => window.requests);
    const width = async () => (await host.boundingBox()).width;
    const start = await width();
    await source.evaluate(node => node.click());
    assert.deepEqual(await requests(), [], 'synthetic clicks cannot open a tab');
    await source.click();
    await page.waitForFunction(() => window.requests.length === 1);
    const [opened] = await requests();
    assert.match(opened.browserTabId, /^manual:[a-f0-9-]{36}$/);
    assert.deepEqual(opened, {type:'open-browser-tab',browserTabId:opened.browserTabId,
      initialUrl:'https://codex-resets.com/',active:true,source:'manual',
      initiator:'open_in_browser_bridge',presentationIntent:'split'});
    await page.waitForSelector('main[data-app-shell-workspace-layout=split]');
    await page.waitForFunction(w => document.querySelector('[data-codex-powertools-page]').offsetWidth < w, start);
    assert.ok(await host.locator('.radar').isVisible());
    await host.locator('.hero .sources a').last().press('Enter');
    await page.waitForFunction(() => window.requests.length === 2);
    assert.equal((await requests())[1].initialUrl,'https://x.com/thsottiaux/status/123');
    await host.locator('.history .sources a').first().click();
    const selected = () => page.locator('#right [data-tab-id]:has([aria-selected=true])').getAttribute('data-tab-id');
    assert.equal(await selected(),opened.browserTabId);
    await host.locator('.record a').first().click({button:'middle'});
    assert.equal(await selected(),(await requests())[1].browserTabId);
    assert.equal((await requests()).length,2,'reuse tabs across hero and history');
    assert.equal(await host.locator('a[href*="not-a-source"]').count(),0);
    // A detached page can leave a placeholder tab behind. It must never
    // be focused by id or by a second global request for the same URL.
    await page.evaluate(id => {
      document.querySelector('[data-browser-sidebar-webview="' + id + '"]').remove();
      document.querySelector('[data-tab-id="' + id + '"] button').onclick = () => {window.stolenFocus = true;};
    },opened.browserTabId);
    await source.click();
    await page.waitForFunction(() => window.requests.length === 3);
    assert.notEqual((await requests())[2].browserTabId,opened.browserTabId);
    assert.equal(await page.evaluate(() => window.stolenFocus),undefined);
    await page.evaluate(() => {
      document.querySelector('#right').hidden = true;
      document.querySelector('#right > div').replaceChildren();
      document.querySelectorAll('[data-browser-sidebar-webview]').forEach(view => view.remove());
    });
    await page.waitForFunction(w => document.querySelector('[data-codex-powertools-page]').offsetWidth === w,start);
    assert.equal(await page.locator('#editor').textContent(),'unsent');
    await source.click();
    await page.waitForFunction(() => window.requests.length === 4);
    assert.equal(new Set((await requests()).map(r => r.browserTabId)).size,4,'never address a closed or detached tab');
    assert.deepEqual(await other.evaluate(() => window.requests),[]);
    assert.equal(await other.locator('#right').isVisible(),false);
    await other.evaluate(() => {window.unavailable = true;});
    await other.locator('.hero .sources a').first().dblclick();
    await other.getByText(/未能在当前窗口/).waitFor({timeout:6500});
    assert.equal(await other.evaluate(() => window.requests.length),1);
    assert.equal(context.pages().length,2);
    assert.deepEqual(errors,[]);
    console.log('Offline radar links: split, reuse, close, isolation, unsupported host and draft preservation passed.');
  } finally { await context.close(); }
}
