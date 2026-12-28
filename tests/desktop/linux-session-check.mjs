// Run explicitly with Node 24 and Playwright. A disposable, offline Chromium
// document stands in for the Ubuntu renderer. No installed app or real home.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { linuxSession } from '../../scripts/launchers/linux-session.ts';
import { surfaceIssue } from '../../scripts/launchers/linux-session-pages.ts';
import { pairedUpdates } from '../../scripts/launchers/linux-updates.ts';
import { snapshot as sourceFiles } from '../../scripts/local-release-store.ts';
import { publisher } from '../../scripts/ubuntu-feed.ts';
import { guestStatus } from '../../scripts/ubuntu-watch.ts';
import { workerRuntime } from '../../scripts/worker-supervisor.ts';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
const html = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;display:grid;grid-template-columns:225px 1fr;height:100vh}
  aside{padding:12px} nav{display:flex;flex-direction:column} button{height:36px;text-align:left}
  main{background:#222;color:white;color-scheme:dark}
  [data-app-shell-focus-area=main]{height:100%;display:grid;place-items:center}
  [data-codex-composer-root]{width:80%} [data-codex-composer]{height:64px}
  [data-composer-footer-responsive]{height:44px}
</style><body>
  <aside data-sidebar-navigation-root><nav data-sidebar-primary-navigation>
    <button data-sidebar-destination="more"><span>更多</span></button>
  </nav></aside>
  <main data-app-shell-main-pane><section data-app-shell-focus-area="main">
    <div data-codex-composer-root data-composer-placement="home">
      <div data-above-composer-portal></div>
      <div contenteditable="true" data-codex-composer>unsent draft</div>
      <div data-composer-footer-responsive></div>
    </div>
  </section></main>`;

// Only the browser inventory, session id and custom Electron scheme are
// synthetic. Real frame loaders, worlds, object handles and UI events are
// exercised through the disposable page's own CDP session.
function fixture(client) {
  const life = new AbortController();
  const url = 'app://-/index.html?restoreLastRoute=1';
  const prefix = 'const location = new URL(' + JSON.stringify(url) + ');\n';
  return {
    signal: life.signal, close: () => life.abort(),
    async rpc(method, params = {}, session) {
      if (method === 'Browser.getVersion') return { protocolVersion: '1.3' };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: [{ type: 'browser', id: 37 }] };
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'local', type: 'page', url }] };
      if (method === 'Target.attachToTarget') return { sessionId: 'offline' };
      if (method === 'Target.detachFromTarget') return {};
      assert.equal(session, 'offline');
      if (method === 'Page.getFrameTree') {
        const tree = await client.send(method);
        assert.equal(tree.frameTree.frame.url, 'about:blank');
        tree.frameTree.frame.url = url;
        return tree;
      }
      if (method === 'Page.createIsolatedWorld') {
        const world = await client.send(method, params);
        // Open only the panel's shadow for Playwright's tab locators.
        await client.send('Runtime.evaluate', { contextId: world.executionContextId, expression: `(() => {
          const attach = Element.prototype.attachShadow;
          Element.prototype.attachShadow = function(options) {
            return attach.call(this, this.matches('[data-codex-powertools-page]') ? { mode: 'open' } : options);
          };
        })()` });
        return world;
      }
      if (method === 'Runtime.evaluate') params.expression = '{' + prefix + params.expression + '\n}';
      if (method === 'Runtime.callFunctionOn') params.functionDeclaration =
        'function(){' + prefix + 'return (' + params.functionDeclaration + ').apply(this,arguments)}';
      return client.send(method, params);
    },
  };
}

async function offlinePage(t) {
  const browser = await chromium.launch({
    headless: true, chromiumSandbox: true,
    executablePath: process.env.CHROME_PATH || (process.platform === 'win32' ?
      'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined),
    args: ['--disable-background-networking', '--no-first-run'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const errors = [];
  let requests = 0;
  page.on('request', () => requests++);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.abort());
  page.setDefaultTimeout(6000);
  await page.setContent(html);
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.equal(requests, 0);
  });
  return page;
}

test('real worker renders, toggles, remounts and preserves an unsent draft offline', { timeout: 30000 }, async t => {
  const page = await offlinePage(t);
  const home = await mkdtemp(join(tmpdir(), 'pt-renderer-'));
  const pipe = fixture(await page.context().newCDPSession(page));
  const phases = [];
  const running = linuxSession(pipe, 37, value => phases.push(value.phase), scoped =>
    workerRuntime(new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url), { pipe: scoped, home }));
  try {
    const nav = page.locator('button[data-codex-powertools-nav]');
    const panel = page.locator('[data-codex-powertools-page]');
    const editor = page.locator('[data-codex-composer]');
    await nav.click();
    const tab = panel.getByRole('tab', { name: '设置', exact: true });
    await tab.click();
    assert.equal(await tab.getAttribute('aria-selected'), 'true');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await editor.textContent(), 'unsent draft');
    // The first visible button can precede the first completed worker tick.
    // Wait for the second matching receipt, including on a loaded CI host.
    for (let i = 0; i < 60 && phases.at(-1) !== 'mounted'; i++) await page.waitForTimeout(100);
    assert.equal(phases.at(-1), 'mounted');
    await page.reload();
    await page.setContent(html);
    await nav.waitFor({ state: 'visible' });
    assert.equal(await nav.count(), 1);
    await nav.click();
    await tab.waitFor({ state: 'visible' });
    await nav.click();
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await editor.textContent(), 'unsent draft');
  } finally {
    pipe.close();
    await running;
    await rm(home, { recursive: true, force: true });
  }
});

// Minimal synthetic version of the existing AppScope/registered-hosts
// selector consumed by desktopActivity. No Dot, account or real service.
function installLocalHost() {
  const token = { __scopeBrand: 'AppScope' };
  const signal = { last: 'connected', revision: 1 };
  const derived = { last: signal.last };
  const connected = { last: ['local'] };
  const list = { last: ['local'], revision: 1 };
  signal.subs = derived.deps = { dep: signal, sub: derived };
  derived.subs = { dep: derived, sub: connected };
  connected.deps = { dep: list, sub: connected, nextDep: derived.subs };
  const rpc = {
    async getHostId() { return 'local'; },
    subscribe() {
      const lease = { onRpcBroken() {}, [Symbol.dispose]() {} };
      return Object.assign(Promise.resolve(lease), lease);
    },
    async getWorkInProgress() { return window.testBusy ? [{}] : []; },
    async sendRequest(method) {
      if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
      throw new Error('Unexpected native method');
    },
  };
  const connection = { state$: signal, revision$: { last: 1 }, disconnectCount$: { last: 0 } };
  const manager = { revision: 1, last: { status: 'ready', client: { hostId: 'local', rpc } } };
  const familyBindings = new Map([
    [{ scope: token, kind: 'signal-family' }, new Map([['local', { value: manager }]])],
    [{ scope: token }, new Map([['local', { value: connection }]])],
  ]);
  const value = new Map([[token, { token, familyBindings }]]);
  window.__codexRoot = { _internalRoot: { current: { memoizedProps: { value } } } };
  window.testDocument = 'same page';
}

async function snapshot(base, hash, broken) {
  const root = join(base, hash);
  for (const dir of ['adapters', 'backend', 'bootstrap', 'contracts', 'frontend']) {
    await cp(new URL('../../src/' + dir, import.meta.url), join(root, dir), { recursive: true });
  }
  const nav = join(root, 'frontend/shell/sidebar-navigation.ts');
  const before = await readFile(nav, 'utf8');
  // Simulate the native anchor becoming unrecognizable only to this build.
  const after = broken ? before.replace('const match = findMore();', 'const match = undefined;') :
    before.replace("document.createTextNode('Powertools')", "document.createTextNode('Powertools Preview')");
  assert.notEqual(before, after);
  await writeFile(nav, after);
  return { entry: pathToFileURL(join(root, 'bootstrap/desktop-plugin-worker.ts')), hash };
}

// Reproduce the native decoration separately from the document. A suggestion
// renders text even when the editor's only paragraph has no content.
function showPrediction(editor, mode) {
  editor.classList.add('ProseMirror');
  editor.innerHTML = '<p class="placeholder"><span class="ProseMirror-widget" contenteditable="false" ' +
    'inert aria-hidden="true" data-cumberbatch><span class="cumberbatch-content">Suggestion</span></span>' +
    '<img class="ProseMirror-separator" alt=""><br class="ProseMirror-trailingBreak"></p>';
  const p = editor.firstChild, hint = p.firstChild;
  const paragraph = { type: { name: 'paragraph' }, childCount: 0, content: { size: 0 } };
  const doc = { type: { name: 'doc' }, childCount: 1, firstChild: paragraph };
  editor.pmViewDesc = { dom: editor, contentDOM: editor, node: doc };
  p.pmViewDesc = { dom: p, parent: editor.pmViewDesc, node: paragraph };
  hint.pmViewDesc = { dom: hint, parent: p.pmViewDesc, size: 0 };
  if (mode === 'accepted') { paragraph.childCount = 1; paragraph.content.size = 10; }
  if (mode === 'atom') { paragraph.childCount = 1; paragraph.content.size = 1; }
  if (mode === 'missing') delete editor.pmViewDesc;
  if (mode === 'stale') hint.pmViewDesc.parent = {};
  if (mode === 'extra') p.prepend(' ');
  if (mode === 'composition') p.append('\u200b');
  if (mode === 'link') p.append(document.createElement('a'));
  if (mode === 'unknown') hint.removeAttribute('data-cumberbatch');
  if (mode === 'nested' || mode === 'plaintext') {
    hint.firstChild.setAttribute('contenteditable', mode === 'nested' ? '' : 'plaintext-only');
  }
  if (mode === 'inline') {
    hint.inert = false;
    hint.removeAttribute('aria-hidden');
    hint.dataset.inlinePrompt = '';
    hint.tabIndex = -1;
    hint.setAttribute('role', 'button');
    p.querySelector('img').remove();
  }
}

async function addThreadPreview(page) {
  await page.evaluate(() => {
    document.querySelector('aside').insertAdjacentHTML('beforeend',
      '<div data-sidebar-archive-thread-id="example" style="position:fixed;top:160px">Thread</div>');
    document.body.insertAdjacentHTML('beforeend', `
      <div data-radix-popper-content-wrapper style="position:fixed;left:270px;top:60px">
        <div role="dialog" tabindex="-1" aria-label="Preview" data-state="open" data-side="right" data-align="start">
          <div role="presentation"><div class="flex flex-col text-start" id="example-card">
            <span>Example</span>
          </div></div>
        </div>
      </div>`);
  });
}

test('Ubuntu recognizes the sidebar preview only while its thread row is hovered and passive', async t => {
  const page = await offlinePage(t);
  await page.locator('[data-codex-composer]').fill('');
  await addThreadPreview(page);
  const row = page.locator('[data-sidebar-archive-thread-id]');
  const preview = page.locator('[role=dialog]');
  const issue = () => page.evaluate(surfaceIssue);
  assert.equal(await issue(), 'popup-preview-unanchored');
  await row.hover();
  assert.equal(await issue(), undefined);
  for (const html of ['<button>Action</button>', '<input>', '<a href="#">Open</a>',
    '<div role="menuitem"></div>', '<span tabindex="-1"></span>', '<div contenteditable></div>']) {
    await page.locator('#example-card').evaluate((el, html) => { el.innerHTML = html; }, html);
    assert.equal(await issue(), 'popup-preview', html);
  }
  await page.locator('#example-card').evaluate(el => { el.textContent = 'Example'; });
  await preview.focus();
  assert.equal(await issue(), 'popup-preview');
  await preview.evaluate(el => { el.blur(); el.setAttribute('aria-modal', 'true'); });
  assert.equal(await issue(), 'popup-preview');
  await preview.evaluate(el => el.removeAttribute('aria-modal'));
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div role="menu"></div>'));
  assert.equal(await issue(), 'popup-menu');
  await page.locator('[role=menu]').evaluate(el => el.remove());
  await page.locator('[data-codex-composer]').evaluate(el => { el.textContent = 'draft'; });
  assert.equal(await issue(), 'draft');
  await preview.hover();
  assert.equal(await issue(), 'popup-preview');
});

test('Ubuntu ignores a detached read-only thread preview, never a focused or interactive one', async t => {
  const page = await offlinePage(t);
  const editor = page.locator('[data-codex-composer]');
  await editor.fill('');
  await addThreadPreview(page);
  const issue = () => page.evaluate(surfaceIssue);
  const preview = page.locator('[role=dialog]');
  const wrapper = page.locator('[data-radix-popper-content-wrapper]');
  const row = page.locator('[data-sidebar-archive-thread-id]');
  await row.hover();
  await wrapper.evaluate(el => { el.style.visibility = 'hidden'; el.style.pointerEvents = 'none'; });
  await editor.hover();
  assert.ok(await preview.evaluate(el => el.getClientRects().length > 0));
  assert.equal(await issue(), undefined);
  await preview.evaluate(el => el.setAttribute('aria-modal', 'true'));
  assert.match(await issue(), /^popup/);
  await preview.evaluate(el => {
    el.removeAttribute('aria-modal');
    el.firstElementChild.style.visibility = 'visible';
  });
  assert.equal(await issue(), 'popup-preview');
  await row.hover();
  assert.equal(await issue(), 'popup-preview');
  await preview.evaluate(el => {
    el.firstElementChild.style.visibility = '';
    el.firstElementChild.style.pointerEvents = 'auto';
  });
  assert.equal(await issue(), 'popup-preview');
  await editor.hover();
  assert.equal(await issue(), 'popup-preview');
  await preview.evaluate(el => { el.firstElementChild.style.pointerEvents = ''; });
  await preview.evaluate(el => { el.setAttribute('role', 'alertdialog'); });
  assert.equal(await issue(), 'popup-dialog');
  await wrapper.locator('[role=alertdialog]').evaluate(el => { el.setAttribute('role', 'dialog'); });
  await preview.evaluate(el => { el.style.display = 'none'; });
  await wrapper.evaluate(el => { el.style.visibility = ''; el.style.pointerEvents = ''; });
  assert.equal(await issue(), undefined);
  await preview.evaluate(el => { el.dataset.state = 'closed'; el.style.display = ''; });
  await wrapper.evaluate(el => { el.style.display = 'none'; });
  assert.equal(await issue(), undefined);
  await editor.fill('unfinished');
  assert.equal(await issue(), 'draft');
  await preview.evaluate(el => el.firstElementChild.firstElementChild.append(document.createElement('textarea')));
  assert.equal(await issue(), 'popup-preview');
});

test('Ubuntu permits only passive tooltip popovers, keeping dialogs, menus and drafts protected', async t => {
  const page = await offlinePage(t);
  const editor = page.locator('[data-codex-composer]');
  await page.evaluate(() => {
    const hint = document.createElement('div');
    hint.id = 'hint';
    hint.setAttribute('role', 'tooltip');
    hint.popover = 'hint';
    hint.style.pointerEvents = 'none';
    hint.innerHTML = '<span>Help</span>';
    document.body.append(hint);
    hint.showPopover();
  });
  const hint = page.locator('#hint');
  const issue = () => page.evaluate(surfaceIssue);
  assert.equal(await issue(), 'draft');
  await editor.fill('');
  assert.equal(await issue(), undefined);
  assert.ok(await hint.evaluate(el => el.matches(':popover-open')));
  for (const html of [
    '<button>Confirm</button>', '<a href="#">Open</a>', '<span tabindex="-1">Action</span>',
    '<span contenteditable="plaintext-only"></span>', '<span role="menuitem">Item</span>',
    '<span style="pointer-events:auto">Action</span>', '<span role="dialog"></span>',
    '<input>', '<textarea></textarea>', '<span popover>Nested</span>',
  ]) {
    await hint.evaluate((el, html) => { el.innerHTML = html; }, html);
    assert.match(await issue(), /^popup/, html);
  }
  await hint.evaluate(el => { el.innerHTML = '<span>Help</span>'; el.style.pointerEvents = 'auto'; });
  assert.match(await issue(), /^popup/);
  await hint.evaluate(el => { el.style.pointerEvents = 'none'; el.removeAttribute('role'); });
  assert.match(await issue(), /^popup/);
  await hint.evaluate(el => el.setAttribute('role', 'tooltip'));
  await page.evaluate(() => {
    const menu = document.createElement('div');
    menu.popover = 'manual';
    menu.setAttribute('role', 'menu');
    document.body.append(menu);
    menu.showPopover();
  });
  assert.match(await issue(), /^popup/);
  await page.evaluate(() => {
    document.querySelector('[role=menu]').remove();
    const dialog = document.createElement('dialog');
    document.body.append(dialog);
    dialog.show();
  });
  assert.equal(await issue(), 'popup-native');
});

test('Ubuntu ignores only a verified empty-editor prediction and keeps all draft guards', async t => {
  const page = await offlinePage(t);
  const editor = page.locator('[data-codex-composer]');
  for (const mode of ['accepted', 'atom', 'missing', 'stale', 'extra', 'composition', 'link',
    'unknown', 'nested', 'plaintext', 'inline', 'empty']) {
    await editor.evaluate(showPrediction, mode);
    const before = await editor.innerHTML();
    const reason = await page.evaluate(surfaceIssue);
    if (mode === 'empty' || mode === 'inline') assert.equal(reason, undefined, mode);
    else assert.match(reason, /^draft/, mode);
    assert.equal(await editor.innerHTML(), before);
  }
  await page.evaluate(() => {
    const cached = document.createElement('div');
    cached.hidden = true;
    cached.dataset.codexComposerRoot = '';
    cached.innerHTML = '<div data-codex-composer contenteditable="true">private draft</div>';
    document.body.append(cached);
  });
  assert.equal(await page.evaluate(surfaceIssue), 'draft-inactive');
  await page.evaluate(() => document.querySelector('[data-codex-composer-root][hidden]').remove());
  await editor.evaluate(e => e.setAttribute('data-composer-attachment', ''));
  assert.equal(await page.evaluate(surfaceIssue), 'attachment');
  await editor.evaluate(e => { e.removeAttribute('data-composer-attachment'); e.dataset.approvalRequest = ''; });
  assert.equal(await page.evaluate(surfaceIssue), 'approval');
});

test('one Ubuntu session applies and reverts a signed UI change with a prediction still present', { timeout: 40000 }, async t => {
  const page = await offlinePage(t);
  await page.evaluate(installLocalHost);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pt-offline-feed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const share = join(base, 'share'), state = join(base, 'guest'), release = join(base, 'f'.repeat(64));
  const local = join(base, 'work', '.runtime', 'ubuntu-dev');
  for (const dir of [share, state, local]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const service = await publisher(local, share);
  for (const dir of ['adapters', 'backend', 'bootstrap', 'contracts', 'frontend']) {
    await cp(new URL('../../src/' + dir, import.meta.url), join(release, 'src', dir), { recursive: true });
  }
  const original = await sourceFiles(join(release, 'src'));
  await writeFile(join(release, 'package.json'), JSON.stringify({ type: 'module',
    powertoolsUbuntu: { schema: 1, source: original.hash, publicKey: service.publicKey } }));
  await snapshot(base, 'edited', false);
  const edited = await sourceFiles(join(base, 'edited'));
  const updates = pairedUpdates(release, state, share);
  assert.ok(updates);
  const pipe = fixture(await page.context().newCDPSession(page));
  const running = linuxSession(pipe, 37, () => {}, (scoped, url) => workerRuntime(url, { pipe: scoped, home: state }), updates);
  async function ack(hash, phase, reason) {
    for (let i = 0; i < 100; i++) {
      const status = guestStatus(share);
      if (status?.source === hash.slice(0, 10) && status.phase === phase && status.mounted === 1 &&
          (!reason || status.diagnostic?.reason === reason)) return status;
      await page.waitForTimeout(100);
    }
    assert.fail('Missing guest status ' + phase + ' ' + JSON.stringify(guestStatus(share)));
  }
  try {
    await service.publish(original, () => true);
    const before = await ack(original.hash, 'mounted');
    assert.equal(before.feed, 'watching');
    await service.publish(edited, () => true);
    const blocked = await ack(original.hash, 'busy');
    assert.equal(blocked.session, before.session);
    assert.equal(blocked.diagnostic?.stage, 'initial');
    assert.equal(blocked.diagnostic?.reason, 'draft');
    assert.equal(blocked.diagnostic?.target, edited.hash.slice(0, 10));
    const editor = page.locator('[data-codex-composer]');
    assert.equal(await editor.textContent(), 'unsent draft');
    // An explicitly dismissed menu retained by the shell is not open.
    await page.evaluate(() => {
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.dataset.state = 'closed';
      menu.style.display = 'none';
      document.body.append(menu);
    });
    // A shell preview persists after the originating row loses hover.
    // Check that a real dialog still blocks, then leave the invisible
    // preview in place throughout the signed handover.
    await addThreadPreview(page);
    const wrapper = page.locator('[data-radix-popper-content-wrapper]');
    await wrapper.evaluate(el => { el.style.visibility = 'hidden'; el.style.pointerEvents = 'none'; });
    await page.evaluate(() => document.body.appendChild(document.createElement('dialog')).showModal());
    assert.equal((await ack(original.hash, 'busy', 'popup-native')).session, before.session);
    await page.evaluate(() => document.querySelector('dialog').close());
    await editor.evaluate(showPrediction, 'empty');
    const after = await ack(edited.hash, 'mounted');
    assert.equal(await page.locator('[role=dialog]').isVisible(), false);
    assert.equal(await editor.textContent(), 'Suggestion');
    assert.equal(after.diagnostic, undefined);
    assert.equal(before.session, after.session);
    assert.equal(after.feed, 'watching');
    assert.equal(await page.locator('button[data-codex-powertools-nav]').innerText(), 'Powertools Preview');
    assert.equal(await page.evaluate(() => window.testDocument), 'same page');
    await service.publish(null, () => true);
    assert.equal((await pairedUpdates(release, state, share).initial()).hash, edited.hash);
    await wrapper.evaluate(el => { el.style.visibility = ''; el.style.pointerEvents = ''; });
    const row = page.locator('[data-sidebar-archive-thread-id]');
    await row.hover();
    await service.publish(original, () => true);
    const restored = await ack(original.hash, 'mounted');
    assert.ok(await row.evaluate(el => el.matches(':hover')));
    assert.ok(await page.locator('[role=dialog]').isVisible());
    assert.equal(restored.session, before.session);
    assert.equal(restored.feed, 'watching');
    assert.equal(restored.diagnostic, undefined);
    assert.equal(await page.locator('button[data-codex-powertools-nav]').innerText(), 'Powertools');
    assert.equal(await page.evaluate(() => window.testDocument), 'same page');
    assert.equal(await editor.textContent(), 'Suggestion');
    assert.equal((await pairedUpdates(release, state, share).initial()).hash, original.hash);
  } finally {
    pipe.close();
    await running;
  }
});

test('Ubuntu changes the real worker only when idle and restores a bad release without navigating', { timeout: 40000 }, async t => {
  const page = await offlinePage(t);
  await page.evaluate(installLocalHost);
  const home = await mkdtemp(join(tmpdir(), 'pt-ubuntu-handover-'));
  const pipe = fixture(await page.context().newCDPSession(page));
  const fallback = { entry: new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url), hash: 'old' };
  let offer;
  const events = [], accepted = [], rejected = [];
  const updates = {
    fallback, async initial() { return fallback; },
    async candidate() {
      const current = offer;
      return current && {
        ...current, valid: () => offer === current,
        async accept() { accepted.push(current.hash); offer = undefined; },
        async reject() { rejected.push(current.hash); offer = undefined; },
      };
    },
    report(hash, phase, _windows, _mounted, detail) {
      events.push(hash + ':' + phase);
      if (detail) events.push(detail.stage + ':' + detail.reason);
    },
  };
  async function expectEvent(event) {
    const index = events.length;
    for (let i = 0; i < 80; i++) {
      if (events.slice(index).includes(event)) return;
      await page.waitForTimeout(100);
    }
    assert.fail('Expected ' + event + ', got ' + events.join(', '));
  }
  const running = linuxSession(pipe, 37, () => {}, (scoped, url) => workerRuntime(url, { pipe: scoped, home }), updates);
  try {
    const nav = page.locator('button[data-codex-powertools-nav]');
    const panel = page.locator('[data-codex-powertools-page]');
    const editor = page.locator('[data-codex-composer]');
    await expectEvent('old:mounted');
    await nav.evaluate(button => button.dataset.original = '1');
    offer = await snapshot(home, 'broken', true);
    await expectEvent('initial:draft');
    assert.equal(await editor.textContent(), 'unsent draft');
    await editor.fill('');
    await nav.click();
    await expectEvent('initial:panel');
    assert.ok(await panel.isVisible());
    await page.evaluate(() => { window.testBusy = true; });
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await expectEvent('initial:work');
    await page.evaluate(() => {
      const popup = document.createElement('div');
      popup.id = 'test-menu';
      popup.setAttribute('role', 'menu');
      popup.style.display = 'none';
      document.body.append(popup);
    });
    await expectEvent('initial:popup-menu');
    await page.evaluate(() => document.getElementById('test-menu').remove());
    assert.equal(await nav.getAttribute('data-original'), '1');
    assert(!events.includes('old:swapping'));
    await page.evaluate(() => { window.testBusy = false; });
    await expectEvent('old:recovered');
    assert.deepEqual(rejected, ['broken']);
    assert.deepEqual(accepted, []);
    assert.equal(await nav.innerText(), 'Powertools');
    offer = await snapshot(home, 'next', false);
    await expectEvent('next:updated');
    await expectEvent('next:mounted');
    assert.deepEqual(accepted, ['next']);
    assert.equal(await nav.count(), 1);
    assert.equal(await nav.innerText(), 'Powertools Preview');
    assert.equal(await page.evaluate(() => window.testDocument), 'same page');
    await nav.click();
    await panel.getByRole('tab', { name: '设置', exact: true }).click();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
  } finally {
    pipe.close();
    await running;
    await rm(home, { recursive: true, force: true });
  }
});
