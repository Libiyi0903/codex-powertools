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
      return attach.call(this, this.matches('[data-codex-powertools-page],[data-codex-powertools-update]') ? { mode: 'open' } : init);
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
    local: true, eligible: true, watching: true, phase: 'idle', components: ['desktop', 'cli'], updaterVersion: 2,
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

  const nav = page.locator('[data-codex-powertools-nav]');
  const notice = page.locator('[data-codex-powertools-update]');
  const announce = async (version, source = true) => {
    await page.evaluate(({version, source}) => {
      const bridge = globalThis.__codexPowertoolsBridge;
      const {tracker, quotaEpoch, ownerRevision, revision, threadId} = bridge.sample();
      bridge.present({ quotaEpoch, ownerRevision, revision, threadId, label: null,
        tracker: tracker ? {serial: tracker.serial, quota: {state:'loading'}} : undefined,
        updateNotice: version ? {version, source, channel: version.includes('beta')?'dev':'main'} : null });
    }, {version, source});
  };
  const later = notice.getByRole('button',{name:'稍后'});
  const review = notice.getByRole('button',{name:'现在更新'});
  const checkCorner = async (avoidComposer = false) => {
    await page.waitForFunction(avoid => {
      const card = document.querySelector('[data-codex-powertools-update]')?.getBoundingClientRect();
      const pane = document.querySelector('[data-app-shell-focus-area=main],main').getBoundingClientRect();
      const editor = document.querySelector('[data-codex-composer-root]').getBoundingClientRect();
      const bottom = avoid ? editor.top - 12 : Math.min(innerHeight, pane.bottom) - 16;
      return card && Math.abs(card.bottom - bottom) <= 1 && Math.abs(card.right - pane.right + 16) <= 1 &&
        card.left >= pane.left + 15 && card.top > pane.top;
    }, avoidComposer);
    assert.equal(await notice.isVisible(),true);
    assert.equal(await notice.locator('section').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  };
  await nav.focus();
  await announce('1.2.1');
  await announce('1.2.1');
  assert.equal(await notice.count(),1);
  assert.equal(await focused(nav),true,'Notification should not take focus');
  assert.match(await notice.locator('section').innerText(),/正式版 v1\.2\.1.*暂停源码热更新/s);
  await later.evaluate(el=>el.click());
  assert.equal(await notice.isVisible(),true);
  await checkCorner(true);
  await shot('update-notice');
  const cornerShot = async name => {
    const {width,height} = page.viewportSize();
    await page.screenshot({path: join(output, name+'.png'),clip:{x:width-388,y:height-328,width:388,height:328}});
  };
  await cornerShot('notice-light');
  // Reflow on a taller draft, an open right panel and narrow windows,
  // without sending another offer or reading any draft contents.
  const editor = page.locator('#editor');
  await editor.evaluate(el=>el.style.minHeight='118px');
  await checkCorner(true);
  await editor.evaluate(el=>el.style.minHeight='');
  await page.locator('main').evaluate(main=>{
    const git = document.createElement('div');
    git.dataset.codexPowertoolsGit = '';
    const top = main.querySelector('[data-codex-composer-root]').getBoundingClientRect().top;
    git.style.cssText = 'position:fixed;right:50px;width:200px;height:27px;top:'+(top-32)+'px';
    main.append(git);
  });
  await announce('1.2.1');
  const gitStrip = page.locator('main > [data-codex-powertools-git]');
  const cardBounds = await notice.boundingBox();
  assert.ok(cardBounds.y+cardBounds.height <= (await gitStrip.boundingBox()).y-11);
  await gitStrip.evaluate(el=>el.remove());
  await page.locator('main').evaluate(el=>el.style.marginRight='350px');
  await checkCorner(true);
  await page.locator('main').evaluate(el=>el.style.marginRight='');
  await page.setViewportSize({width:1920,height:900});
  await checkCorner();
  await shot('update-notice-wide');
  await page.setViewportSize({width:505,height:800});
  await page.evaluate(()=>document.documentElement.classList.add('dark'));
  await checkCorner(true);
  await page.waitForFunction(()=>document.querySelector('[data-codex-powertools-update]').hasAttribute('data-dark'));
  await shot('update-notice-dark');
  await cornerShot('notice-dark');
  await page.locator('main').evaluate(el=>{
    el.style.setProperty('--color-background-primary-solid','#cde3ff');
    el.style.setProperty('--color-text-primary-solid','#0d1823');
    el.style.setProperty('--radius-button-action','13px');
  });
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-codex-powertools-update]')
    .shadowRoot.querySelector('button:last-child')).backgroundColor==='rgb(205, 227, 255)');
  assert.equal(await review.evaluate(el=>getComputedStyle(el).borderRadius),'13px');
  assert.equal(await review.evaluate(el=>getComputedStyle(el).color),'rgb(13, 24, 35)');
  await page.locator('main').evaluate(el=>{
    for(const name of ['--color-background-primary-solid','--color-text-primary-solid','--radius-button-action'])
      el.style.removeProperty(name);
    document.documentElement.classList.remove('dark');
  });
  await page.setViewportSize({width:1280,height:960});
  await checkCorner(true);
  await later.click();
  assert.equal(await focused(nav),true);
  assert.equal(await notice.count(),0);
  const sample = () => page.evaluate(()=>globalThis.__codexPowertoolsBridge.sample());
  assert.equal((await sample()).deferUpdate,'1.2.1');
  assert.equal((await sample()).deferUpdate,undefined);
  await announce('1.2.1');
  assert.equal(await notice.count(),0);
  await announce('1.2.2');
  await review.click();
  await present(ready);
  assert.equal(await confirm.isVisible(),false,'Stale notice must not confirm another version');
  await tab('概览').click();
  await announce(offer.version);
  await checkCorner();
  await review.click();
  await present(ready);
  assert.equal(await confirm.isVisible(),true);
  assert.equal(await notice.count(),0);
  assert.equal(await focused(button('取消')),true);
  await action(undefined);
  await button('取消').click();
  await nav.click();
  await nav.click();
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
  assert.match(await pane.innerText(), /开发模式运行中/);
  assert.match(await pane.innerText(), /本地源码 · biyi · 基础版本 v1\.2\.0/);
  assert.match(await pane.innerText(), /已启用.*自动加载本地修改/);
  assert.match(await pane.innerText(), /启动时自动检查.*确认后安装/);
  assert.equal(await button('尚未安装发行包').count(), 0);
  assert.equal(await pane.locator('section').first().getByRole('button').count(), 0);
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
  const cached = { ...ready, cached: true, message: '已通过备用来源检查更新。' };
  await present(cached);
  assert.match(await pane.innerText(), /缓存结果 · 上次检查/);
  assert.equal(await pane.getByRole('status').innerText(), cached.message);
  assert.match(await pane.innerText(), /已安装发行包 v1\.2\.0，当前使用本地源码/);
  assert.ok((await pane.innerText()).includes('发现测试版 v' + offer.version));
  await pane.locator('summary').click();
  assert.equal(await pane.locator('details p').innerText(), offer.notes);
  await fits();
  await shot('settings-light');
  await button('现在更新').click();
  await action(undefined);
  await present(cached);
  assert.match(await confirm.innerText(), /桌面插件 和 CLI.*2\.50 MB/);
  assert.match(await confirm.innerText(), /暂停 biyi 源码热更新/);
  assert.equal(await focused(button('取消')), true);
  await shot('confirm-light');
  await button('取消').click();
  await action(undefined);
  assert.equal(await confirm.isVisible(), false);
  await button('现在更新').click();
  await present({ ...ready, available: { ...offer, token: '00000000-0000-4000-8000-000000000003' } });
  assert.equal(await confirm.isVisible(), false, 'New offer must revoke old confirmation');
  await button('现在更新').click();
  await tab('概览').click();
  await tab('设置').click();
  await present(ready);
  assert.equal(await confirm.isVisible(), false, 'Leaving settings must revoke confirmation');
  await button('稍后').click();
  await action('pt:later:' + offer.version);
  await present({ ...ready, deferred: true });
  assert.equal(await button('稍后').count(), 0);
  assert.match(await pane.getByRole('status').innerText(), /已选择稍后/);
  await button('现在更新').click();
  await action(undefined);
  assert.equal(await confirm.isVisible(), true);
  await button('取消').click();
  await button('检查更新').click();
  await action('pt:check');
  await present(ready);
  await button('现在更新').click();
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
  assert.match(await pane.innerText(), /发行包运行中/);
  assert.match(await pane.innerText(), /请先回到 biyi 分支/);
  assert.equal(await button('切换到本地源码 biyi').count(), 0);
  await button('正式版').click();
  await action('pt:channel:main');
  const limited = { ...packageView, components: ['desktop'], phase: 'error',
    message: 'GitHub 请求已达上限，请在 20:47:05 后重试。', retryAt: Date.now() + 60_000 };
  await present(limited);
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['关于']);
  assert.equal(await pane.getByRole('status').innerText(), limited.message);
  assert.equal(await button('检查更新').isDisabled(), true);
  await present({ ...limited, retryAt: Date.now() - 1000 });
  assert.equal(await button('检查更新').isEnabled(), true);
  await present({ ...limited, retryAt: undefined, message: '下载发行清单超时。' });
  assert.equal(await pane.getByRole('status').innerText(), '下载发行清单超时。');
  assert.equal(await button('检查更新').isEnabled(), true);

  const released = { ...ready, ...packageView, phase: 'ready', channel: 'dev' };
  await present({ ...released, components: ['desktop'] });
  await button('现在更新').click();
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
    await button('现在更新').click();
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
