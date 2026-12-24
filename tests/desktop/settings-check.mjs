// node tests/desktop/settings-check.mjs (local Playwright and Chrome, optionally CHROME_PATH).
// The offline page provides only the app shell. Install the current production
// bridge, then use its sample/present protocol with synthetic maintenance data.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';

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
const fixture = new URL('../../src/resource/previews/usage-overview-and-reset-radar.html?manual', import.meta.url);
const output = 'output/settings-check';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true, executablePath, chromiumSandbox: true,
  args: ['--disable-background-networking', '--no-first-run'],
});
try {
  const page = await browser.newPage({
    offline: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
    viewport: { width: 1280, height: 960 },
  });
  const errors = [];
  page.setDefaultTimeout(4500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith('file:')) errors.push(request.url()); });
  await page.goto(fixture.href);
  // Only open the dashboard shadow in this headless fixture so Playwright
  // can drive the real trusted click handlers and keyboard controls.
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      return attach.call(this, this.hasAttribute('data-codex-powertools-page') ? { mode: 'open' } : init);
    };
  });
  await page.evaluate(bridgeScript(60_000));
  const panel = page.locator('[data-codex-powertools-page]');
  const tab = name => panel.getByRole('tab', { name, exact: true });
  const pane = panel.getByRole('tabpanel', { name: '设置' });
  const button = name => pane.getByRole('button', { name, exact: true });
  const confirm = pane.getByRole('group', { name: '确认版本切换' });
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, name + '.png') });
  };
  const focused = locator => locator.evaluate(el => el.getRootNode().activeElement === el);
  const action = async expected => {
    const actual = await page.evaluate(() => globalThis.__codexPowertoolsBridge.sample().tracker?.action);
    assert.equal(actual, expected, 'Unexpected maintenance action');
  };
  const present = async (settings, staleOwner = false) => {
    const result = await page.evaluate(({ settings, staleOwner }) => {
      const bridge = globalThis.__codexPowertoolsBridge;
      const { tracker, quotaEpoch, ownerRevision } = bridge.sample();
      return { page: tracker.page, action: tracker.action, accepted: bridge.present({
        quotaEpoch, ownerRevision: staleOwner ? -1 : ownerRevision,
        tracker: { serial: tracker.serial, quota: { state: 'loading' }, settings },
      }).accepted };
    }, { settings, staleOwner });
    assert.equal(result.page, 'settings');
    assert.equal(result.action, undefined, 'Unexpected extra maintenance action');
    assert.equal(result.accepted, true);
  };
  const fits = async () => {
    const overflow = await panel.locator('.scroll,.head,.pt-settings,.pt-settings .card,.pt-settings button,.pt-confirm')
      .evaluateAll(nodes => nodes.filter(el => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.className, el.scrollWidth, el.clientWidth]));
    assert.deepEqual(overflow, [], 'Horizontal clipping in settings');
  };
  const local = {
    source: 'source', activeVersion: '1.2.0', channel: 'main', density: 'standard',
    local: true, eligible: true, watching: true, phase: 'idle', components: ['desktop', 'cli'],
  };
  const packageView = { ...local, source: 'package', local: false, eligible: false, watching: false };
  const offer = {
    token: '00000000-0000-4000-8000-000000000001', channel: 'dev', version: '1.3.0-beta.2', size: 2621440,
    notes: '新增终端底栏三档密度。\n修复窄窗口中较长分支名称的显示。',
  };
  const ready = {
    ...local, phase: 'ready', channel: 'dev', available: offer, installed: '1.2.0',
    checkedAt: Date.parse('2026-12-21T10:12:00+08:00'),
    alternate: { token: '00000000-0000-4000-8000-000000000002', version: '1.2.0', channel: 'main', notes: '' },
  };

  await page.locator('[data-codex-powertools-nav]').click();
  assert.deepEqual(await panel.getByRole('tab').allTextContents(), ['概览', '重置雷达', '设置']);
  await tab('概览').focus();
  for (const [key, label] of [['End', '设置'], ['ArrowRight', '概览'], ['ArrowLeft', '设置'],
    ['Home', '概览'], ['ArrowRight', '重置雷达'], ['ArrowRight', '设置']]) {
    await page.keyboard.press(key);
    assert.equal(await focused(tab(label)), true, key);
    assert.equal(await tab(label).getAttribute('aria-selected'), 'true');
    assert.equal(await panel.locator('[role=tab][tabindex="0"]').count(), 1);
    assert.equal(await panel.getByRole('tabpanel', { name: label }).isVisible(), true);
  }
  assert.match(await pane.innerText(), /正在读取本机安装状态/);
  await present(undefined);
  assert.match(await pane.innerText(), /设置暂不可用/);
  // Local install controls remain usable even during account revalidation.
  await present(local, true);
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['系统与维护', '终端显示', '关于']);
  assert.match(await pane.innerText(), /本地源码 · biyi/);
  assert.match(await pane.innerText(), /启动自动检查.*确认后安装/);
  assert.equal(await button('尚未安装发行包').isDisabled(), true);
  assert.equal(await button('标准').getAttribute('aria-pressed'), 'true');
  assert.equal(await button('正式版').getAttribute('aria-pressed'), 'true');
  await button('正式版').click();
  await action(undefined);
  await button('测试版').evaluate(el => el.click());
  await action(undefined);
  for (const [label, value] of [['精简', 'compact'], ['详细', 'detail'], ['标准', 'standard']]) {
    await button(label).click();
    await action('pt:density:' + value);
    await present({ ...local, density: value });
    assert.equal(await button(label).getAttribute('aria-pressed'), 'true');
  }
  await button('测试版').click();
  await action('pt:channel:dev');
  await present({ ...local, channel: 'dev' });
  assert.equal(await button('测试版').getAttribute('aria-pressed'), 'true');
  await button('检查更新').click();
  await action('pt:check');
  for (const phase of ['checking', 'applying', 'pending']) {
    await present({ ...ready, phase });
    assert.equal(await pane.locator('button:enabled').count(), 0, phase);
    if (phase === 'checking') assert.match(await pane.innerText(), /正在检查/);
  }
  await present(ready);
  assert.ok((await pane.innerText()).includes('发现测试版 v' + offer.version));
  await pane.locator('summary').click();
  assert.equal(await pane.locator('details p').innerText(), offer.notes);
  await fits();
  await shot('settings-light');
  await button('切换并更新').click();
  await action(undefined);
  await present(ready);
  assert.match(await confirm.innerText(), /桌面插件 和 CLI.*2\.50 MB/);
  assert.equal(await focused(button('取消')), true);
  await shot('confirm-light');
  await button('取消').click();
  await action(undefined);
  assert.equal(await confirm.isVisible(), false);
  await button('切换并更新').click();
  await present({ ...ready, available: { ...offer, token: '00000000-0000-4000-8000-000000000003' } });
  assert.equal(await confirm.isVisible(), false, 'New offer must revoke old confirmation');
  await button('切换并更新').click();
  await tab('概览').click();
  await tab('设置').click();
  await present(ready);
  assert.equal(await confirm.isVisible(), false, 'Leaving settings must revoke confirmation');
  await button('稍后').click();
  await action('pt:later');
  await present({ ...local, channel: 'dev', message: '本次已跳过，下次启动会再次检查。' });
  assert.equal(await button('切换并更新').count(), 0);
  await button('检查更新').click();
  await action('pt:check');
  await present(ready);
  await button('切换并更新').click();
  await action(undefined);
  await button('确认下载并更新').click();
  await action('pt:confirm:' + offer.token);
  assert.equal(await confirm.isVisible(), false);
  await button('切换到正式版 v1.2.0').click();
  await action(undefined);
  await button('确认切换').click();
  await action('pt:confirm:' + ready.alternate.token);
  const source = { token: '00000000-0000-4000-8000-000000000004', version: 'biyi', notes: '' };
  await present({ ...packageView, channel: 'dev', local: true, eligible: true, alternate: source });
  await button('切换到本地源码 biyi').click();
  await action(undefined);
  await button('确认切换').click();
  await action('pt:confirm:' + source.token);
  await present({ ...packageView, channel: 'dev', local: true });
  assert.equal(await button('返回本地源码').isDisabled(), true);
  await button('正式版').click();
  await action('pt:channel:main');
  await present({ ...packageView, components: ['desktop'], phase: 'error', message: '检查失败，请稍后重试。' });
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['关于']);
  assert.match(await pane.getByRole('status').innerText(), /检查失败/);

  const released = { ...ready, ...packageView, phase: 'ready', channel: 'dev' };
  await present({ ...released, components: ['desktop'] });
  await button('更新').click();
  assert.doesNotMatch(await confirm.innerText(), /CLI/);
  assert.doesNotMatch(await pane.innerText(), /已安装发行包/);
  await button('取消').click();
  const long = '<img src="invalid" onerror="window.bad=true">' + 'a'.repeat(512);
  for (const theme of ['light', 'dark']) {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    await page.setViewportSize({ width: 505, height: 850 });
    await present(released);
    await page.waitForFunction(mode => getComputedStyle(document.querySelector('[data-codex-powertools-page]')
      .shadowRoot.querySelector('[data-pt-root]')).colorScheme === mode, theme);
    await button('更新').click();
    await action(undefined);
    assert.equal(await confirm.isVisible(), true);
    await fits();
    await shot('confirm-narrow-' + theme);
    await button('取消').click();
    await page.setViewportSize({ width: 425, height: 750 });
    await present({ ...released, message: long, activeVersion: long, available: { ...offer, notes: long } });
    await pane.locator('summary').click();
    assert.equal(await pane.locator('details p').innerText(), long);
    assert.equal(await pane.locator('img').count(), 0);
    assert.equal(await page.evaluate(() => window.bad), undefined);
    await fits();
  }
  await page.setViewportSize({ width: 1280, height: 960 });
  await present({ ...local, eligible: false, watching: false });
  assert.match(await pane.innerText(), /已暂停/);
  await pane.evaluate(el => el.closest('.scroll').scrollTop = 0);
  await shot('paused-dark');
  await action(undefined);
  await page.evaluate(() => globalThis.__codexPowertoolsBridge.dispose());
  assert.deepEqual(errors, [], 'Renderer must stay offline and error-free');
  console.log('Offline settings interactions, confirmations, themes and narrow layouts passed. Screenshots in ' + output);
} finally {
  await browser.close();
}
