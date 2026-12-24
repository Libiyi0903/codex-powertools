// node tests/desktop/split-check.mjs — isolated Chromium, no desktop connection or account.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { exampleRows, threadA, threadB } from '../fixtures/metrics-fixtures.ts';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
const executablePath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Bin/chrome.exe'),
].find(path => existsSync(path));
const browser = await chromium.launch({ headless: true, executablePath, chromiumSandbox: true,
  args: ['--disable-background-networking', '--no-first-run'] });
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1600, height: 840 } });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => errors.push(request.url()));
  await page.setContent('<!doctype html><body></body>');
  // Reuse the full native-control and draft checks on both sides.
  assert.equal(await page.evaluate(fixture, threadB), true);
  await page.evaluate(() => {
    window.side = fixture;
    side.root.remove();
    side.root.id = 'side';
    side.root.style.left = '800px';
    side.root.style.width = '760px';
    side.editor.textContent = 'side draft';
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); };
  });
  assert.equal(await page.evaluate(fixture, threadA), true);
  await page.evaluate(id => {
    fixture.root.style.width = '740px';
    const main = document.createElement('main');
    main.dataset.appShellFocusArea = 'main';
    document.body.append(main);
    main.append(fixture.root);
    const active = document.createElement('button');
    active.dataset.appActionSidebarThreadActive = 'true';
    active.dataset.sidebarArchiveThreadId = id;
    active.dataset.appActionSidebarThreadKind = active.dataset.appActionSidebarThreadHostId = 'local';
    document.body.prepend(active);
  }, threadA);
  await page.evaluate(bridgeScript(30_000));
  const sample = () => page.evaluate(() => __codexPowertoolsBridge.sample());
  const present = frame => page.evaluate(value => __codexPowertoolsBridge.present(value), frame);
  const send = (method, params) => page.evaluate(data => window.dispatchEvent(new MessageEvent('message',
    { source: window, origin: location.origin, data })), { hostId: 'local', type: 'mcp-notification', method, params });
  const model = new MetricAccumulator(threadA);
  for (const row of exampleRows()) model.add(row);
  function frame({ revision, threadId }, label, used, speed) {
    return { revision, threadId, label, metrics: { ...model.snapshot(), window: 10000, used, speed },
      quota: { state: 'ready', checkedAt: Date.now(), windows: [{ minutes: 300, remaining: 65, resetsAt: null }] },
      git: { seq: 0, scope: label, waiting: false, directory: 'C:/' + label, folder: label, choices: [] } };
  }
  const values = () => page.evaluate(() => [fixture, side].map(f => [
    f.inline() && f.nativeIntact(), f.ui('[data-metric=context] span').textContent,
    f.ui('[data-metric=session] span').textContent, f.ui('.quota-left')?.textContent,
    f.git('[data-git=folder]')?.textContent, f.editor.textContent,
  ]));
  const main = await sample();
  const left = frame(main, 'Alpha', 1200, 13);
  assert.equal((await present(left)).visible, true);
  await page.evaluate(() => {
    fixture.before = fixture.host();
    const panel = document.createElement('aside');
    panel.dataset.appShellFocusArea = 'right-panel';
    panel.dataset.appActionTimelineScroll = '';
    panel.innerHTML = '<div data-turn-key>Turn <span data-content-search-turn-key="019cf000-0000-7000-8000-000000000003"></span></div>';
    side.root.dataset.threadScrollFooter = '';
    panel.append(side.root);
    document.body.append(panel);
    side.editor.focus();
  });
  const split = await sample();
  const right = split.panes?.[0];
  assert.deepEqual([split.threadId, right?.threadId], [threadA, threadB]);
  assert.equal(split.revision, main.revision);
  assert.notEqual(split.revision, right.revision);
  assert.notEqual(split.paneId, right.paneId);
  const reply = frame(right, 'Bravo', 7600, 42);
  assert.equal((await present(reply)).visible, true);
  assert.equal((await present(left)).visible, true);
  assert.equal(await page.evaluate(() => document.activeElement === side.editor), true);
  const expected = [[true, '12%', '13.0 tok/s', '65%', 'Alpha', 'test draft'],
    [true, '76%', '42.0 tok/s', '65%', 'Bravo', 'side draft']];
  assert.deepEqual(await values(), expected);

  // The page has no worker. A real button click queues a synthetic request only.
  await send('turn/started', { threadId: threadB, turn: { id: 'side-turn' } });
  await page.locator('#side [data-git=folder]').click();
  const action = await sample();
  assert.equal(action.gitAction, undefined);
  assert.equal(action.panes[0].gitAction.kind, 'open');
  assert.equal(action.panes[0].desktopTask.task, 'busy');
  assert.notEqual(action.desktopTask.task, 'busy');
  const valid = () => page.evaluate(({ threadId, revision, gitAction }) =>
    __codexPowertoolsBridge.validGit(threadId, revision, gitAction.seq), action.panes[0]);
  assert.equal(await valid(), true);

  // Even returning to the same ID in one mutation batch retires its old frame.
  await page.evaluate(id => {
    side.portal.dataset.aboveComposerConversationId = id.slice(0, -1) + '3';
    side.portal.dataset.aboveComposerConversationId = id;
  }, threadB);
  const rebound = await sample();
  assert.notEqual(rebound.panes[0].revision, right.revision);
  assert.equal(await valid(), false);
  assert.equal((await present(reply)).accepted, false);
  const fresh = frame(rebound.panes[0], 'Bravo', 7600, 42);
  assert.equal((await present(fresh)).visible, true);
  assert.equal((await present({ ...fresh, revision: main.revision })).accepted, false);
  assert.deepEqual(await values(), expected);

  // A second real editor in the same pane invalidates that pane alone.
  await page.evaluate(() => {
    side.extra = side.editor.cloneNode(true);
    side.root.append(side.extra);
  });
  const conflict = await sample();
  assert.equal(conflict.panes[0].state, 'ambiguous-composer');
  assert.equal(conflict.revision, main.revision);
  assert.equal(await page.evaluate(() => !side.host() && !side.gitHost() && fixture.inline()), true);
  await page.evaluate(() => side.extra.remove());

  // The selected sidebar row is not evidence of the side draft's identity.
  await page.evaluate(() => { delete side.portal.dataset.aboveComposerConversationId; });
  const draft = (await sample()).panes[0];
  assert.equal(draft.state, 'no-thread');
  assert.equal(draft.threadId, null);
  assert.equal(draft.pending, undefined);
  assert.equal((await present(fresh)).accepted, false);
  assert.equal((await present({ revision: draft.revision, threadId: null, label: null, quota: fresh.quota })).visible, true);
  assert.equal(await page.evaluate(() => !side.gitHost() && side.ui('[data-metric=context]').hidden &&
    side.ui('[data-metric=session]').hidden && side.ui('.quota-left').textContent === '65%'), true);
  assert.deepEqual((await values())[0], expected[0]);

  await send('account/updated', { authMode: 'chatgpt' });
  await present(left);
  assert.deepEqual((await values()).map(row => row[3]), [undefined, undefined]);
  await page.evaluate(() => side.root.remove());
  assert.equal((await sample()).revision, main.revision);
  assert.equal(await page.evaluate(() => fixture.host() === fixture.before && fixture.inline() &&
    fixture.nativeIntact() && !side.host() && !side.gitHost() && side.editor.textContent === 'side draft'), true);
  await page.evaluate(() => { side.root.style.left = '100px'; fixture.root.after(side.root); });
  assert.equal((await sample()).state, 'ambiguous-composer');
  assert.equal(await page.locator('[data-codex-powertools],[data-codex-powertools-git]').count(), 0);
  // Older shells have no named regions and may render the side root first.
  await page.evaluate(id => {
    delete fixture.root.parentElement.dataset.appShellFocusArea;
    side.root.style.left = '800px';
    side.portal.dataset.aboveComposerConversationId = id;
    document.body.prepend(side.root);
  }, threadB);
  const fallback = await sample();
  assert.deepEqual([fallback.threadId, fallback.panes?.[0].threadId], [threadA, threadB]);
  await page.evaluate(() => __codexPowertoolsBridge.dispose());
  assert.equal(await page.locator('[data-codex-powertools],[data-codex-powertools-git]').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Split composer metrics, quota, task, Git, stale frames and cleanup passed');
} finally {
  await browser.close();
}
