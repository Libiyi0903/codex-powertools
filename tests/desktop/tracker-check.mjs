import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkNavigation } from './navigation-check.mjs';
import { checkRadarLinks } from './radar-links-check.mjs';
import { checkOverview } from './overview-check.mjs';
import { checkLocalOverview } from './local-overview-check.mjs';
import { checkDashboardStyle } from './text-contrast.mjs';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
// 支持系统级与用户级安装位置；CHROME_PATH 可显式覆盖。
const chromePath = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Bin/chrome.exe'),
].find(path => existsSync(path));
if (!chromePath) throw new Error('未找到 Chrome，请设置 CHROME_PATH');
const overviewOnly = process.argv.includes('--overview-only');
const localOnly = process.argv.includes('--local-overview-only');
const workspace = process.argv.includes('--isolated') ? 'output/local-overview/workspace' : 'output/powertools-overview';
const output = localOnly ? 'output/local-overview' : overviewOnly ? workspace : 'output/tracker';
// Exercise the current dashboard without overwriting the standalone README preview.
if (!overviewOnly && !localOnly) {
  execFileSync(process.execPath, ['scripts/generate-offline-previews.ts', '--tracker-test'], { windowsHide:true });
}
const url = pathToFileURL(resolve(output, 'index.html')).href;
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: chromePath });
const options = { offline: true, timezoneId: 'Asia/Shanghai', viewport: { width: 1280, height: 1000 } };
const nav = '[data-codex-powertools-nav]', metrics = '[data-codex-powertools="metrics"]';
const host = '[data-codex-powertools-page]';
const errors = [];
async function run() {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => { console.error(error); errors.push(error.message); });
  page.on('request', request => { if (!request.url().startsWith('file:')) errors.push(request.url()); });
  await mkdir(output, { recursive: true });
  const shot = name => page.screenshot({ path: join(output, name + '.png'), animations:'disabled' });
  const entry = page.locator(nav), panel = page.locator(host);
  const radarTab = panel.getByRole('tab', { name: '重置雷达' });
  const openOverview = async () => {
    await entry.click();
    const overviewTab = panel.getByRole('tab', { name:'概览' });
    assert.equal(await overviewTab.getAttribute('aria-selected'), 'true');
    assert.equal(await overviewTab.evaluate(tab => getComputedStyle(tab).outlineStyle), 'none', 'pointer opening must not outline the selected tab');
    assert.equal(await panel.locator('.overview .cycle').isVisible(), true);
    assert.equal(await panel.locator('.radar').isVisible(), false);
  };
  const scene = name => page.selectOption('#scenario', name);
  if (localOnly) {
    await checkLocalOverview({ page, url, panel, openOverview, radarTab, scene, shot, output });
    assert.deepEqual(errors, [], 'Local demo must remain offline and free of renderer errors');
    return;
  }
  const contains = async (selector, phrase) => assert.ok((await page.locator(selector).innerText()).includes(phrase), phrase);
  const plan = panel.locator('.hero .reset-plan');
  const recent = panel.locator('.hero .recent-reset');
  const timer = plan.locator('.digits[role=timer]');
  const checkTime = async expected => {
    assert.equal(await timer.isVisible(), true);
    assert.deepEqual(await timer.locator('b').allTextContents(), expected.split(':'));
    assert.deepEqual(await timer.locator('small').allTextContents(), ['时','分','秒']);
    assert.equal((await timer.textContent()).match(/:/g)?.length, 2);
  };
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  // Run the actual, closed-shadow production installer in a named Chromium
  // world. Do not call sample/present or start a mock transport before paint.
  const isolated = await browser.newPage(options);
  const session = await isolated.context().newCDPSession(isolated);
  const results = [];
  for (const variant of ['thread', 'draft', 'dark', 'late anchors', 'hidden anchors']) {
    await isolated.goto(url + '?manual&' + variant);
    const { frameTree } = await session.send('Page.getFrameTree');
    // 与桌面桥接共用旧版隔离世界名，验证预览页可在同一世界中挂载与卸载。
    const world = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName:'CodexPowertools.DesktopBridge' });
    async function evaluate(expression) {
      const value = await session.send('Runtime.evaluate', { contextId:world.executionContextId, expression,
        returnByValue:true, awaitPromise:true });
      assert(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
      return value.result.value;
    }
    const hidden = variant === 'hidden anchors';
    const late = variant === 'late anchors' || hidden;
    if (late) await evaluate(`
      const rail = document.querySelector('aside'), composer = document.querySelector('.composer');
      ${hidden ? "rail.hidden=true;composer.hidden=true;" : "rail.remove();composer.remove();"} true
    `);
    const { initial, frames } = await evaluate(`(async () => {
      ${bridgeScript(8000)}
      const initial = {
        entry:document.querySelectorAll('${nav}').length,
        metrics:document.querySelectorAll('${metrics}').length,
        hidden:document.querySelector('${host}')?.hidden
      };
      const count = selector => {
        const node = document.querySelector(selector);
        if (!node || !node.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
        const b = node.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0 || b.bottom > innerHeight || b.right > innerWidth) return false;
        const hit = document.elementFromPoint(b.left + b.width/2, b.top + b.height/2);
        return !!hit && (hit === node || node.contains(hit));
      };
      ${hidden ? "rail.hidden=false;composer.hidden=false; await Promise.resolve();" :
        late ? "document.body.prepend(rail); document.querySelector('main').append(composer); await Promise.resolve();" : ''}
      const rows = [];
      for (let frame=1; frame<=5; frame++) {
        await new Promise(requestAnimationFrame);
        rows.push({frame, nav:count('${nav}'), metrics:count('${metrics}')});
      }
      return {initial,frames:rows};
    })()`);
    assert.deepEqual(initial, {entry:late?0:1, metrics:late?0:1, hidden:true});
    const sidebar = frames.find(x => x.nav)?.frame, footer = frames.find(x => x.metrics)?.frame;
    console.log(variant,frames);
    assert.equal(sidebar, 1);
    assert.equal(footer, 1);
    assert(frames.every(x => x.nav && x.metrics));
    results.push({ variant, initial, sidebar, footer, delta:Math.abs(sidebar-footer), frames });
    const tree = await session.send('DOM.getDocument', { depth:-1, pierce:true });
    const dom = JSON.stringify(tree);
    for (const name of ['data-pt-root', 'data-metric","quota', '查询中']) assert(dom.includes(name),name);
    assert.doesNotMatch(dom, /data-pt-back|返回会话/);
    assert.equal(await evaluate('globalThis.__codexPowertoolsBridge.sample().state'),variant==='draft'?'no-thread':'identified');
    await evaluate('globalThis.__codexPowertoolsBridge.dispose();true');
    assert.equal(await isolated.locator([nav,host,metrics].join(',')).count(),0);
  }
  const lease = await session.send('Runtime.evaluate', { expression:bridgeScript(300) });
  assert.equal(lease.result.value,true);
  assert.equal(await isolated.locator(nav).count(),1);
  await isolated.locator(nav).waitFor({ state:'detached' });
  assert.equal(await isolated.locator([host,metrics].join(',')).count(),0,'lease cleanup');
  await isolated.close();
  await writeFile(join(output, 'frames.json'), JSON.stringify(results,null,2)+'\n');
  const native = await browser.newPage({offline:true});
  await checkNavigation(native);
  await native.close();
  console.log('Native navigation verified');
  if (!overviewOnly) await checkRadarLinks(browser, url);

  const frame = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

  // The page is a body portal, but theme tokens may be scoped to the visible
  // main surface. Change palettes without a sample, a timer or a reopen.
  await page.goto(url + '?manual');
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('afterbegin', '<main data-app-shell-main-pane hidden class="dark"></main>');
    const pane = document.querySelector('main:not([hidden])');
    pane.style.cssText = '--color-surface:var(--app-color-background-surface);' +
      '--app-color-background-surface:#f8faf5;--color-surface-card:#fffefc;background:var(--color-surface)';
    install();
    pulse();
  });
  await openOverview();
  const colors = () => panel.locator('[data-pt-root]').evaluate(root => {
    const card = root.querySelector('[role=tabpanel]:not([hidden]) .card');
    return [getComputedStyle(root).backgroundColor, getComputedStyle(card).backgroundColor,
      getComputedStyle(root).colorScheme];
  });
  assert.deepEqual(await colors(), ['rgb(248, 250, 245)', 'rgb(255, 254, 252)', 'light']);
  const livePane = page.locator('main:not([hidden])');
  await livePane.evaluate(el => el.style.setProperty('--app-color-background-surface', '#fdfbf8'));
  await frame();
  assert.equal((await colors())[0], 'rgb(253, 251, 248)', 'same-mode custom theme');
  await radarTab.click();
  assert.equal((await colors())[0], 'rgb(253, 251, 248)', 'shared radar background');
  await livePane.evaluate(el => {
    el.dataset.theme = 'dark';
    el.style.colorScheme = 'dark';
    el.style.setProperty('--app-color-background-surface', 'light-dark(white,#171819)');
    el.style.setProperty('--color-surface-card', '#202122');
  });
  await frame();
  assert.deepEqual(await colors(), ['rgb(23, 24, 25)', 'rgb(32, 33, 34)', 'dark']);
  await livePane.evaluate(el => { el.style.cssText = 'background:#1c1d1e'; });
  await frame();
  assert.equal((await colors())[0], 'rgb(28, 29, 30)', 'opaque fallback when theme tokens disappear');
  await page.keyboard.press('Escape');
  console.log('Active surface, card, light/dark, live custom palette and fallback verified');

  // No transport runs in manual mode. The entry first opens Overview. Capture
  // the very first radar frame before any sample/present can hide a flash.
  const firstFrame = async () => {
    await openOverview();
    await radarTab.evaluate(button => {
      window.firstPaint = null;
      button.addEventListener('click', () => requestAnimationFrame(() => {
        const root = document.querySelector('[data-codex-powertools-page]').shadowRoot.querySelector('.radar');
        const visible = selector => !!root.querySelector(selector)?.checkVisibility();
        window.firstPaint = {
          hero: root.querySelector('.hero').innerText,
          countdown: visible('.digits'),
          stats: visible('.stats') && root.querySelector('.stats').innerText.includes('平均记录间隔'),
          history: visible('.record'),
          timeline: visible('.post'),
        };
      }), { once:true, capture:true });
    });
    await radarTab.click();
    await page.waitForFunction(() => window.firstPaint);
    const view = await page.evaluate(() => window.firstPaint);
    assert.doesNotMatch(view.hero, /加载|正在同步/);
    return view;
  };
  await page.goto(url + '?manual');
  const restored = await page.evaluate(() => demo({}).publicRadar);
  await page.evaluate(bridgeScript(8000, undefined, restored).replaceAll("mode: 'closed'", "mode: 'open'"));
  const installed = await firstFrame();
  assert.match(installed.hero,/已安排重置/);
  assert.equal(installed.history,true,'warm installation needs no prior sample or present');
  await page.keyboard.press('Escape');
  // One announcement can report a completed reset and give a deadline for
  // another. Newer card grants, future entries and unknown events must not
  // displace the last public automatic reset or imply account recovery.
  const start = Date.parse('2026-12-26T10:59:49+08:00');
  await page.clock.setFixedTime(new Date(start));
  await page.goto(url + '?manual');
  await page.evaluate(() => {
    install();
    pulse();
  });
  await openOverview();
  await radarTab.click();
  const fixture = async (mode, text = 'Next reset by 4pm PST.') => page.evaluate(({mode, text}) => {
    version++;
    const message = demo(__codexPowertoolsBridge.sample());
    const radar = message.tracker.radar;
    const at = Date.parse('2026-12-26T06:49:00+08:00');
    const event = {...radar.scheduled, at, text, url:'https://x.com/thsottiaux/status/123'};
    radar.scheduled = {...event, deadline:Date.parse('2026-12-27T08:00:00+08:00')};
    radar.history = [
      mock(1, now + 30000, 'regular', 'Future record'),
      mock(2, now - hour, 'banked', 'Card issued'),
      mock(4, now - 2*hour, 'unknown', 'Unknown record'),
    ];
    if (mode !== 'missing') radar.history.push({...event, observed:mode==='observed'});
    radar.stats = resetStatistics(radar.history);
    __codexPowertoolsBridge.present(message);
  }, {mode, text});
  await fixture('announced');
  assert.doesNotMatch(await panel.locator('.hero .intro').innerText(), /公开消息|个人额度见/);
  assert.equal(await panel.locator('.history-head .sources').innerText(), 'Codex Resets');
  assert.match(await recent.innerText(), /最近一次 Codex 额度重置/);
  assert.match(await recent.innerText(), /约\s*4\s*小时前/);
  assert.match(await recent.innerText(), /公告时间.*12\s*月\s*26\s*日\s*06:49/);
  assert.match(await plan.innerText(), /距离预告的重置还有/);
  assert.match((await plan.locator('.plan-date').innerText()).replace(/\s/g,''), /预计12月27日周日08:00前完成\(UTC\+8\)/);
  await checkTime('21:00:11');
  const fraction = await plan.locator('.plan-track > i').evaluate(line =>
    line.getBoundingClientRect().width / line.parentElement.getBoundingClientRect().width);
  assert.ok(Math.abs(fraction - (start - Date.parse('2026-12-26T06:49:00+08:00')) / (25*3600000 + 11*60000)) < .001);
  assert.doesNotMatch(await plan.innerText(), /%|距预告截止|预告进度/);
  const bulletin = panel.locator('.hero .bulletin-row');
  const bulletinText = bulletin.locator('.bulletin');
  assert.ok(await bulletinText.isVisible());
  assert.equal(await bulletinText.innerText(), 'Next reset by 4pm PST.');
  const toggleBulletin = bulletin.locator('.bulletin-toggle');
  const visibleLines = () => bulletinText.evaluate(p =>
    Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight)));
  assert.equal(await bulletin.locator('details, summary, button:visible').count(), 0);
  assert.doesNotMatch(await bulletin.innerText(), /查看原文|收起|上轮重置和下一轮安排|查看公告/);
  assert.deepEqual(await bulletin.locator('.sources a').allTextContents(), ['Codex Resets', '原帖']);
  const checkBulletinLayout = async () => {
    const [title, links, body, stats] = await Promise.all(
      ['.bulletin-title', '.bulletin-row .sources', '.bulletin', '.stats'].map(s => panel.locator(s).boundingBox()));
    assert.ok(body.y >= Math.max(title.y + title.height, links.y + links.height), 'body below title and sources');
    assert.ok(Math.abs(body.x - title.x) <= 1 && body.x + body.width >= links.x + links.width - 1,
      'body spans the full width of the bulletin');
    assert.ok(body.y + body.height < stats.y, 'announcement does not overlap statistics');
  };
  await checkBulletinLayout();
  // Keep the calendar within the first screen without cropping the announcement or timer.
  const compact = await panel.locator('.radar').evaluate(radar => {
    const rect = selector => radar.querySelector(selector).getBoundingClientRect();
    const hero = rect('.hero'), timer = rect('.digits'), announcement = rect('.bulletin-row');
    return {height:hero.height, calendar:rect('.calendar').top,
      fits:rect('.intro').bottom <= timer.top && rect('.plan-track').bottom <= announcement.top &&
        announcement.bottom <= hero.bottom};
  });
  assert.ok(compact.height <= 270 && compact.calendar <= 650 && compact.fits, JSON.stringify(compact));
  await shot('scheduled-reset');
  await page.clock.setFixedTime(new Date(start + 12000));
  await page.evaluate(() => pulse());
  await checkTime('20:59:59');
  assert.equal(await bulletinText.innerText(), 'Next reset by 4pm PST.');
  const longText = 'This reset is rolling out to accounts in batches. '.repeat(15).trim();
  await fixture('announced', longText);
  await toggleBulletin.waitFor({state:'visible'});
  await checkBulletinLayout();
  assert.equal(await visibleLines(), 3);
  assert.equal(await toggleBulletin.innerText(), '展开全文');
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'false');
  assert.equal(await toggleBulletin.getAttribute('aria-controls'), await bulletinText.getAttribute('id'));
  assert.ok(await bulletinText.evaluate(p => p.scrollHeight > p.clientHeight));
  await toggleBulletin.click();
  assert.equal(await toggleBulletin.innerText(), '收起');
  assert.ok(await visibleLines() > 3);
  assert.equal(await bulletinText.textContent(), longText);
  assert.ok(await bulletinText.evaluate(p => p.scrollHeight <= p.clientHeight && p.scrollWidth <= p.clientWidth));
  await panel.getByRole('tab', {name:'概览'}).click();
  await radarTab.click();
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'true', 'tab navigation keeps the same announcement open');
  await fixture('observed', longText);
  await toggleBulletin.waitFor({state:'visible'});
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'true', 'same post survives hero refresh');
  await toggleBulletin.press('Enter');
  assert.equal(await visibleLines(), 3);
  await toggleBulletin.click();
  await fixture('announced', longText + ' New announcement.');
  await toggleBulletin.waitFor({state:'visible'});
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'false', 'changed post starts collapsed');
  await fixture('announced', '本轮额度已经重置。'.repeat(18));
  await toggleBulletin.waitFor({state:'hidden'});
  assert.equal(await visibleLines(), 3, 'three full lines do not need a toggle');
  await page.setViewportSize({width:840, height:options.viewport.height});
  await toggleBulletin.waitFor({state:'visible'});
  assert.equal(await visibleLines(), 3);
  await toggleBulletin.click();
  assert.ok(await visibleLines() > 3);
  await page.setViewportSize(options.viewport);
  await toggleBulletin.waitFor({state:'hidden'});
  assert.equal(await visibleLines(), 3);
  await fixture('observed');
  assert.match(await recent.innerText(), /观测时间.*06:49/);
  assert.doesNotMatch(await recent.innerText(), /公告时间/);
  await fixture('missing');
  assert.match(await recent.innerText(), /暂无(?:自动重置)?记录/);
  assert.doesNotMatch(await recent.innerText(), /小时前|公告时间|观测时间/);
  await fixture('announced', longText);
  await toggleBulletin.click();
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    const {revision, threadId} = bridge.sample();
    bridge.present({revision, threadId, quotaGeneration:2, quota:{state:'loading'}});
  });
  await toggleBulletin.waitFor({state:'visible'});
  assert.equal(await toggleBulletin.getAttribute('aria-expanded'), 'false', 'account change resets announcement expansion');
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  // Inject only a synthetic, post-sample projection. Inspect the first paint
  // before any open-panel response, including on a generation-only change.
  await page.goto(url + '?manual');
  await page.evaluate(() => {
    install();
    const bridge = __codexPowertoolsBridge;
    const frame = demo(bridge.sample());
    frame.personalPreview = {state:'ready', checkedAt:Date.now(), validUntil:Date.now()+90000,
      availableCount:0, ordinaryUsageAllowed:false};
    frame.quotaGeneration = 2;
    window.oldFrame = frame;
    bridge.present(frame);
  });
  const profileFrame = async () => {
    await openOverview();
    await radarTab.evaluate(button => {
      window.profilePaint = null;
      button.addEventListener('click', () => requestAnimationFrame(() => {
        const root = document.querySelector('[data-codex-powertools-page]').shadowRoot;
        window.profilePaint = root.querySelector('.account-title').innerText + root.querySelector('.profile').innerText;
      }), { once:true, capture:true });
    });
    await radarTab.click();
    await page.waitForFunction(() => window.profilePaint);
    return page.evaluate(() => window.profilePaint);
  };
  for (const pass of [1,2]) {
    const text = await profileFrame();
    assert.match(text,/0 张/);
    assert.match(text,/暂不可用/);
    assert.match(text,/上次核验/);
    assert.doesNotMatch(text,/发放明细/);
    await page.keyboard.press('Escape');
  }
  await page.clock.setFixedTime(new Date('2026-12-20T03:05:31+08:00'));
  const cold = await profileFrame();
  assert.match(cold,/已过期/);
  assert.doesNotMatch(cold,/0 张|暂不可用/);
  await page.keyboard.press('Escape');
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    bridge.present({...oldFrame, quotaGeneration:3, personalPreview:undefined, quota:{state:'loading'}});
    bridge.present(oldFrame);
  });
  const cleared = await profileFrame();
  assert.doesNotMatch(cleared,/0 张|暂不可用|88%/);
  await page.keyboard.press('Escape');
  console.log('Private first paint, reopen, expiry and generation revocation verified');
  await page.goto(url + '?manual&cached');
  assert.equal(await page.evaluate(() => {
    install();
    pulse();
    const reading = __codexPowertoolsBridge.sample();
    const next = demo(reading);
    return reading.radarRevision===version && !next.publicRadar && !next.tracker;
  }), true, 'chat receives the public snapshot once without personal details');
  for (const phase of ['first open','reopen']) {
    const {hero, ...visible} = await firstFrame();
    assert.match(hero, /已安排重置/, phase);
    assert.deepEqual(visible, {countdown:true, stats:true, history:true, timeline:true}, phase);
    assert.equal(await page.evaluate(() => {
      const reading = __codexPowertoolsBridge.sample();
      const next = demo(reading);
      __codexPowertoolsBridge.present(next);
      return reading.tracker.radarRevision===version && !next.tracker.radar;
    }), true, 'no repeat snapshot on open');
    await page.keyboard.press('Escape');
  }
  await page.evaluate(() => {
    version++;
    const next = demo(__codexPowertoolsBridge.sample());
    next.publicRadar.expiresAt = Date.now()+1000;
    next.publicRadar.error = '公共数据连续同步失败，暂时显示上次同步的内容。';
    __codexPowertoolsBridge.present(next);
  });
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00.999+08:00'));
  const valid = await firstFrame();
  assert.match(valid.hero, /已安排重置/);
  assert.equal(valid.countdown, true);
  await contains('.radar > .warning:visible', '连续同步失败');
  await page.keyboard.press('Escape');
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:01+08:00'));
  const expired = await firstFrame();
  assert.match(expired.hero, /公共数据已过期，等待同步/);
  assert.doesNotMatch(expired.hero, /预告已过期|计划尚待执行|预告时间已过/);
  assert.equal(expired.countdown,false);
  assert.equal(expired.history,true);
  assert.equal(await panel.locator('.radar > .warning:visible').count(), 0);
  // No scheduled reset exists in the last successful snapshot.
  await page.evaluate(() => {
    version++;
    const next = demo(__codexPowertoolsBridge.sample());
    next.tracker.radar.scheduled = null;
    next.tracker.radar.stale = true;
    __codexPowertoolsBridge.present(next);
  });
  await contains('.radar .hero .signal', '公共数据已过期，等待同步');
  assert.match(await recent.innerText(), /8\s*天前/);
  assert.doesNotMatch(await panel.locator('.radar').innerText(), /预告已过期|公共消息暂时无法核实|预告时间已过/);
  assert.equal(await panel.locator('.radar > .warning:visible, .radar .digits').count(), 0);
  await page.keyboard.press('Escape');
  await scene('scheduled');
  const resumed = await firstFrame();
  assert.match(resumed.hero, /已安排重置/);
  assert.doesNotMatch(resumed.hero, /公共数据已过期/);
  assert.equal(resumed.countdown, true);
  assert.equal(resumed.history, true);
  assert.equal(await panel.locator('.settings').count(), 0);
  // Tablist text concatenates the separate “重置雷达” and “设置” tabs.
  const removedControls = panel.getByText(/雷达设置|公共雷达|关闭雷达|恢复同步/)
    .and(panel.locator(':not([role=tablist])'));
  assert.deepEqual(await removedControls.allTextContents(), []);
  assert.equal(await panel.locator('.hero .signal').getByRole('button', {name:'同步雷达'}).isVisible(), true);
  console.log('Preloaded first frame, reopen, expiry and automatic recovery verified before transport response');

  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  await page.goto(url + '?manual');
  await page.evaluate(() => install());
  await contains('[data-metric=quota]','查询中');
  assert.equal(await page.locator('[data-metric]:visible').count(),1);
  assert.equal(await page.locator('[data-pt-back]').count(),0);
  assert.equal(await panel.isVisible(),false);
  assert.equal(await page.locator('#more + '+nav).count(),1);
  await page.evaluate(() => {
    window.before = document.querySelector('[data-codex-powertools-nav]');
    window.shell = document.querySelector('[data-codex-powertools-page]');
    setDraft(true);
  });
  await frame();
  assert.equal(await page.evaluate(() => pulse().visible),true);
  assert.equal(await page.locator('[data-metric]:visible').count(),1);
  await page.evaluate(() => { window.saved = document.querySelector('.composer'); saved.remove(); });
  await frame();
  assert.equal(await entry.count(),1);
  assert.equal(await page.locator(metrics).count(),0);
  await openOverview();
  await radarTab.click();
  await page.evaluate(() => pulse());
  await contains('.radar .hero','已安排重置');
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelector('main').append(saved));
  await frame();
  assert.equal(await page.locator(metrics).count(),1);
  await page.evaluate(() => {setDraft(false); pulse()});
  await frame();
  await page.evaluate(() => pulse());
  assert.equal(await page.evaluate(() => before === document.querySelector('[data-codex-powertools-nav]') &&
    shell === document.querySelector('[data-codex-powertools-page]')),true);
  assert.equal(await page.locator('[data-metric]:visible').count(),3);
  await page.evaluate(() => { document.querySelector('aside').hidden = true; });
  await frame();
  assert.equal(await entry.count(),0);
  assert.equal(await page.locator(metrics).isVisible(),true);
  await page.evaluate(() => { document.querySelector('aside').hidden = false; });
  await frame();
  assert.equal(await entry.count(),1);
  await page.evaluate(() => { install(); pulse(); });
  for (const selector of [host,nav,metrics]) assert.equal(await page.locator(selector).count(),1);
  await page.locator('.composer').evaluate(node => node.replaceWith(node.cloneNode(true)));
  await frame();
  await page.evaluate(() => pulse());
  for (const selector of [host,nav,metrics]) assert.equal(await page.locator(selector).count(),1);
  await page.locator('#editor').fill('保留原草稿');
  await page.locator('[data-metric=quota]').click();
  assert.equal(await page.locator('.quota-panel').isVisible(),true);
  await page.evaluate(() => { window.oldChat = demo(__codexPowertoolsBridge.sample()); });
  await openOverview();
  await radarTab.click();
  assert.doesNotMatch(await panel.locator('.profile').innerText(), /88%|74%/, 'no quota from the previous footer');
  assert.equal(await page.locator(metrics).count(),0);
  const independent = await page.evaluate(async () => {
    const bridge = __codexPowertoolsBridge;
    const before = bridge.sample();
    const portal = document.querySelector('[data-above-composer-conversation-id]');
    const get = Element.prototype.getAttribute;
    let ids = 0;
    Element.prototype.getAttribute = function(name) {
      if (name === 'data-above-composer-conversation-id' || name === 'data-sidebar-archive-thread-id') ids++;
      return get.call(this, name);
    };
    try {
      portal.dataset.aboveComposerConversationId = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
      thread.dataset.sidebarArchiveThreadId = portal.dataset.aboveComposerConversationId;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const after = bridge.sample();
      const stale = bridge.present(oldChat);
      return [before.threadId, after.threadId, after.pending, after.composerBusy, after.gitAction,
        after.state, before.revision === after.revision, before.tracker.serial === after.tracker?.serial,
        after.tracker?.page, stale.accepted, ids];
    } finally {
      Element.prototype.getAttribute = get;
      portal.dataset.aboveComposerConversationId = thread.dataset.sidebarArchiveThreadId = threadId;
    }
  });
  assert.deepEqual(independent,[null,null,undefined,undefined,undefined,'no-composer',true,true,'radar',false,0]);
  const result = await page.evaluate(() => pulse());
  assert.equal(result.accepted,true);
  assert.equal(result.visible,false);
  // The shell can replace the entire pane while a user is scrolled down
  // in the radar. Neither the opening nor the scroll container should reset.
  const beforeDrag = await page.evaluate(() => {
    const shell = document.querySelector('[data-codex-powertools-page]');
    const scroll = shell.shadowRoot.querySelector('.scroll');
    scroll.scrollTop = 140;
    const reading = __codexPowertoolsBridge.sample();
    const old = document.querySelector('main');
    const pane = old.cloneNode(false);
    pane.style.flex = '0 0 800px';
    pane.append(...old.childNodes);
    old.replaceWith(pane);
    return [reading.tracker.serial, scroll.scrollTop];
  });
  await frame();
  assert.deepEqual(await page.evaluate(() => {
    const reading = __codexPowertoolsBridge.sample();
    const shell = document.querySelector('[data-codex-powertools-page]');
    return [reading.tracker?.serial, shell.shadowRoot.querySelector('.scroll').scrollTop, reading.tracker?.page,
      shell.offsetWidth, reading.threadId];
  }), [...beforeDrag, 'radar', 800, null]);
  await page.locator('main').evaluate(el => el.style.flex = '');
  await panel.locator('.scroll').evaluate(el => { el.scrollTop = 0; });
  await frame();
  assert.equal(await page.locator('.quota-panel').isVisible(),false);
  assert.equal(await page.locator('main').evaluate(node => node.inert),true);
  assert.equal(await page.evaluate(() => __codexPowertoolsBridge.validGit(threadId,__codexPowertoolsBridge.sample().revision,1,false)),false);
  await page.evaluate(() => {
    version++;
    const msg = structuredClone(demo(__codexPowertoolsBridge.sample()));
    msg.tracker.radar.scheduled.deadline = Date.now()+1000;
    msg.tracker.radar.scheduled.text = '已重置 https://t.co/abc，详情见 https://t.co.example.org/path。';
    msg.tracker.radar.history[0].text = 'Reset landed. https://t.co/OX5wriCWkq https://t.co/ShlqcmZSAj';
    msg.tracker.radar.history[0].url = 'https://x.com/thsottiaux/status/123';
    msg.tracker.radar.history[1].text = 'http://t.co/123 ' + 'X'.repeat(225) +
      ' https://t.co/After?ref=test <img src=x onerror="throw new Error()">';
    msg.tracker.radar.history[1].observed = true;
    msg.tracker.radar.history[1].url = 'https://x.com/thsottiaux/status/456';
    msg.tracker.radar.history[2].text = 'https://t.co/Only';
    msg.tracker.radar.history[2].url = 'https://x.com/thsottiaux/status/789';
    msg.tracker.radar.loading = true;
    __codexPowertoolsBridge.present(msg);
  });
  await checkTime('00:00:01');
  const posts = page.locator('.timeline .post');
  assert.deepEqual(await posts.locator('p').allTextContents(), [
    '已重置，详情见 https://t.co.example.org/path。', 'Reset landed.', 'X'.repeat(220) + '…',
  ]);
  await posts.getByRole('button', {name:'展开'}).click();
  assert.equal(await posts.nth(2).locator('p').textContent(), 'X'.repeat(225) + ' <img src=x onerror="throw new Error()">');
  assert.equal(await page.locator('.timeline img').count(),0);
  assert.deepEqual(await page.locator('.timeline a').evaluateAll(links =>
    links.map(a => [a.textContent, a.href, a.target, a.rel])), [
    ['原帖', 'https://x.com/thsottiaux/status/123', '_blank', 'noopener noreferrer'],
    ['关联帖', 'https://x.com/thsottiaux/status/456', '_blank', 'noopener noreferrer'],
  ]);
  await page.getByRole('button', {name:'查看更多公告'}).click();
  assert.equal(await posts.nth(3).locator('p').count(), 0);
  assert.equal(await posts.nth(3).getByRole('link', {name:'原帖'}).getAttribute('href'), 'https://x.com/thsottiaux/status/789');
  await page.locator('.scroll').evaluate(el => { el.scrollTop = 0; });
  assert.equal(await page.locator('.history .sources a[href="https://codex-resets.com/"]').count(), 1);
  const sync = panel.locator('.hero .signal').getByRole('button', {name:'同步雷达'});
  assert.equal(await sync.getAttribute('aria-busy'), 'true');
  assert.equal(await sync.isDisabled(), true);
  await page.emulateMedia({ reducedMotion:'reduce' });
  assert.equal(await sync.locator('svg').evaluate(node => getComputedStyle(node).animationName), 'none');
  await page.emulateMedia({ reducedMotion:'no-preference' });
  assert.equal(await sync.locator('svg').evaluate(node => getComputedStyle(node).animationName), 'radar-sync');
  await page.evaluate(() => {
    version++;
    const msg = demo(__codexPowertoolsBridge.sample());
    msg.tracker.radar.scheduled.deadline = Date.now()+1000;
    __codexPowertoolsBridge.present(msg);
  });
  assert.equal(await sync.getAttribute('aria-busy'), 'false');
  assert.equal(await sync.locator('svg').evaluate(node => getComputedStyle(node).animationName), 'none');
  await sync.click();
  assert.ok(await sync.isDisabled());
  assert.deepEqual(await page.evaluate(() => [__codexPowertoolsBridge.sample().tracker.action,
    __codexPowertoolsBridge.sample().tracker.action]), ['refresh',undefined]);
  const beforeDeadline = await recent.innerText();
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:01+08:00'));
  await page.evaluate(() => pulse());
  await contains('.radar .hero .signal','预告时间已过，等待确认');
  assert.doesNotMatch(await panel.locator('.radar').innerText(), /公共数据已过期|公共消息暂时无法核实/);
  assert.equal(await panel.locator('.radar .digits, .radar .plan-track').count(), 0);
  assert.match(await plan.innerText(), /等待确认/);
  assert.equal(await recent.innerText(), beforeDeadline,'reaching a deadline must not create a new reset');
  await contains('.profile','88%');
  const quotaColors = () => panel.locator('.profile').evaluate(profile => [
    ...Array.from(profile.querySelectorAll('.gauge [stroke-dasharray]'), arc => getComputedStyle(arc).stroke),
    ...Array.from(profile.querySelectorAll('.window .dot'), dot => getComputedStyle(dot).fill),
  ]);
  const weekly = 'rgb(120, 200, 161)', short = 'rgb(20, 118, 65)', low = 'rgb(153, 85, 16)', depleted = 'rgb(191, 52, 69)';
  assert.deepEqual(await quotaColors(), [short, weekly, short, weekly]);
  for (const [remaining, color] of [[83, weekly], [50, weekly], [49, low], [19, low], [0, depleted]]) {
    await page.evaluate(remaining => {
      const message = demo(__codexPowertoolsBridge.sample());
      message.tracker.quota.windows = [{...message.tracker.quota.windows.find(w => w.minutes === 10080), remaining}];
      __codexPowertoolsBridge.present(message);
    }, remaining);
    assert.deepEqual(await quotaColors(), remaining ? [color, color] : [color]);
    assert.equal(await panel.locator('.window b:last-child').evaluate(el=>getComputedStyle(el).color),
      remaining >= 50 ? 'rgb(17, 109, 62)' : color);
    if (remaining === 83) await panel.locator('.account').screenshot({ path: join(output,'weekly.png') });
  }
  await page.evaluate(() => pulse());
  const stale = await page.evaluate(() => {
    const reading = __codexPowertoolsBridge.sample();
    const stale = demo(reading);
    const next = demo(reading);
    next.quota = next.tracker.quota = {state:'loading'};
    next.tracker.personal = undefined;
    next.quotaGeneration = 1;
    __codexPowertoolsBridge.present(next);
    __codexPowertoolsBridge.present(stale);
    return document.querySelector('[data-codex-powertools-page]').shadowRoot.querySelector('.profile').innerText;
  });
  assert(!/88%|1 张/.test(stale));
  await page.evaluate(() => __codexPowertoolsBridge.dispose());
  assert.equal(await page.locator('#editor').textContent(),'保留原草稿');
  assert.equal(await page.locator('main').evaluate(node => node.inert),false);
  assert.equal(await page.locator([host,nav,metrics].join(',')).count(),0);
  console.log('Dynamic anchors, drafts, remount, stale generation, unmount verified');

  if (overviewOnly) await checkOverview({ page, url, panel, openOverview, radarTab, scene, shot, frame });
  else await checkLocalOverview({ page, url, panel, openOverview, radarTab, scene, shot, output });

  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  await page.setViewportSize(options.viewport);
  await page.goto(url);
  await page.mouse.move(1,1);
  await shot('chat');
  await openOverview();
  await page.emulateMedia({ reducedMotion:'reduce' });
  await frame();
  await checkDashboardStyle(page,panel);
  await page.click('#theme');
  await frame();
  await checkDashboardStyle(page,panel);
  const activeTab = await panel.locator('.tabs [aria-selected=true]').boundingBox();
  await page.mouse.move(activeTab.x+activeTab.width/2,activeTab.y+activeTab.height/2);
  await page.mouse.down();
  try {
    assert.equal(await panel.locator('.tabs[data-dragging]').count(),1);
    await checkDashboardStyle(page,panel);
    await page.keyboard.press('Escape');
  } finally { await page.mouse.up(); }
  await page.click('#theme');
  await radarTab.click();
  await page.mouse.move(1,1);
  await contains('.radar .hero','已安排重置');
  assert.equal(await panel.getByText(/启用.*雷达/).count(), 0);
  await checkTime('04:56:00');
  assert.doesNotMatch(await plan.locator('.plan-date').innerText(),/前完成/);
  await contains('.stats','平均记录间隔');
  await contains('.stats','最长间隔');
  await contains('.stats','累计记录');
  assert.doesNotMatch(await panel.locator('.stats').innerText(),/距上次已过/);
  const month = panel.locator('.stats .stat').last();
  const monthText = async () => (await month.textContent()).replace(/\s/g,'');
  assert.equal(await monthText(),'近30天5条比上期多1条前30天共4条');
  assert.equal(await panel.locator('.stats .bars').count(),0);
  await contains('.profile','88%');
  await contains('.profile','1 张');
  await contains('.history','Codex 重置历史');
  await contains('.timeline','重置公告');
  await checkDashboardStyle(page,panel);
  await shot('light');
  await page.click('#theme');
  await page.mouse.move(1,1);
  await frame();
  await checkDashboardStyle(page,panel);
  await page.emulateMedia({ reducedMotion:'no-preference' });
  await shot('dark');
  await page.locator('.credit summary').click();
  await contains('.credit','发放');
  await page.locator('.credit summary').click();
  await page.locator('.grid button').last().click();
  assert.equal(await page.locator('.record').count(),1);
  assert.equal(await page.locator('.post').count(),1);
  await page.getByText('清除筛选').click();
  await page.getByText('查看更多记录').click();
  assert.equal(await page.locator('.record').count(),13);
  await page.getByRole('button',{name:'上一年'}).click();
  await contains('.year','2025');
  await panel.getByRole('tab',{name:'概览'}).click();
  await radarTab.click();
  await contains('.year','2025');
  await page.getByRole('button',{name:'下一年'}).click();
  await contains('.year','2026');
  await page.getByText('查看更多公告').click();
  assert.equal(await page.locator('.post').count(),13);
  const kinds = panel.getByRole('group',{name:'公告类型'});
  for (const [label,kind] of [['重置卡','banked'],['自动重置','regular']]) {
    const choice = kinds.getByRole('button',{name:label});
    await choice.click();
    assert.ok(await choice.evaluate(node => node.matches(':focus[aria-pressed=true]')),
      'filtering keeps the selected announcement type focused');
    assert.equal(await panel.locator('.post.'+kind).count(),3);
    assert.equal(await panel.locator('.post:not(.'+kind+')').count(),0);
    await panel.getByRole('tab',{name:'概览'}).click();
    await radarTab.click();
    assert.equal(await choice.getAttribute('aria-pressed'),'true');
    assert.equal(await panel.locator('.post.'+kind).count(),3);
  }
  await kinds.getByRole('button',{name:'全部'}).click();
  assert.equal(await kinds.getByRole('button',{name:'全部'}).getAttribute('aria-pressed'),'true');
  await contains('.timeline','预告');
  await entry.click();
  assert.equal(await panel.isVisible(),false);
  await page.click('#theme');
  await openOverview();
  await radarTab.click();
  await page.mouse.move(1,1);
  await page.locator('.scroll').evaluate(el => {el.scrollTop=el.scrollHeight});
  await shot('history');
  await page.locator('.scroll').evaluate(el => {el.scrollTop=0});
  for(const [mode, selector, text] of [
    ['empty','.hero','暂无预告'],['banked','.hero','已安排发卡'],['watch','.hero','可能重置'],
    ['offline','.hero .signal','公共数据已过期，等待同步'],['conflict','.hero','时间待核实'],['unknown','.hero','时间未定'],
    ['logout','.profile','未登录'],['partial','.credit','部分明细'],['backup','.history-head','非全量'],
    ['late','.hero .signal','预告时间已过，等待确认']
  ]){
    await scene(mode);
    await contains('.radar '+selector,text);
    if (mode==='empty') {
      assert.match(await plan.innerText(), /暂未公布/);
      assert.equal(await plan.locator('.reset-note').count(),0);
      assert.match(await recent.innerText(), /8\s*天前/);
      assert.ok(await bulletinText.isVisible());
      assert.equal(await bulletinText.innerText(), await page.evaluate(() => historyRows[0].text));
      assert.equal(await bulletin.locator('.sources a').count(), 1);
      await checkBulletinLayout();
      const gap = await panel.locator('.hero').evaluate(hero =>
        hero.querySelector('.bulletin-row').getBoundingClientRect().top -
        Math.max(...[...hero.querySelectorAll('.recent-reset,.reset-plan')].map(n=>n.getBoundingClientRect().bottom)));
      assert.ok(gap >= 10 && gap <= 36,'reset details to bulletin gap: '+gap);
      await shot('no-forecast');
    }
    if (mode==='watch') await contains('.hero .reset-plan','出现公开线索');
    if (mode==='backup') {
      assert.match(await monthText(),/样本.*前30天记录4条/);
      assert.match(await recent.innerText(), /样本/);
      await contains('.history-head .sources','Reset Beacon');
    }
    if (mode==='banked') assert.match(await plan.innerText(), /重置卡需要自行使用/);
    if (!['logout','partial','backup'].includes(mode)) {
      assert.equal(await panel.locator('.radar .digits, .radar .plan-track').count(),0);
    }
  }
  const latest = await page.evaluate(() => historyRows[0].at);
  for (const [minutes, text] of [[1439,'约24小时前'],[1440,'1天前'],[1663,'1天前']]) {
    await page.evaluate(m => { historyRows[0] = { ...historyRows[0], at: now - m * 60000 }; }, minutes);
    await scene('empty');
    assert.ok((await recent.innerText()).replace(/\s/g,'').includes(text),text);
  }
  await shot('elapsed-days');
  await page.evaluate(at => { historyRows[0] = { ...historyRows[0], at }; }, latest);
  const original = await page.evaluate(() => {
    const original = historyRows.slice();
    const times = [0, 30*day-1, 30*day, 60*day-1, 60*day];
    historyRows.splice(0,historyRows.length,...times.map((age,i) => ({...original[i],at:Date.now()-age})));
    return original;
  });
  await scene('empty');
  assert.match(await monthText(),/^近30天2条(?:与上期持平)?前30天共2条$/);
  await page.evaluate(rows => historyRows.splice(0,historyRows.length,...rows),original);
  await scene('scheduled');
  await contains('.radar .hero','已安排重置');
  assert.equal(await panel.locator('.radar > :visible').first().evaluate(el => el.matches('.hero')), true);
  // The dashboard owns a tools button, but this offline shell has no
  // native workspace toggle to activate. It must stay inaccessible.
  const tools = panel.locator('.controls > button');
  assert.deepEqual(await tools.evaluateAll(nodes => nodes.map(el => el.getAttribute('aria-label'))), ['打开右侧栏']);
  assert.equal(await tools.isVisible(), false);
  const readings = () => page.evaluate(() => [version, localRevision, usageRevision, checked, settings.checkedAt]);
  const beforeSync = await readings();
  await sync.click();
  await page.waitForFunction(previous => version > previous, beforeSync[0]);
  assert.deepEqual(await readings(),[beforeSync[0]+1,...beforeSync.slice(1)],'public radar only');
  assert.equal(await radarTab.getAttribute('aria-selected'), 'true');
  assert.ok(await page.locator('.record').count() > 0);
  await contains('.profile','88%');
  const settingsTab = panel.getByRole('tab',{name:'设置'});
  await settingsTab.click();
  assert.equal(await sync.isVisible(),false);
  assert.equal(await panel.locator('button.round:visible').count(),0);
  await page.clock.setFixedTime(new Date('2026-12-20T03:05:30+08:00'));
  await page.evaluate(() => pulse());
  await panel.getByRole('button',{name:'检查更新'}).click();
  await page.waitForFunction(() => settings.checkedAt===Date.now());
  assert.deepEqual((await readings()).slice(0,4),[beforeSync[0]+1,...beforeSync.slice(1,4)],'version check only');
  assert.equal(await settingsTab.getAttribute('aria-selected'),'true');
  await contains('.pt-checked',await page.evaluate(() => new Date(settings.checkedAt).toLocaleString()));
  await panel.getByRole('tab',{name:'概览'}).click();
  assert.ok(await page.evaluate(() => {
    pulse();
    const reading = __codexPowertoolsBridge.sample().tracker;
    return localSample ? reading.localRevision===localRevision : reading.usageRevision===usageRevision;
  }));
  await radarTab.click();
  await contains('.radar .hero','03:04:00');
  await panel.getByRole('button',{name:'核验账号'}).click();
  await page.waitForFunction(() => checked===Date.now());
  assert.deepEqual((await readings()).slice(0,3),[beforeSync[0]+1,...beforeSync.slice(1,3)],'account verification only');
  await scene('late');
  await page.click('#theme');
  await page.mouse.move(1,1);
  await page.setViewportSize({width:546,height:920});
  await frame();
  await shot('narrow');
  for(const width of [460,546,620,680,820,980,1080,1260]){
    await page.setViewportSize({width,height:920});
    await frame();
    const [title, link] = await Promise.all(['h2', '.sources a'].map(selector =>
      panel.locator('.history-head ' + selector).boundingBox()));
    const gap = link.x - (title.x + title.width);
    assert.ok(gap > 0 && gap <= 12 && Math.abs(title.y + title.height/2 - link.y - link.height/2) < 1,
      'Codex Resets sits directly beside the history title at width ' + width);
    for (const mode of ['empty','scheduled']) {
      await scene(mode);
      const layout = await page.locator('.scroll').evaluate(el => ({
        clipped: el.scrollWidth-el.clientWidth,
        overflow:[...el.querySelectorAll('.profile,.hero,.stats,.record,.post,.recent-reset,.reset-plan,.digits,.plan-date,.stat')].filter(n => n.scrollWidth>n.clientWidth+1).map(n=>n.className)
      }));
      assert.deepEqual(layout,{clipped:0,overflow:[]}, mode+' width '+width+' '+JSON.stringify(layout));
    }
  }
  await page.locator('#new').click();
  await frame();
  assert.equal(await panel.isVisible(),false);
  assert.equal(await page.locator('[data-metric]:visible').count(),1);
  assert.deepEqual(errors,[]);
  console.log('Light, dark, narrow, history, timeline, automatic display and manual sync verified at 8 widths. No external requests.');
}
try { await run(); } finally { await browser.close(); }
