// Offline Chromium. Reproduce the active document plus a composer-less utility
// target with the real renderer, controller and a disposable local rollout.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { exampleRows, makeSession, tempdir, threadA } from '../fixtures/metrics-fixtures.ts';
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

test('footer keeps compact readings, accessible names and native controls at every density', async t => {
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
    args: ['--disable-background-networking', '--no-first-run'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 1250, height: 700 } });
  page.setDefaultTimeout(3000);
  await page.setContent('<!doctype html><body></body>');
  assert.ok(await page.evaluate(fixture, threadA));
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); };
  });
  await page.evaluate(bridgeScript(30000));
  const { revision, threadId } = await page.evaluate(() => __codexPowertoolsBridge.sample());
  const model = new MetricAccumulator(threadA);
  for (const row of exampleRows()) model.add(row);
  const metrics = model.snapshot();
  const limits = (minutes, remaining) => ({ minutes, remaining, resetsAt: null });
  const frame = { revision, threadId, label: 'Alpha', metrics,
    quota: { state: 'ready', checkedAt: Date.now(), windows: [limits(300, 88), limits(10080, 74)] } };
  const present = (data = frame) => page.evaluate(value => __codexPowertoolsBridge.present(value), data);
  const labels = () => page.locator('.bar .chip').evaluateAll(nodes => nodes.map(e => e.innerText.replace(/\s/g, '')));
  const context = page.locator('[data-metric=context]'), speed = page.locator('[data-metric=session]');
  const quota = page.locator('[data-metric=quota]');
  await present({ ...frame, quota: { ...frame.quota, windows: [limits(10080, 82)] } });
  assert.deepEqual(await labels(), ['54%', '48.0tok/s', '82%']);
  assert.ok((await quota.getAttribute('title')).includes('每周额度剩余 82%'));
  for (const [width, expected] of [
    [540, ['54%', '48.0tok/s', '88%/74%']],
    [366, ['54%', '48.0tok/s', '88%/74%']],
    [260, ['', '', '']],
  ]) {
    await page.evaluate(w => { fixture.root.style.width = w + 'px'; }, width);
    assert.equal((await present()).visible, true);
    assert.deepEqual(await labels(), expected);
    assert.ok(await page.evaluate(() => fixture.inline() && fixture.nativeIntact() && fixture.editor.textContent === 'test draft'));
    for (const [chip, text] of [[context, '上下文已用 54%'], [speed, '最近有效速度 ≈48.0 tok/s'],
      [quota, '5 小时额度剩余 88% · 每周额度剩余 74%']]) {
      assert.ok((await chip.getAttribute('title')).includes(text));
      assert.ok((await chip.getAttribute('aria-label')).includes(text));
    }
  }
  await quota.click();
  assert.ok(await page.locator('.quota-panel').isVisible());
  await page.evaluate(() => { fixture.root.style.width = '176px'; });
  assert.equal((await present()).visible, false);
  assert.ok(await page.evaluate(() => fixture.host().style.visibility === 'hidden' && fixture.ui('.panel').hidden));
  await page.evaluate(() => { fixture.root.style.width = '540px'; fixture.model.style.width = '270px'; });
  assert.equal((await present()).visible, true);
  assert.deepEqual(await labels(), ['', '', '']);
  await page.evaluate(() => { fixture.model.style.width = '36px'; });
  await page.waitForFunction(() => fixture.inline() && !fixture.host().hasAttribute('data-dense'));

  // Opening the right panel narrows the composer without resizing the window.
  // The native buttons and long model selector occupy 378px in this fixture.
  const native = await page.evaluate(() => {
    fixture.root.style.width = '740px';
    fixture.model.style.width = '270px';
    fixture.editor.focus();
    const panel = document.createElement('aside');
    panel.dataset.appShellFocusArea = 'right-panel';
    panel.style.cssText = 'position:fixed;inset:0 0 0 490px';
    document.body.append(panel);
    return fixture.rail.outerHTML;
  });
  const leaveGap = gap => page.evaluate(px => { fixture.root.style.width = (378 + px) + 'px'; }, gap);
  await leaveGap(82);
  assert.equal((await present()).visible, true, 'metrics remain visible with the right panel open');
  assert.deepEqual(await labels(), ['', '', '']);
  for (const chip of [context, speed, quota]) {
    await chip.click();
    assert.equal(await chip.getAttribute('aria-expanded'), 'true');
    assert.ok(await page.locator('.panel').isVisible());
    await page.keyboard.press('Escape');
  }

  // An optional action must not displace all the readings when it no longer fits.
  await page.evaluate(() => {
    const action = document.createElement('button');
    action.className = 'chip';
    action.append(fixture.ui('.chip svg').cloneNode(true));
    fixture.ui('.bar').append(action);
  });
  assert.equal((await present()).visible, true);
  const extra = page.locator('.bar .chip:not([data-metric])');
  await extra.click({ trial: true });
  for (const [gap, count] of [[81, 4], [80, 3], [62, 3], [61, 0], [82, 4]]) {
    await leaveGap(gap);
    await page.waitForFunction(n => {
      const buttons = fixture.ui('.bar').querySelectorAll('.chip');
      const shown = [...buttons].filter(b => b.checkVisibility({ visibilityProperty: true }));
      return shown.length === n && (n === 0 || (fixture.inline() && shown.every(b => {
        const { x, y, width, height } = b.getBoundingClientRect();
        return width >= 18 && b.contains(b.getRootNode().elementFromPoint(x + width / 2, y + height / 2));
      })));
    }, count);
    assert.equal(await extra.isVisible(), count === 4);
  }
  assert.ok(await page.evaluate(html => fixture.rail.outerHTML === html && document.activeElement === fixture.editor &&
    fixture.editor.textContent === 'test draft', native));
  await page.evaluate(() => {
    document.querySelector('aside').remove();
    fixture.root.style.width = '740px';
  });
  await page.waitForFunction(() => fixture.inline() && !fixture.host().hasAttribute('data-dense'));
  assert.deepEqual(await labels(), ['54%', '48.0tok/s', '88%/74%', '']);
  await extra.evaluate(button => button.remove());
  await page.evaluate(() => { fixture.root.style.width = '540px'; fixture.model.style.width = '36px'; });

  const contrast = () => checkContrast(page.locator('.bar .chip span'));
  for (const background of ['white', '#262729']) {
    await page.evaluate(color => { fixture.root.style.backgroundColor = color; }, background);
    assert.equal((await present()).visible, true);
    const ratios = [await contrast()];
    for (const chip of [context, speed, quota]) {
      await chip.hover();
      ratios.push(await contrast());
      await chip.click();
      await page.mouse.move(0, 0);
      ratios.push(await contrast(), await checkContrast(page.locator('.panel :is(h2,.tag,.field,.number,.ctx-amount,' +
        '.ctx-foot,.spark,.quota-refresh,.quota-percent,.quota-reset,.muted)')));
    }
    const missing = { ...frame, metrics: { ...metrics, speed: null, used: metrics.window },
      quota: { ...frame.quota, windows: [limits(15, 0), limits(1440, 9)] } };
    assert.equal((await present(missing)).visible, true);
    assert.deepEqual(await labels(), ['100%', '—', '15分0%/1天9%']);
    assert.equal(await speed.getAttribute('data-tone'), 'neutral');
    assert.equal(await speed.locator('line').isVisible(), false);
    assert.deepEqual(await page.locator('.quota-chip-label').evaluateAll(els => els.map(e => getComputedStyle(e).color)),
      await page.locator('.quota-percent').evaluateAll(els => els.map(e => getComputedStyle(e).color)));
    ratios.push(await contrast(), await checkContrast(page.locator('.quota-percent')));
    await present({ ...frame, quota: { state: 'network' } });
    assert.equal(await quota.innerText(), '额度 —');
    assert.equal(await quota.locator('.quota-rings').evaluate(e => getComputedStyle(e).color),
      await page.locator('.quota-notice .quota-rings').evaluate(e => getComputedStyle(e).color));
    ratios.push(await contrast());
    t.diagnostic(background + ' minimum footer contrast ' + Math.min(...ratios).toFixed(2));
    await page.keyboard.press('Escape');
  }
  assert.ok(await page.evaluate(() => fixture.inline() && fixture.nativeIntact() && fixture.editor.textContent === 'test draft'));
  await page.evaluate(() => __codexPowertoolsBridge.dispose());
});

