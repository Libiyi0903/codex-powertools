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
import { resolveThread } from '../../src/adapters/local-session/thread-index.ts';
import { Companion } from '../../src/backend/session/session-binding-controller.ts';
import { fixture } from '../fixtures/composer-fixture.ts';
import { exampleRows, makeSession, tempdir, threadA } from '../fixtures/metrics-fixtures.ts';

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
