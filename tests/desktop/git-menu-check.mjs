// Run after npm run preview. The page uses synthetic data and never calls Git.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: chromePath });
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const menu = page.locator('.git-menu');
  const control = name => page.locator('[data-git=' + name + ']');
  const focused = locator => locator.evaluate(el => el === el.getRootNode().activeElement);
  const press = key => page.keyboard.press(key);
  const checkMenu = async title => {
    await menu.waitFor();
    assert.equal(await menu.locator('#git-title').innerText(), title);
    assert.equal(await menu.locator('input,.git-search,[data-git=refresh]').count(), 0);
    assert.equal(await menu.locator('.git-heading button').count(), 1);
    assert.equal(await control('close').isVisible(), true);
    assert.equal(await menu.locator('.git-heading button svg[aria-hidden=true] path').count(), 1);
    assert.equal(await focused(menu), true);
  };

  await page.goto(new URL('../../src/resource/previews/composer-panel.html?mode=multi&card=git', import.meta.url).href);
  await checkMenu('选择仓库');
  assert.equal(await control('choice').count(), 2);
  await press('ArrowUp');
  assert.equal(await focused(control('choice').last()), true);
  await press('Enter');
  await checkMenu('本地分支');
  assert.match(await control('repo').innerText(), /atlas-docs$/);
  await control('repo').click();
  await checkMenu('选择仓库');
  await control('choice').first().click();
  await checkMenu('本地分支');
  assert.match(await control('repo').innerText(), /atlas$/);
  const first = menu.locator('[data-git=branch]:enabled').first();
  await press('ArrowDown');
  assert.equal(await focused(first), true);
  await press('Enter');
  assert.equal(await focused(control('cancel')), true);
  await press('Enter');
  await checkMenu('本地分支');
  assert.equal(await control('branches').innerText(), 'main');
  const target = await first.innerText();
  await first.click();
  assert.equal(await control('branches').innerText(), 'main');
  await control('confirm').click();
  await checkMenu('本地分支');
  assert.equal(await control('branches').innerText(), target);

  await page.selectOption('#mode', 'dirty');
  await checkMenu('本地分支');
  assert.match(await menu.locator('.git-status').innerText(), /未跟踪/);
  assert.equal(await control('branch').count(), 6);
  assert.equal(await menu.locator('.git-row > svg').count(), 6);
  assert.equal(await first.count(), 0);
  await press('ArrowDown');
  assert.equal(await focused(menu), true);
  await press('Escape');
  assert.equal(await menu.isVisible(), false);

  // Exercise a second page using only the in-memory preview model.
  await page.selectOption('#mode', 'branches');
  await page.evaluate(() => {
    for (let i = 0; i < 80; i++) model.branches.push({ name: 'local/' + i, id: 'extra-' + i });
    layout();
  });
  assert.equal(await control('branch').count(), 80);
  await press('ArrowUp');
  assert.equal(await focused(control('more')), true);
  await press('Enter');
  assert.equal(await control('branch').count(), 86);
  assert.equal(await focused(control('branch').nth(80)), true);
  assert.equal(await menu.locator('[data-occupied]').isDisabled(), true);
  await control('close').click();
  await control('branches').click();
  assert.equal(await control('branch').count(), 80);
  assert.equal(await menu.locator('.git-list').evaluate(list => list.scrollTop), 0);
  await press('ArrowDown');
  await control('more').click();
  assert.equal(await focused(control('branch').nth(80)), true);
  await page.goto(new URL('../../src/resource/previews/usage-overview-and-reset-radar.html?manual', import.meta.url).href);
  await page.evaluate(bridgeScript(8000).replaceAll("mode: 'closed'", "mode: 'open'"));
  await page.evaluate(() => {
    pulse();
    const timeline = document.querySelector('[data-app-action-timeline-scroll]');
    const git = document.querySelector('[data-codex-powertools-git]');
    timeline.style.cssText = 'position:relative;z-index:0;min-height:0;margin-bottom:-48px;padding:0';
    const spacer = document.createElement('div');
    spacer.style.height = '2000px';
    const elapsed = document.createElement('button');
    elapsed.id = 'turn-elapsed';
    elapsed.textContent = '用时 5 分钟 34 秒';
    timeline.replaceChildren(spacer, elapsed);
    pulse();
    const timelineBounds = timeline.getBoundingClientRect();
    const gitBounds = git.getBoundingClientRect();
    elapsed.style.cssText = 'position:absolute;width:145px;height:24px';
    elapsed.style.left = (gitBounds.left - timelineBounds.left) + 'px';
    elapsed.style.top = (gitBounds.top - timelineBounds.top + 210) + 'px';
    pulse();
  });

  const strip = page.locator('[data-codex-powertools-git]');
  assert.equal(await strip.isVisible(), true);
  const covered = await strip.evaluate(git => {
    document.querySelector('[data-app-action-timeline-scroll]').scrollTop = 200;
    const { left, top } = git.getBoundingClientRect();
    const stack = document.elementsFromPoint(left + 12, top + 16);
    const behind = stack.indexOf(git) >= 0 && stack.indexOf(document.querySelector('#turn-elapsed')) > stack.indexOf(git);
    pulse();
    return behind;
  });
  assert.equal(covered, true, 'fixture scrolls a native button behind the Git strip');
  assert.equal(await strip.isVisible(), true, 'a covered transcript button must not hide the Git strip');
  assert.equal(await strip.locator('[data-git=folder] span').textContent(), 'atlas');
  assert.equal(await strip.locator('[data-git=branches] span').textContent(), 'main');

  const unstableFrames = await strip.evaluate(async git => {
    const timeline = document.querySelector('[data-app-action-timeline-scroll]');
    const origin = git.getBoundingClientRect();
    const offsets = [144, 156, 168, 180, 192, 204, 216, 228, 240, 252];
    const unstable = [];
    for (const offset of [...offsets, ...offsets.toReversed()]) {
      timeline.scrollTop = offset;
      pulse();
      await new Promise(requestAnimationFrame);
      const position = git.getBoundingClientRect();
      if (!git.isConnected || getComputedStyle(git).visibility !== 'visible' ||
          Math.abs(position.top - origin.top) > 0.5 || Math.abs(position.left - origin.left) > 0.5) {
        unstable.push(offset);
      }
    }
    timeline.scrollTop = 200;
    pulse();
    return unstable;
  });
  assert.deepEqual(unstableFrames, [], 'the Git strip must remain stable through consecutive scroll frames');


  await strip.evaluate(git => {
    const rect = git.getBoundingClientRect();
    const overlay = document.createElement('button');
    overlay.id = 'front-control';
    overlay.style.cssText = 'position:fixed;z-index:40';
    Object.assign(overlay.style, { left: rect.left + 'px', top: rect.top + 'px',
      width: rect.width + 'px', height: rect.height + 'px' });
    document.body.append(overlay);
    pulse();
  });
  assert.equal(await strip.isVisible(), false, 'a native control in front of the Git strip must still hide it');
  await page.evaluate(() => {
    document.querySelector('#front-control').remove();
    pulse();
  });
  assert.equal(await strip.isVisible(), true, 'the strip must recover while the transcript button is still behind it');
  await strip.locator('[data-git=branches]').click();
  assert.equal(await menu.isVisible(), true);
  assert.deepEqual(errors, []);
  console.log('Git menu passed: repository choice, keyboard, cancel, confirm, blocked state, pagination, reopening and transcript scrolling');
} finally {
  await browser.close();
}