test('the single-line editor below a request card keeps the toolbar and draft through two layout changes', async t => {
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
    args: ['--disable-background-networking', '--no-first-run'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 1368, height: 883 }, deviceScaleFactor: 1.5 });
  page.setDefaultTimeout(3000);
  await page.setContent('<!doctype html><body></body>');
  assert.ok(await page.evaluate(fixture, threadA));
  await page.evaluate(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); };
    fixture.root.style.bottom = '16px';
    fixture.editor.focus();
  });
  await page.evaluate(bridgeScript(30000));
  const { revision, threadId } = await page.evaluate(() => __codexPowertoolsBridge.sample());
  const model = new MetricAccumulator(threadA);
  for (const row of exampleRows()) model.add(row);
  const frame = { revision, threadId, label: 'Alpha', metrics: model.snapshot(), quota: { state: 'loading' },
    git: { seq: 1, scope: 'test', waiting: false, folder: 'long-project-name', directory: 'C:/test',
      head: 'feature/long-branch-name', choices: [{ id: 'a', label: 'project', path: 'C:/test' }] },
    enhancements: { version: 1, verified: true, flags: {
      tasks: false, waiting: false, sidebar: false, exportChat: true, handoff: true,
    } } };
  const present = () => page.evaluate(data => __codexPowertoolsBridge.present(data), frame);
  assert.equal((await present()).visible, true);
  const buttons = page.locator('.bar .chip:visible');
  for (const width of [736, 290]) {
    await page.evaluate(w => {
      const f = fixture;
      f.original = f.host();
      f.root.style.width = w + 'px';
      f.card = document.createElement('section');
      f.card.dataset.composerRequestCard = '';
      f.card.style.height = '464px';
      f.card.innerHTML = '<div class="ProseMirror" contenteditable="true">answer</div>';
      f.editor.before(f.card);
    }, width);
    // The card alone does not replace a usable two-row footer.
    assert.equal((await present()).visible, true);
    assert.ok(await page.evaluate(() => fixture.inline()));
    const native = await page.evaluate(() => {
      const f = fixture;
      f.oldRail = f.rail.getAttribute('style');
      f.oldEditor = f.editor.getAttribute('style');
      f.rail.style.cssText = 'height:44px;display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 8px';
      f.editor.style.cssText = 'position:absolute;bottom:4px;left:41px;right:113px;height:36px';
      f.style = document.createElement('style');
      f.style.textContent = '[data-composer-footer-responsive] button{width:28px!important;height:28px!important;margin:0!important}' +
        '[data-composer-footer-responsive] button:first-child{margin-right:auto!important}';
      document.head.append(f.style);
      return f.rail.outerHTML;
    });
    const result = await present();
    assert.equal(result.visible, true, 'single-line footer at ' + width + 'px');
    assert.equal(await buttons.count(), 4);
    assert.ok(await page.evaluate(html => {
      const f = fixture, bar = f.host().getBoundingClientRect(), git = f.gitHost().getBoundingClientRect();
      const box = f.root.getBoundingClientRect();
      return f.original === f.host() && f.rail.outerHTML === html && document.activeElement === f.editor &&
        f.gitHost().style.visibility === 'visible' && git.right + 4 <= bar.left && bar.right <= box.right &&
        bar.bottom < box.top && Math.abs(bar.bottom - git.bottom) <= 1 && f.editor.textContent === 'test draft';
    }, native));
    for (const button of await buttons.all()) await button.click({ trial: true });
    await buttons.first().click();
    assert.ok(await page.locator('.ctx-panel').isVisible());
    await page.keyboard.press('Escape');
    // A native action above the card still owns its space.
    await page.evaluate(() => {
      const { x, y } = fixture.host().getBoundingClientRect();
      const action = fixture.action = document.createElement('button');
      action.style.cssText = 'position:fixed;z-index:30;width:32px;height:30px;left:' + x + 'px;top:' + y + 'px';
      document.body.append(action);
    });
    assert.equal((await present()).visible, false);
    await page.evaluate(() => fixture.action.remove());
    assert.equal((await present()).visible, true);
    // Without Git, the fallback also fits. If it would leave the viewport, fail closed.
    const noGit = () => page.evaluate(data => __codexPowertoolsBridge.present(data), { ...frame, git: undefined });
    assert.equal((await noGit()).visible, true);
    await page.evaluate(() => { fixture.root.style.bottom = '360px'; });
    assert.equal((await noGit()).visible, false);
    await page.evaluate(() => { fixture.root.style.bottom = '16px'; });
    assert.equal((await present()).visible, true);
    await page.evaluate(() => {
      const f = fixture;
      f.card.remove();
      f.style.remove();
      f.rail.setAttribute('style', f.oldRail);
      f.editor.setAttribute('style', f.oldEditor);
    });
    await page.waitForFunction(() => fixture.inline());
    assert.equal((await present()).visible, true);
    assert.ok(await page.evaluate(() => fixture.host() === fixture.original && fixture.nativeIntact() &&
      fixture.editor.textContent === 'test draft' && document.activeElement === fixture.editor));
  }
  await page.evaluate(() => __codexPowertoolsBridge.dispose());
});

