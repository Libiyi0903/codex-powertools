// Run only inside activity-check's disposable desktop. Use packaged workers,
// local ZIP bytes and a synthetic draft. No public update server is involved.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { project } from '../../scripts/local-release-store.ts';
import { controls } from '../../scripts/desktop-plugin-host.ts';
import { createAssistant } from '../../scripts/desktop-plugin-runtime.ts';
import { buildPackage } from '../../scripts/release/package.ts';
import { UpdateCenter } from '../../src/backend/maintenance/center.ts';
import { asset } from '../../src/backend/maintenance/feed.ts';
import { locked, readState, stage } from '../../src/backend/maintenance/state.ts';
import { clientVersionFromPath } from '../../src/backend/maintenance/compatibility.ts';

export async function handover({pipe,dir,exe,monitor,evaluate,interrupt}) {
  const root=join(dir,'install');
  await mkdir(root);
  const io=controls(root);
  await io.initialize();
  const first=await buildPackage(project,'0.5.0','a'.repeat(40));
  const next=await buildPackage(project,'0.5.1','b'.repeat(40));
  const clientVersion=clientVersionFromPath(exe);
  assert.ok(clientVersion);
  next.manifest.compatibility={codexMin:clientVersion,codexMax:clientVersion,hostProtocolMin:1,hostProtocolMax:1,hotUpdate:true};
  await locked(root,async state=>{
    await stage(root,state,first.manifest,first.archive);
    state.active=first.manifest.version;
    state.managed=true;
  });
  const transport=async url=>{
    if (!url.endsWith(asset)) return Buffer.from(JSON.stringify(next.manifest));
    downloads++;
    assert.ok(Date.now()-quietStart>=30000);
    return next.archive;
  };
  let downloads=0;
  const center=new UpdateCenter(root,transport,{run:io.run,clientVersion,activity:monitor,signal:pipe.signal});
  const app=await createAssistant({pipe,home:join(dir,'empty-home')},root,center);
  // A cold, empty profile can switch between onboarding and a collapsed
  // sidebar. Use one deterministic test shell without unmounting AppScope.
  await evaluate('('+function anchors(){
    const sheet=new CSSStyleSheet();
    sheet.replaceSync(':is([data-sidebar-primary-navigation],[data-sidebar-nav-list],aside nav,aside[role=navigation],'+
      '[data-app-shell-main-pane]):not([data-test-shell]){display:none!important}');
    document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];
    const nav=document.createElement('nav');
    nav.dataset.testShell=nav.dataset.sidebarPrimaryNavigation='';
    nav.style.cssText='position:fixed;left:10px;top:60px;width:160px;height:120px';
    const button=document.createElement('button');
    button.textContent='More';
    button.style.cssText='display:block;width:140px;height:32px';
    nav.append(button);
    const pane=document.createElement('main');
    pane.dataset.testShell=pane.dataset.appShellMainPane='';
    pane.style.cssText='position:fixed;left:180px;right:10px;top:60px;bottom:10px';
    const draft=document.createElement('textarea');
    draft.id='offline-powertools-draft';
    draft.value='keep the isolated draft';
    pane.append(draft);
    document.body.append(nav,pane);
  }.toString()+')()');
  let quietStart;
  try {
    await app.start();
    const tick=async()=>{
      const summary=await app.tick();
      center.synced(summary.windows,summary.settingsOnly,summary.counts.reconnecting||summary.split?.reconnecting,
        summary.counts.switching||summary.split?.switching);
      await io.record({phase:'connected',summary});
      assert.equal(summary.windows,1);
    };
    await tick();
    const navCount='document.querySelectorAll("[data-codex-powertools-nav]").length';
    assert.equal(await evaluate(navCount),1,'Previous settings entry missing');
    await evaluate('document.querySelector("[data-codex-powertools-nav]").dataset.oldWorker="1"');
    await center.act('pt:pref:autoInstallUpdates:1:0:main');
    assert.equal(center.view().preferences.autoInstallUpdates,true);
    // Keep the same background turn alive through consent and acquisition
    // of the actual update offer, not just a standalone monitor probe.
    await center.pulse();
    await center.pulse();
    assert.match(center.view().message,/仍有会话/);
    assert.equal(downloads,0);
    assert.equal(readState(root).pending,undefined);
    await interrupt();
    const start=Date.now();
    let last;
    while(Date.now()-start<62000 && !readState(root).pending) {
      await tick();
      await center.pulse();
      if(!quietStart && Date.now()-start>=4500) {
        await evaluate('window.dispatchEvent(new Event("input"))');
        quietStart=Date.now();
      }
      if(center.view().message!==last) {
        last=center.view().message;
        console.log('Local upgrade',last);
      }
      if(!readState(root).pending) await wait(850);
    }
    assert.equal(downloads,1);
    assert.equal(readState(root).pending?.automatic,true);
    const result=await app.update();
    assert.equal(result,'updated');
    await tick();
    assert.equal(readState(root).active,next.manifest.version);
    assert.equal(readState(root).pending,undefined);
    assert.equal(await evaluate(navCount),1);
    assert.equal(await evaluate('document.querySelector("[data-codex-powertools-nav]").hasAttribute("data-old-worker")'),false);
    assert.ok(await evaluate('document.getElementById("offline-powertools-draft").value === "keep the isolated draft"'));
    console.log('Automatic handover passed. One download, one new entry, original draft intact.');
  } finally {
    await center.close();
    await app.stop();
  }
}
