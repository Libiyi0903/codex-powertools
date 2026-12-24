// Offline lifecycle test. The real dashboard and renderer run inside a
// synthetic document. No desktop client, network or account is involved.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { ResetRadar } from '../../src/backend/reset-radar/radar-controller.ts';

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
const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
  args: ['--disable-background-networking', '--no-first-run'] });
try {
  const page = await browser.newPage({ offline: true, reducedMotion: 'reduce', viewport: { width: 1160, height: 820 } });
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith('file:')) errors.push(request.url()); });
  await page.goto(new URL('../../src/resource/previews/usage-overview-and-reset-radar.html?manual', import.meta.url).href);
  const editor = page.locator('#editor');
  await editor.fill('keep this draft');
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      return attach.call(this, this.matches('[data-codex-powertools-page]') ? { mode: 'open' } : init);
    };
    const messages = new Set(), observers = new Set(), timers = new Set();
    const add = window.addEventListener, remove = window.removeEventListener;
    const observe = MutationObserver.prototype.observe, disconnect = MutationObserver.prototype.disconnect;
    const start = window.setInterval, stop = window.clearInterval;
    window.addEventListener = function (...args) {
      if (args[0] === 'message') messages.add(args[1]);
      return add.apply(this, args);
    };
    window.removeEventListener = function (...args) {
      if (args[0] === 'message') messages.delete(args[1]);
      return remove.apply(this, args);
    };
    MutationObserver.prototype.observe = function (...args) {
      if (args[1]?.attributeFilter?.includes('data-above-composer-conversation-id')) observers.add(this);
      return observe.apply(this, args);
    };
    MutationObserver.prototype.disconnect = function () {
      observers.delete(this);
      return disconnect.call(this);
    };
    window.setInterval = function (...args) {
      const id = start.apply(this, args);
      timers.add(id);
      return id;
    };
    window.clearInterval = function (id) {
      timers.delete(id);
      stop.call(this, id);
    };
    window.probe = () => [messages.size, observers.size, timers.size,
      document.querySelectorAll('[data-codex-powertools=metrics],[data-codex-powertools-git]').length];
  });
  await page.evaluate(bridgeScript(60000, 'offline-test', undefined, true));
  const counts = () => page.evaluate(() => window.probe());
  const mode = (enabled, revision) => page.evaluate(({ enabled, revision }) => {
    return window.__codexPowertoolsBridge.settingsOnly(!enabled, {
      source: 'source', activeVersion: '1.0.0', channel: 'main', components: ['desktop'], phase: 'idle',
      preferences: { revision, enabled, autoCheckUpdates: true, autoInstallUpdates: false },
    });
  }, { enabled, revision });
  const nav = page.locator('[data-codex-powertools-nav]');
  const panel = page.locator('[data-codex-powertools-page]');
  const refresh = panel.locator('button.round:visible');
  const off = [0, 0, 0, 0];
  assert.deepEqual(await counts(), off);
  assert.ok((await mode(false, 0)).available);
  await nav.click();
  assert.equal(await panel.locator('#pt-enabled').getAttribute('aria-checked'), 'false');
  assert.equal(await refresh.count(), 0);
  assert.deepEqual(await counts(), off);
  assert.equal((await mode(false, 0)).action, undefined);
  await panel.locator('#pt-check').click();
  assert.equal((await mode(false, 0)).action, 'pt:check');
  // A paused document has no change listener. Closing before the next
  // host poll must not silently cancel an explicit resume click.
  await panel.locator('#pt-enabled').click();
  await page.keyboard.press('Escape');
  assert.equal(await panel.isVisible(), false);
  assert.equal((await mode(false, 0)).action, 'pt:pref:enabled:1:0');
  assert.equal((await mode(false, 0)).action, undefined);
  await nav.click();
  await mode(true, 1);
  assert.equal(await panel.locator('[data-pt-root]').getAttribute('data-page'), 'settings');
  assert.equal(await panel.getByRole('tablist').isVisible(), true);
  await panel.locator('#pt-enabled').click();
  await nav.click();
  const sample = () => page.evaluate(() => window.__codexPowertoolsBridge.sample());
  const closed = await sample();
  assert.equal(closed.tracker, undefined);
  assert.equal(closed.disableRequest, 1, 'closing the panel must not revoke a pause click');
  assert.equal((await sample()).disableRequest, undefined, 'each request is delivered once');
  assert.deepEqual(await counts(), [2, 1, 0, 1]);
  await mode(false, 2);
  assert.deepEqual(await counts(), off);
  assert.equal(await editor.textContent(), 'keep this draft');
  assert.ok(await editor.evaluate(el => document.activeElement === el));
  // Another window resumes before the next poll. Do not replay the old command.
  await nav.click();
  await panel.locator('#pt-enabled').click();
  await nav.click();
  await mode(true, 3);
  assert.equal((await sample()).tracker?.action, undefined);
  await nav.click();
  await panel.getByRole('tab', { name: '设置' }).click();
  await mode(true, 3);
  await panel.locator('#pt-enabled').click();
  await panel.getByRole('tab', { name: '概览' }).click();
  assert.equal((await sample()).disableRequest, 3);
  await panel.getByRole('tab', { name: '设置' }).click();
  await mode(true, 3);
  await panel.locator('#pt-enabled').click();
  await mode(false, 4);
  await mode(true, 5);
  const afterSync = await sample();
  assert.equal(afterSync.tracker?.action, undefined);
  assert.equal(afterSync.disableRequest, undefined);
  await nav.click();
  await mode(false, 6);
  // A pause from another window must also remove an already open dashboard.
  for (const [index, tab] of ['概览', '重置雷达'].entries()) {
    assert.ok((await mode(true, 7 + 2 * index)).available,
      'a closed settings panel must acknowledge that chat enhancements resumed');
    await nav.click();
    await panel.getByRole('tab', { name: tab }).click();
    await page.evaluate(radar => {
      const bridge = window.__codexPowertoolsBridge;
      const { tracker, quotaEpoch, ownerRevision } = bridge.sample();
      bridge.present({ quotaEpoch, ownerRevision,
        tracker: { serial: tracker.serial, quota: { state: 'loading' }, radar, usage: { state: 'network' } } });
    }, new ResetRadar().view());
    await refresh.evaluate(button => { window.staleRefresh = button.onclick; });
    await refresh.click();
    assert.ok((await mode(false, 8 + 2 * index)).available);
    assert.deepEqual(await counts(), off);
    assert.equal(await panel.locator('[data-pt-root]').getAttribute('data-page'), 'settings');
    assert.equal(await refresh.count(), 0);
    await page.evaluate(() => window.staleRefresh({ isTrusted: true }));
    assert.equal((await mode(false, 8 + 2 * index)).action, undefined);
    assert.equal(await page.evaluate(() => window.__codexPowertoolsBridge.present({
      updateNotice: { version: '2.0.0', channel: 'main' },
    }).accepted), false);
    assert.equal(await page.locator('[data-codex-powertools-update]').count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(), false);
  }
  await page.evaluate(() => window.__codexPowertoolsBridge.dispose());
  assert.equal(await editor.textContent(), 'keep this draft');
  assert.deepEqual(await counts(), off);
  assert.deepEqual(errors, []);
  console.log('Settings-only startup, pause, resume, subscription cleanup, draft and refresh guards passed.');
} finally {
  await browser.close();
}