test('local → Dot → local neither mounts a draft on Dot nor loses the verified input', async t => {
  const home=await tempdir(t);
  const { file }=await makeSession(home,threadA,'Alpha');
  await appendFile(file, exampleRows().map(row=>JSON.stringify(row)+'\n').join(''));
  const browser=await chromium.launch({executablePath,headless:true,chromiumSandbox:true,
    args:['--disable-background-networking','--no-first-run']});
  const page=await browser.newPage({offline:true,viewport:{width:1250,height:700}});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const chat={
    sample:()=>page.evaluate(()=>__codexPowertoolsBridge.sample()),
    present:frame=>page.evaluate(data=>__codexPowertoolsBridge.present(data),frame),
    dispose:()=>page.evaluate(()=>__codexPowertoolsBridge.dispose()),
  };
  const utility={async sample(){return {state:'no-composer',revision:1,threadId:null};},async dispose(){}};
  let resolutions=0,quotaSamples=0;
  const app=new Companion({
    list:async()=>['main','utility'],attach:async id=>id==='main'?chat:utility,
  },id=>{resolutions++;return resolveThread(id,home);},{
    generation:0, // A real QuotaService stamps even the clear frame when leaving a chat.
    sample(){quotaSamples++;return {state:'loading'};},clear(){},
  });
  try {
    await page.setContent('<!DOCTYPE html><body></body>');
    assert.ok(await page.evaluate(fixture,threadA));
    await page.evaluate(bridgeScript(30000));
    const local=async()=>{
      const summary=await app.tick();
      assert.deepEqual(summary.counts,{bound:1,'no-composer':1});
      assert.deepEqual(summary.readings,{context:1,speed:1});
      assert.ok(await page.evaluate(()=>fixture.inline() && fixture.nativeIntact() &&
        fixture.editor.textContent==='test draft' && document.querySelectorAll('[data-codex-powertools=metrics]').length===1));
    };
    await local();
    const prior=await chat.sample();
    const requests=[resolutions,quotaSamples];
    await page.evaluate(()=>{
      // The native Dot input reuses data-codex-composer-root, without a
      // local conversation portal or a separate Codex footer.
      const dot=document.createElement('div');
      dot.dataset.codexComposerRoot='';
      dot.dataset.dotComposer='test-room';
      dot.style.cssText='display:flex;width:520px;height:48px;align-items:center';
      const editor=document.createElement('div');
      editor.className='ProseMirror';
      editor.contentEditable='true';
      editor.style.cssText='flex:1;height:38px';
      editor.textContent='dot draft';
      dot.append(document.createElement('button'),editor,document.createElement('button'));
      window.dot=dot;
      fixture.root.replaceWith(dot);
    });
    const summary=await app.tick();
    assert.deepEqual(summary.counts,{'dot-composer':1,'no-composer':1});
    assert.deepEqual([resolutions,quotaSamples],requests);
    assert.ok(await page.evaluate(()=>!dot.querySelector('[data-codex-powertools],[data-codex-powertools-git]')));
    assert.equal((await chat.present({threadId:threadA,revision:prior.revision,label:'stale'})).accepted,false);
    // Native navigation can retain both roots while it animates. Even if
    // the Dot root shares the same row it cannot veto the local identity.
    await page.evaluate(()=>{document.body.append(fixture.root);});
    await local();
    await page.evaluate(()=>{
      dot.remove();
      fixture.root.dataset.dotComposer='test-room';
    });
    assert.equal((await chat.sample()).state,'dot-composer');
    assert.ok(await page.evaluate(()=>!fixture.host() && !fixture.gitHost() && dot.textContent==='dot draft'));
    await page.evaluate(()=>{delete fixture.root.dataset.dotComposer;});
    await local();
    await page.evaluate(()=>{fixture.root.dataset.composerPlacement='home';});
    assert.deepEqual((await app.tick()).counts,{'quota-only':1,'no-composer':1});
    assert.deepEqual(errors,[]);
  } finally {
    await app.stop();
    await browser.close();
  }
});
