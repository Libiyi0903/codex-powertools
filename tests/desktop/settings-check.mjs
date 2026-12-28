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
import { checkContrast } from './text-contrast.mjs';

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
  const toggle = name => pane.getByRole('switch', { name, exact: true });
  const enabled = toggle('启用 Powertools');
  const auto = toggle('启动时自动检查更新');
  const hot = toggle('空闲时自动热更新');
  const channel = pane.getByRole('combobox', { name: '更新渠道' });
  const menu = pane.getByRole('listbox', { name: '更新渠道' });
  const stable = menu.getByRole('option', { name: '稳定版 (Stable)' });
  const beta = menu.getByRole('option', { name: '测试版 (Beta)' });
  const confirm = pane.getByRole('group', { name: /^确认版本(更新|切换)$/ });
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, name + '.png') });
  };
  const focused = locator => locator.evaluate(el => el.getRootNode().activeElement === el);
  const checkInline = async trigger => {
    assert.equal(await pane.locator('.pt-confirm').count(),1,'Only one request may be pending');
    const state = await trigger.evaluate(el => {
      const option=el.closest('.pt-option'), group=option.nextElementSibling;
      if(!group?.matches('.pt-confirm[role=group]'))return null;
      const panel=group.getBoundingClientRect(), row=option.getBoundingClientRect();
      const viewport=el.closest('.scroll').getBoundingClientRect();
      const cancel=group.querySelector('button').getBoundingClientRect();
      return {
        linked:el.getAttribute('aria-controls')===group.id,
        below:Math.abs(panel.top-row.bottom)<=1,
        visible:panel.top>=viewport.top-1&&panel.bottom<=viewport.bottom+1,
        actionable:cancel.top>=viewport.top&&cancel.bottom<=viewport.bottom,
      };
    });
    assert.deepEqual(state,{linked:true,below:true,visible:true,actionable:true},'Confirmation must follow its own row and scroll into view');
    assert.equal(await focused(button('取消')),true);
  };
  const contrast = [];
  const checkConfirmationContrast = async () => {
    contrast.push(await checkContrast(pane.locator('.pt-confirm :is(strong,p,button)')));
    const primary = pane.locator('.pt-confirm .pt-accent');
    await primary.hover();
    contrast.push(await checkContrast(primary));
  };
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
  const preferences = { revision: 7, enabled: true, autoCheckUpdates: true, autoInstallUpdates: false };
  const local = {
    source: 'source', activeVersion: '1.2.0', channel: 'main',
    local: true, eligible: true, watching: true, phase: 'idle', components: ['desktop', 'cli'], updaterVersion: 2, preferences,
  };
  const packageView = { ...local, source: 'package', local: false, eligible: false, watching: false };
  const offer = {
    token: '00000000-0000-4000-8000-000000000001', channel: 'dev', version: '1.3.0-beta.2', size: 2621440,
    notes: '优化更新提示。\n修复窄窗口中较长分支名称的显示。',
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
  const dismiss = notice.getByRole('button',{name:'关闭更新提示'});
  const later = notice.getByRole('button',{name:'稍后'});
  const review = notice.getByRole('button',{name:'现在更新'});
  const sample = () => page.evaluate(()=>globalThis.__codexPowertoolsBridge.sample());
  const cornerShot = async (name,w=388,h=328) => {
    const {width,height} = page.viewportSize();
    await page.screenshot({path:join(output,name+'.png'),clip:{x:width-w,y:height-h,width:w,height:h}});
  };
  const input = 'main [data-codex-composer-root]';
  const checkNotice = async (above = null) => {
    await page.waitForFunction(selector => {
      const card = document.querySelector('[data-codex-powertools-update]')?.getBoundingClientRect();
      const edge = selector ? document.querySelector(selector).getBoundingClientRect().top : innerHeight;
      return card && Math.abs(edge - card.bottom - 18) <= 1 && Math.abs(innerWidth - card.right - 18) <= 1 &&
        card.left >= 17 && card.top >= 17;
    }, above);
    assert.equal(await notice.isVisible(),true);
    assert.equal(await notice.locator('section').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
    const [card, close, title] = await Promise.all([notice.boundingBox(),dismiss.boundingBox(),notice.locator('strong').boundingBox()]);
    assert.ok(close && close.width >= 24 && close.height >= 24 && close.x >= title.x + title.width &&
      close.y >= card.y && close.y <= card.y + 16 && card.x + card.width - close.x - close.width <= 16,
      'Close button must fit in the upper-right corner without covering the title');
  };
  // At 1714px the 350px gutter used to fit the card and its window inset
  // exactly, leaving no space next to the composer's send button.
  await page.setViewportSize({width:1714,height:900});
  const editor = page.locator('#editor');
  await editor.focus();
  await announce('1.2.0');
  assert.equal(await dismiss.isVisible(),true);
  await dismiss.evaluate(el=>el.click());
  assert.equal(await notice.isVisible(),true);
  await dismiss.click();
  assert.equal(await focused(editor),true);
  assert.equal(await notice.count(),0);
  assert.equal((await sample()).deferUpdate,undefined);
  assert.equal(await panel.isVisible(),false);
  await announce('1.2.0');
  assert.equal(await notice.count(),0,'Repeated frames must not reopen a dismissed offer');
  await nav.focus();
  await announce('1.2.1');
  await announce('1.2.1');
  assert.equal(await notice.count(),1);
  assert.equal(await focused(nav),true,'Notification should not take focus');
  assert.match(await notice.locator('section').innerText(),/正式版 v1\.2\.1.*暂停源码热更新/s);
  await later.evaluate(el=>el.click());
  assert.equal(await notice.isVisible(),true);
  await checkNotice();
  const composer = page.locator(input);
  const sideGap = await composer.evaluate(el => document.querySelector('[data-codex-powertools-update]')
    .getBoundingClientRect().left - el.getBoundingClientRect().right);
  assert.ok(Math.abs(sideGap - 18) <= 1, 'Composer gap: ' + sideGap + 'px');
  await cornerShot('notice-beside',520,190);
  // A CSS-only resize must not cause the card to trigger its own observer.
  const resizeErrors = await page.evaluate(async () => {
    const errors = [];
    const onError = event => errors.push(event.message);
    window.addEventListener('error',onError);
    const style = document.head.appendChild(document.createElement('style'));
    for (const width of [720,780,760]) {
      style.textContent = '.composer{max-width:' + width + 'px}';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
    style.remove();
    window.removeEventListener('error',onError);
    return errors;
  });
  assert.deepEqual(resizeErrors,[]);
  await page.setViewportSize({width:1280,height:960});
  await checkNotice(input);
  await shot('update-notice');
  await cornerShot('notice-light');
  // A live draft can grow without a new update offer.
  await editor.evaluate(el=>el.style.minHeight='118px');
  await checkNotice(input);
  await editor.evaluate(el=>el.style.minHeight='');
  await page.locator('main').evaluate(main=>{
    const git = document.createElement('div');
    git.dataset.codexPowertoolsGit = '';
    const top = main.querySelector('[data-codex-composer-root]').getBoundingClientRect().top;
    git.style.cssText = 'position:fixed;right:50px;width:200px;height:27px;top:'+(top-32)+'px';
    main.append(git);
  });
  const gitStrip = page.locator('main > [data-codex-powertools-git]');
  await checkNotice('main > [data-codex-powertools-git]');
  await gitStrip.evaluate(el=>el.style.visibility='hidden');
  await checkNotice(input);
  await gitStrip.evaluate(el=>el.remove());
  await page.locator('main').evaluate(el=>el.style.marginRight='350px');
  await checkNotice();
  // The window corner can be occupied by a second chat.
  await page.evaluate(()=>{
    const side = document.createElement('div');
    side.dataset.appShellFocusArea = 'right-panel';
    side.style.cssText = 'position:fixed;right:10px;bottom:20px;width:330px';
    const other = document.createElement('div');
    other.dataset.codexComposerRoot = '';
    other.style.height = '140px';
    side.append(other);
    document.body.append(side);
  });
  const sideInput = '[data-app-shell-focus-area=right-panel] [data-codex-composer-root]';
  await checkNotice(sideInput);
  await page.locator(sideInput).evaluate(el=>el.style.height='850px');
  await notice.waitFor({state:'hidden'});
  await page.locator(sideInput).evaluate(el=>el.parentElement.remove());
  await checkNotice();
  await page.locator('main').evaluate(el=>el.style.marginRight='');
  await page.setViewportSize({width:1920,height:900});
  await checkNotice();
  assert.equal((await notice.boundingBox()).width,332);
  await shot('update-notice-wide');
  await page.setViewportSize({width:505,height:800});
  await page.evaluate(()=>document.documentElement.classList.add('dark'));
  await checkNotice(input);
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
  await checkNotice(input);
  await later.click();
  assert.equal(await focused(nav),true);
  assert.equal(await notice.count(),0);
  assert.equal((await sample()).deferUpdate,'1.2.1');
  assert.equal((await sample()).deferUpdate,undefined);
  await announce('1.2.1');
  assert.equal(await notice.count(),0);
  await announce('1.2.2');
  await review.click();
  await present(ready);
  assert.equal(await confirm.isVisible(),false,'Stale notice must not confirm another version');
  await tab('概览').click();
  await page.setViewportSize({width:505,height:650});
  await announce(offer.version);
  await checkNotice();
  await review.click();
  await present(ready);
  assert.equal(await confirm.isVisible(),true);
  await checkInline(button('现在更新'));
  assert.equal(await notice.count(),0);
  assert.equal(await focused(button('取消')),true);
  await action(undefined);
  await button('取消').click();
  assert.equal(await focused(button('现在更新')),true);
  await page.setViewportSize({width:1280,height:960});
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
  await present({ ...local, preferences: undefined, density: 'detail' });
  assert.match(await pane.innerText(), /下次完整启动后可用/);
  assert.doesNotMatch(await pane.innerText(), /终端显示|对话底栏/);
  assert.equal(await pane.getByRole('switch', { disabled: true }).count(), 3);
  assert.equal(await button('检查更新').isEnabled(), true);
  assert.equal(await channel.isEnabled(), true);
  // Local install controls remain usable even during account revalidation.
  await present(local, true);
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['通用','系统与维护','关于']);
  const sourceRow = pane.locator('.pt-option').filter({hasText:'运行来源'});
  assert.match(await sourceRow.innerText(), /运行来源\s*本地源码 · biyi/);
  assert.match(await pane.innerText(), /本地源码 · biyi · 基础版本 v1\.2\.0/);
  assert.match(await pane.innerText(), /已启用.*自动加载本地修改/);
  assert.match(await pane.innerText(), /启动时自动检查.*12 小时/s);
  assert.equal(await enabled.getAttribute('aria-checked'),'true');
  assert.equal(await auto.getAttribute('aria-checked'),'true');
  assert.equal(await hot.isDisabled(),true);
  assert.equal(await hot.getAttribute('aria-checked'),'false');
  assert.equal(await pane.locator('.pt-version').innerText(),'源码基线 v1.2.0');
  const project = pane.getByRole('link',{name:'Codex Powertools'});
  assert.equal(await project.getAttribute('href'),'https://github.com/Libiyi0903/codex-powertools');
  assert.equal(await project.getAttribute('rel'),'noopener noreferrer');
  assert.equal(await pane.locator('section').last().locator('.pt-option').count(),4);
  assert.equal(await button('尚未安装发行包').count(), 0);
  assert.equal(await pane.locator('section').first().getByRole('button').count(), 0);
  for (const label of ['精简', '标准', '详细']) assert.equal(await button(label).count(), 0);
  assert.equal(await channel.innerText(), '稳定版 (Stable)');
  const refresh = panel.locator('button.round:not(.pt-show-tools):visible');
  assert.deepEqual(await panel.locator('.controls > button').evaluateAll(items=>items.map(b=>b.getAttribute('aria-label'))),['打开右侧栏']);
  assert.equal(await refresh.count(),0);
  assert.equal(await button('检查更新').count(),1);
  const standalone={...ready,ubuntu:'standalone',local:false,eligible:false,watching:false,
    components:['desktop'],alternate:undefined,activityCheck:{state:'ready'}};
  await present(standalone);
  assert.match(await pane.innerText(),/Ubuntu x64 · 独立安装/);
  assert.doesNotMatch(await pane.innerText(),/biyi|Windows/);
  assert.equal(await button('检测空闲').count(),1);
  assert.equal(await pane.locator('#pt-autoInstallUpdates').isEnabled(),true);
  await button('现在更新').click();
  assert.match(await confirm.innerText(),/仅更新桌面插件/);
  await button('取消').click();
  await present({...standalone,ubuntu:'paired',autoInstallBlocked:'双端开发热更新已接入'});
  assert.match(await pane.innerText(),/双端开发热更新/);
  assert.equal(await pane.locator('#pt-autoInstallUpdates').isDisabled(),true);
  await button('现在更新').click();
  assert.match(await confirm.innerText(),/保留配对/);
  await button('取消').click();
  await present({...packageView,ubuntu:'paired',components:['desktop'],alternate:{...offer,version:'source'}});
  await button('切换到双端开发版').click();
  assert.match(await confirm.innerText(),/恢复双端开发/);
  await button('确认切换').click();
  await action('pt:confirm:'+offer.token);
  const included={ ...local,phase:'current',sourcePackage:{...offer,channel:'main',version:'1.2.1'},
    message:'本地源码已包含正式版 v1.2.1 的提交。' };
  await present(included);
  assert.equal(await button('现在更新').count(),0);
  assert.equal(await button('稍后').count(),0);
  assert.match(await pane.innerText(),/本地源码已包含正式版 v1\.2\.1/);
  await button('下载并切换到正式版 v1.2.1').click();
  await checkInline(button('下载并切换到正式版 v1.2.1'));
  assert.match(await confirm.innerText(),/下载 2\.50 MB.*暂停 biyi/s);
  await action(undefined);
  await button('确认下载并更新').click();
  await action('pt:confirm:'+offer.token);
  await present(local);
  const detect=button('检测空闲');
  const diagnostic={...local,activityCheck:{state:'ready'}};
  const at=Date.parse('2026-12-21T10:12:03+08:00');
  assert.equal(await detect.count(),0);
  for(const hidden of [
    {...diagnostic,source:'package'},
    {...diagnostic,preferences:undefined},
    {...diagnostic,preferences:{...preferences,enabled:false}},
    {...diagnostic,preferences:{...preferences,autoCheckUpdates:false}},
  ]){
    await present(hidden);
    assert.equal(await detect.count(),0);
  }
  await present(diagnostic);
  assert.equal(await pane.locator('section').last().locator('.pt-option').count(),4);
  assert.equal(await hot.isDisabled(),true);
  assert.match(await pane.innerText(),/本地源码由 biyi 监听/);
  assert.match(await pane.innerText(),/仅检测一次.*30 秒.*不会授权/);
  await detect.evaluate(el=>el.click());
  await action(undefined);
  await detect.click();
  assert.equal(await detect.isDisabled(),true);
  await action('pt:activity');
  await present({...diagnostic,activityCheck:{state:'checking'}});
  assert.equal(await detect.getAttribute('aria-busy'),'true');
  assert.match(await pane.innerText(),/正在检测/);
  await action(undefined);
  for(const [state,dot,expected] of [
    ['busy','busy',/10:12:03.*忙碌.*Dot 忙碌/],
    ['unknown','unknown',/10:12:03.*无法核实.*Dot 无法核实/],
    ['idle','idle',/10:12:03.*空闲.*Dot 空闲/],
    ['idle',undefined,/10:12:03.*空闲/],
  ]){
    await present({...diagnostic,activityCheck:{state,dot,at}});
    assert.equal(await detect.isEnabled(),true);
    assert.match(await pane.innerText(),expected);
    if(!dot)assert.doesNotMatch(await pane.innerText(),/Dot/);
    assert.equal(await hot.getAttribute('aria-checked'),'false');
    await action(undefined);
  }
  await present({...diagnostic,activityCheck:{state:'unknown',dot:'unknown',at,dotReason:'任务列表不完整或未同步'}});
  assert.match(await pane.innerText(),/Dot 无法核实.*任务列表不完整或未同步/);
  await present({...ready,activityCheck:{state:'checking'}});
  await button('现在更新').click();
  await present({...ready,activityCheck:{state:'busy',dot:'idle',at}});
  assert.equal(await confirm.isVisible(),true,'A read-only result must not revoke the same offer');
  assert.equal(await focused(button('取消')),true);
  await button('取消').click();
  await present({...diagnostic,activityCheck:{state:'busy',dot:'idle',at}});
  await detect.scrollIntoViewIfNeeded();
  await shot('activity-light');
  await present(local);
  await button('检查更新').evaluate(el => el.click());
  await action(undefined);
  await channel.evaluate(el => el.click());
  assert.equal(await menu.isVisible(), false);
  await channel.click();
  assert.equal(await stable.getAttribute('aria-selected'), 'true');
  assert.equal(await beta.getAttribute('aria-selected'), 'false');
  await stable.click();
  await action(undefined);
  assert.equal(await focused(channel), true);
  await channel.click();
  await beta.evaluate(el => el.click());
  assert.equal(await menu.isVisible(), true);
  await pane.getByRole('heading',{name:'关于'}).click();
  assert.equal(await menu.isVisible(), false);
  await action(undefined);
  await channel.press('Enter');
  await page.keyboard.press('ArrowDown');
  assert.equal(await channel.getAttribute('aria-activedescendant'),await beta.getAttribute('id'));
  await page.keyboard.press('Escape');
  assert.equal(await menu.isVisible(),false);
  assert.equal(await focused(channel),true);
  await action(undefined);
  await channel.press('End');
  await page.keyboard.press('Home');
  assert.equal(await channel.getAttribute('aria-activedescendant'),await stable.getAttribute('id'));
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await action('pt:channel:dev');
  await present({ ...local, channel: 'dev' });
  assert.equal(await channel.innerText(), '测试版 (Beta)');
  assert.equal(await focused(channel),true);
  await button('检查更新').click();
  await action('pt:check');
  for (const phase of ['checking', 'applying', 'pending']) {
    await present({ ...ready, phase });
    assert.equal(await pane.locator('button:enabled:not([role=switch])').count(), 0, phase);
    assert.equal(await enabled.isEnabled(),true,'Allow pausing during updates');
    assert.equal(await auto.isEnabled(),true,'Allow revoking background checks');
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
  assert.equal(await confirm.getAttribute('aria-label'), '确认版本更新');
  assert.match(await confirm.innerText(), /更新到测试版.*下载 2\.50 MB.*桌面插件验证通过后生效.*保留当前窗口.*CLI 与启动器下次启动时生效/s);
  assert.match(await confirm.innerText(), /暂停 biyi 源码热更新/);
  assert.equal(await focused(button('取消')), true);
  await shot('confirm-light');
  await present({ ...cached, message: '正在等待全部会话空闲。' });
  assert.equal(await pane.getByRole('status').innerText(), '正在等待全部会话空闲。');
  assert.equal(await confirm.isVisible(), true, 'An idle status pulse must not discard a valid confirmation');
  assert.equal(await focused(button('取消')), true);
  assert.equal(await pane.locator('details p').isVisible(), true);
  await page.setViewportSize({width:505,height:540});
  const saved = await pane.evaluate(el => {
    const scroll=el.closest('.scroll');
    scroll.scrollTop=210;
    return scroll.scrollTop;
  });
  assert.ok(saved>0);
  await tab('重置雷达').click();
  await tab('概览').click();
  await tab('设置').click();
  await present(cached);
  assert.equal(await confirm.isVisible(),false,'Navigation must never restore pending actions');
  assert.equal(await pane.locator('details p').isVisible(),true,'Restore the same offer notes');
  const scrollY = () => pane.evaluate(async el => {
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    return el.closest('.scroll').scrollTop;
  });
  assert.equal(await scrollY(),saved,'Restore the settings position after the offer has rendered');
  await nav.click();
  await nav.click();
  await tab('设置').click();
  await present(cached);
  assert.equal(await pane.locator('details p').isVisible(),false,'Closing clears open notes');
  assert.equal(await scrollY(),0,'Reopening starts at the top');
  await page.setViewportSize({width:1280,height:960});
  await pane.locator('summary').click();
  await button('现在更新').click();
  await button('取消').click();
  await action(undefined);
  assert.equal(await confirm.isVisible(), false);
  await button('现在更新').click();
  await present({ ...ready, available: { ...offer, token: '00000000-0000-4000-8000-000000000003' } });
  assert.equal(await confirm.isVisible(), false, 'New offer must revoke old confirmation');
  assert.equal(await pane.locator('details p').isVisible(),false,'A new offer must not inherit open notes');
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
  await present({ ...cached, deferred: true });
  assert.match(await pane.getByRole('status').innerText(), /备用来源.*已选择稍后.*手动更新/);
  await present({ ...ready, deferred: true, message: '未能保存稍后设置，重新启动后请核对。' });
  assert.match(await pane.getByRole('status').innerText(), /未能保存/);
  assert.doesNotMatch(await pane.getByRole('status').innerText(), /12 小时/);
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
  await checkInline(button('切换到正式版 v1.2.0'));
  assert.equal(await confirm.getAttribute('aria-label'), '确认版本切换');
  assert.match(await confirm.innerText(),/切换到正式版 v1\.2\.0？/);
  await action(undefined);
  await button('确认切换').click();
  await action('pt:confirm:' + ready.alternate.token);
  const alternateBlocked='已安装的发行包与当前宿主协议不兼容。';
  await present({ ...ready, alternateBlocked });
  assert.equal(await button('切换到正式版 v1.2.0').isDisabled(), true);
  assert.ok((await pane.innerText()).includes(alternateBlocked));
  assert.equal(await button('现在更新').isEnabled(), true, 'An unrelated offer remains available');
  const source = { token: '00000000-0000-4000-8000-000000000004', version: 'biyi', notes: '' };
  await present({ ...packageView, channel: 'dev', local: true, eligible: true, alternate: source });
  await button('切换到本地源码 biyi').click();
  await checkInline(button('切换到本地源码 biyi'));
  await action(undefined);
  await button('确认切换').click();
  await action('pt:confirm:' + source.token);
  await present({ ...packageView, channel: 'dev', local: true });
  assert.match(await sourceRow.innerText(), /运行来源\s*发行包 v/);
  assert.match(await pane.innerText(), /请先回到 biyi 分支/);
  assert.equal(await button('切换到本地源码 biyi').count(), 0);
  await channel.click();
  await stable.click();
  await action('pt:channel:main');
  const limited = { ...packageView, components: ['desktop'], phase: 'error',
    message: 'GitHub 请求已达上限，请在 20:47:05 后重试。', retryAt: Date.now() + 60_000 };
  await present(limited);
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['通用','关于']);
  assert.equal(await pane.getByRole('status').innerText(), limited.message);
  assert.equal(await button('检查更新').isDisabled(), true);
  await present({ ...limited, retryAt: Date.now() - 1000 });
  assert.equal(await button('检查更新').isEnabled(), true);
  await present({ ...limited, retryAt: undefined, message: '下载发行清单超时。' });
  assert.equal(await pane.getByRole('status').innerText(), '下载发行清单超时。');
  assert.equal(await button('检查更新').isEnabled(), true);

  const released = { ...ready, ...packageView, phase: 'ready', channel: 'dev' };
  await present({ ...released, manualInstallBlocked:'此版本不支持当前 Codex。' });
  assert.equal(await button('现在更新').isDisabled(),true);
  assert.match(await pane.innerText(),/此版本不支持当前 Codex/);
  await present({ ...packageView, autoInstallBlocked:'无法核实后台任务状态。' });
  assert.equal(await hot.isDisabled(),true);
  assert.match(await pane.innerText(),/无法核实后台任务状态/);
  await present(packageView);
  assert.deepEqual(await pane.getByRole('heading').allTextContents(), ['通用','关于']);
  assert.equal(await pane.locator('.pt-version').innerText(),'v1.2.0');
  await enabled.evaluate(el=>el.click());
  await action(undefined);
  await enabled.press('Space');
  await action('pt:pref:enabled:0:7');
  const paused = { ...ready,preferences:{...preferences,revision:8,enabled:false} };
  const syncMode = async (only,view) => page.evaluate(({only,view})=>
    globalThis.__codexPowertoolsBridge.settingsOnly(only,view),{only,view});
  assert.deepEqual(await syncMode(true,paused),{available:true,action:undefined});
  assert.equal(await focused(enabled),true);
  assert.equal(await refresh.isVisible(),false);
  assert.equal(await tab('概览').isVisible(),false);
  assert.equal(await enabled.getAttribute('aria-checked'),'false');
  assert.deepEqual(await pane.getByRole('heading').allTextContents(),['通用','关于']);
  assert.equal(await hot.isDisabled(),true);
  assert.equal(await auto.isDisabled(),true);
  assert.equal(await channel.isDisabled(),true);
  assert.equal(await button('稍后').count(),0);
  assert.equal(await button('现在更新').count(),0);
  assert.equal(await pane.locator('summary').count(),1);
  await button('检查更新').click();
  assert.deepEqual(await syncMode(true,paused),{available:true,action:'pt:check'});
  await shot('disabled');
  await enabled.press('Enter');
  assert.deepEqual(await syncMode(true,paused),{available:true,action:'pt:pref:enabled:1:8'});
  await syncMode(true,{...paused,preferenceError:'偏好保存失败。'});
  assert.equal(await pane.getByRole('alert').innerText(),'偏好保存失败。');
  assert.equal(await enabled.getAttribute('aria-checked'),'false');
  await syncMode(false,packageView);
  assert.equal(await focused(enabled),true);
  assert.equal(await refresh.count(),0);
  assert.ok(await button('检查更新').isVisible());
  assert.equal(await tab('设置').getAttribute('aria-selected'),'true');
  await auto.click();
  await action('pt:pref:autoCheckUpdates:0:7');
  await present({...packageView,preferences:{...preferences,revision:8,autoCheckUpdates:false}});
  assert.equal(await hot.count(),0);
  assert.match(await pane.innerText(),/空闲热更新随之暂停/);
  await auto.press('Space');
  await action('pt:pref:autoCheckUpdates:1:8');
  await present(packageView);
  await hot.click();
  await action(undefined);
  const permission=pane.getByRole('group',{name:'确认自动热更新'});
  await checkInline(hot);
  assert.match(await permission.innerText(),/稳定版.*同大版本.*无需逐次确认.*连续空闲 30 秒.*验证通过.*CLI/);
  await page.keyboard.press('Escape');
  assert.equal(await permission.isVisible(),false);
  assert.equal(await focused(hot),true);
  await hot.click();
  await present({...packageView,channel:'dev'});
  assert.equal(await permission.isVisible(),false,'Channel changes revoke authorization prompts');
  await hot.click();
  assert.match(await permission.innerText(),/测试版/);
  await button('确认启用').click();
  await action('pt:pref:autoInstallUpdates:1:7:dev');
  await present({...packageView,channel:'dev',preferences:{...preferences,revision:8,autoInstallUpdates:true,authorizedChannel:'dev'}});
  assert.equal(await hot.getAttribute('aria-checked'),'true');
  await hot.click();
  await action('pt:pref:autoInstallUpdates:0:8:dev');
  await present(packageView);
  await channel.click();
  await shot('channel-light');
  // If a split or resize removes the space below, put the options above
  // the trigger without losing the keyboard highlight or dispatching a choice.
  const triggerBox = await channel.boundingBox();
  await page.setViewportSize({ width:1280, height:Math.ceil(triggerBox.y + triggerBox.height) + 40 });
  await pane.locator('.pt-channel-menu[data-above]').waitFor();
  const topMenu=await menu.boundingBox(),anchor=await channel.boundingBox();
  assert.ok(topMenu.y>=0 && topMenu.y+topMenu.height<anchor.y);
  assert.equal(await focused(channel),true);
  await page.setViewportSize({ width:1280,height:960 });
  await pane.locator('.pt-channel-menu:not([data-above])').waitFor();
  await channel.press('Tab');
  assert.equal(await menu.isVisible(),false);
  assert.equal(await focused(auto),true);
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
    await button('检查更新').hover();
    contrast.push(await checkContrast(pane.locator('.pt-check,.pt-copy p,.pt-version,summary')));
    await channel.click();
    contrast.push(await checkContrast(menu.locator('[role=option]')));
    const bounds=await menu.boundingBox();
    const scroll=await panel.locator('.scroll').boundingBox();
    assert.ok(bounds && scroll && bounds.x>=scroll.x && bounds.x+bounds.width<=scroll.x+scroll.width+1 &&
      bounds.y>=scroll.y && bounds.y+bounds.height<=scroll.y+scroll.height+1,'Narrow menu must stay in bounds');
    await fits();
    await shot('channel-narrow-'+theme);
    await page.keyboard.press('Escape');
    await button('现在更新').click();
    await action(undefined);
    assert.equal(await confirm.isVisible(), true);
    await checkInline(button('现在更新'));
    await checkConfirmationContrast();
    await fits();
    await shot('confirm-narrow-' + theme);
    await hot.click();
    await checkInline(hot);
    await checkConfirmationContrast();
    assert.equal(await button('现在更新').getAttribute('aria-controls'),null);
    assert.equal(await confirm.isVisible(),false);
    await fits();
    await shot('permission-narrow-'+theme);
    await page.keyboard.press('Escape');
    assert.equal(await focused(hot),true);
    assert.equal(await hot.getAttribute('aria-controls'),null);
    await present(ready);
    const switcher=button('切换到正式版 v1.2.0');
    await switcher.click();
    await checkInline(switcher);
    await checkConfirmationContrast();
    contrast.push(await checkContrast(sourceRow.locator('strong,p')));
    await fits();
    await shot('switch-narrow-'+theme);
    await page.keyboard.press('Escape');
    assert.equal(await focused(switcher),true);
    await action(undefined);
    await page.setViewportSize({ width: 425, height: 750 });
    await present({...diagnostic,activityCheck:{state:'unknown',dot:'unknown',at,dotReason:'任务列表不完整或未同步'}});
    await detect.scrollIntoViewIfNeeded();
    await fits();
    await shot('activity-narrow-'+theme);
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
  // Local design drafts are ignored by git. Never require one on a fresh clone.
  const demo = new URL('../../docs/powertools-settings-prototype.html',import.meta.url);
  if(existsSync(demo)) await checkPrototype(page,demo,shot,focused);
  assert.deepEqual(errors, [], 'Renderer must stay offline and error-free');
  console.log('Settings minimum text contrast across light, dark and hover: '+Math.min(...contrast).toFixed(2)+':1');
  console.log('Offline settings interactions, confirmations, themes and narrow layouts passed. Screenshots in ' + output);
} finally {
  await browser.close();
}

async function checkPrototype(page,demo,shot,focused) {
  await page.setViewportSize({ width:1080,height:963 });
  await page.goto(demo.href);
  const picker=page.getByRole('combobox',{name:'更新渠道'});
  const demoMenu=page.getByRole('listbox',{name:'更新渠道'});
  await picker.click();
  assert.equal(await demoMenu.getByRole('option',{selected:true}).innerText(),'稳定版 (Stable)');
  await shot('prototype-light');
  await picker.press('Escape');
  assert.equal(await demoMenu.isVisible(),false);
  assert.equal(await focused(picker),true);
  await picker.press('ArrowDown');
  await picker.press('Space');
  assert.equal(await picker.innerText(),'测试版 (Beta)');
  await page.locator('#theme').click();
  await picker.click();
  await page.setViewportSize({width:345,height:650});
  await picker.scrollIntoViewIfNeeded();
  const demoBox=await demoMenu.boundingBox();
  assert.ok(demoBox && demoBox.x>=0 && demoBox.x+demoBox.width<=345 && demoBox.y>=0 && demoBox.y+demoBox.height<=650);
  await shot('prototype-dark');
  await page.getByText('更新渠道',{exact:true}).click();
  assert.equal(await demoMenu.isVisible(),false);
  await picker.click();
  await demoMenu.getByRole('option',{name:'稳定版 (Stable)'}).click();
  assert.equal(await picker.innerText(),'稳定版 (Stable)');
  await page.locator('#enabled').click();
  assert.equal(await picker.isDisabled(),true);
}
