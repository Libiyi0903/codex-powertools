// Run after npm run preview. The page uses synthetic data and never calls Git.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
  executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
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

  await page.goto(new URL('../docs/p5-preview.html?mode=multi&card=git', import.meta.url).href);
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
  assert.deepEqual(errors, []);
  console.log('Git menu passed: repository choice, keyboard, cancel, confirm, blocked state, pagination and reopening');
} finally {
  await browser.close();
}
