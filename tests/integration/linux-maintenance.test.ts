import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { linuxMaintenance, ubuntuVersion } from '../../scripts/launchers/linux-maintenance.ts';
import { linuxSession } from '../../scripts/launchers/linux-session.ts';
import type { DesktopPipe } from '../../scripts/desktop-pipe.ts';
import { buildLinuxPackage } from '../../scripts/release/package.ts';
import { directory, readState } from '../../src/backend/maintenance/state.ts';
import { UpdateError } from '../../src/backend/maintenance/feed.ts';

const initial={hash:'base',entry:new URL('../../src/bootstrap/desktop-plugin-worker.ts',import.meta.url)};
const source=async()=>initial;
const version='0.6.1';
const url='app://-/index.html';
let sample:ReturnType<typeof buildLinuxPackage>|undefined;
async function fixture(t:TestContext,paired=false) {
  const state=await mkdtemp(join(tmpdir(),'pt-maintenance-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const {manifest:base,archive}=await (sample??=buildLinuxPackage(process.cwd(),version,'f'.repeat(40)));
  const manifest={...base};
  manifest.compatibility={codexMin:'26.1218.51550.0',codexMax:'26.1218.51550.0',
    hostProtocolMin:1,hostProtocolMax:1,hotUpdate:true};
  const log:string[]=[], requests:string[]=[];
  const behavior={unpublished:false,corrupt:false,busy:false};
  const abort=new AbortController();
  const pipe:DesktopPipe={
    signal:abort.signal, close:()=>abort.abort(),
    async rpc<T>(method:string,params:Record<string,unknown>={}) {
      switch(method) {
        case 'Browser.getVersion':return {protocolVersion:'1.3'} as T;
        case 'SystemInfo.getProcessInfo':return {processInfo:[{type:'browser',id:71}]} as T;
        case 'Target.getTargets':return {targetInfos:[{type:'page',targetId:'one',url}]} as T;
        case 'Target.attachToTarget':return {sessionId:'session'} as T;
        case 'Page.getFrameTree':return {frameTree:{frame:{id:'frame',loaderId:'loader',url}}} as T;
        case 'Runtime.evaluate':return {result:{objectId:'observer'}} as T;
        case 'Runtime.callFunctionOn':return {result:{value:String(params.functionDeclaration).includes('this.sample(')?
          {state:behavior.busy?'busy':'idle',generation:1}:true}} as T;
        case 'Target.detachFromTarget':case 'Runtime.releaseObject':return {} as T;
        default:throw Error('unexpected RPC');
      }
    },
  };
  const install={state,host:'a'.repeat(64),paired,version:'0.6.0',clientVersion:'26.1218.51550',
    async transport(address:string) {
      requests.push(address);
      if (behavior.unpublished) throw new UpdateError('unpublished','尚无 Ubuntu 发行包');
      assert.match(address,/powertools-linux-x64\.(json|zip)$/);
      if (address.endsWith('.json')) return Buffer.from(JSON.stringify(manifest));
      return behavior.corrupt?Buffer.from('wrong'):archive;
    }};
  const open=async()=>{
    const app=await linuxMaintenance(pipe,install,x=>log.push(x));
    t.after(()=>app.close());
    return app;
  };
  return {log,pipe,requests,behavior,install,open};
}

test('Ubuntu settings persist a channel and preferences, distinguish a missing Linux asset and ignore stale confirmation',async t=>{
  const {open,log,behavior}=await fixture(t);
  const {center}=await open();
  assert.equal(center.view().ubuntu,'standalone');
  assert.deepEqual(center.view().components,['desktop']);
  assert.equal(ubuntuVersion('26.1218.51550'),'26.1218.51550.0');
  assert.equal(ubuntuVersion('26.1218.51550-1'),'26.1218.51550.1');
  assert.equal(ubuntuVersion('26.1218.51550.9-1'),undefined);
  await center.act('pt:check');
  const token=center.view().available!.token;
  await center.act(`pt:later:${version}`);
  assert.ok(center.view().deferred);
  await center.act('pt:channel:dev');
  await assert.rejects(center.confirm(token));
  await center.act('pt:channel:main');
  behavior.unpublished=true;
  await center.act('pt:check');
  assert.deepEqual(log,['ready','check','checked','channel-dev','channel-main','check','no-release']);
  assert.match(center.view().message!,/Ubuntu/);
  await center.act('pt:pref:autoCheckUpdates:0:2');
  await center.act('pt:pref:enabled:0:3');
  await center.close();
  const again=await open();
  assert.equal(again.center.view().preferences?.enabled,false);
  assert.equal(again.center.view().preferences?.autoCheckUpdates,false);
  await again.center.act('pt:pref:enabled:1:4');
  assert.equal(again.center.view().preferences?.enabled,true);
});

test('Linux package selection survives a new host, validates disk and can return to the paired worker',async t=>{
  const {open,behavior,requests}=await fixture(t,true);
  const app=await open(), c=app.center;
  assert.match(c.view().autoInstallBlocked!,/双端/);
  await c.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(c.view().preferences?.autoInstallUpdates,false);
  behavior.corrupt=true;
  await c.check();
  await assert.rejects(c.confirm(c.view().available!.token));
  assert.equal(app.pending,undefined);
  assert.equal(app.source,true);
  behavior.corrupt=false;
  await c.check();
  await c.confirm(c.view().available!.token);
  const next=await app.candidate(source);
  assert.ok(next && next.valid());
  assert.equal(c.view().phase,'pending');
  await next.accept();
  assert.equal(c.view().activeVersion,version);
  assert.equal(c.view().ubuntu,'paired');
  await app.close();
  const again=await open();
  assert.equal((await again.initial(initial)).hash,next.hash);
  const before=requests.length;
  await again.center.confirm(again.center.view().alternate!.token);
  const back=await again.candidate(source);
  assert.equal(back?.entry,initial.entry);
  await back!.accept();
  assert.equal(again.source,true);
  assert.equal(before,requests.length);
  await again.center.confirm(again.center.view().alternate!.token);
  await (await again.candidate(source))!.accept();
  await writeFile(join(directory(c.root,version),'scripts/codex-pt.ts'),'changed');
  assert.equal(await again.initial(initial),initial);
  assert.equal(again.source,true);
  assert.match(again.center.view().message!,/恢复/);
});

test('standalone idle updates require consent and 30 continuous idle seconds and stop when the channel changes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {open,behavior}=await fixture(t);
  const app=await open(), c=app.center;
  const tick=async()=>{
    await app.tick({windows:1,counts:{'no-thread':1}},new Set(['one']));
    await c.pulse();
  };
  await tick();
  assert.ok(c.view().available);
  assert.equal(c.view().autoInstallBlocked,undefined);
  await c.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(c.view().preferences?.autoInstallUpdates,true);
  await tick();
  behavior.busy=true;
  await tick();
  behavior.busy=false;
  for(let i=0;i<=30;i++){
    t.mock.timers.tick(1000);
    await tick();
    if(i<30) assert.equal(app.pending,undefined);
  }
  assert.ok(app.pending?.automatic);
  const release=await app.candidate(source);
  assert.ok(release && release.valid());
  await release.verify();
  await release.accept();
  assert.equal(c.view().activeVersion,version);
  await c.confirm(c.view().alternate!.token);
  await (await app.candidate(source))!.accept();
  assert.ok(app.source);
  assert.equal(c.view().preferences?.autoInstallUpdates,false);
  await c.act('pt:pref:autoInstallUpdates:1:2:main');
  assert.equal(c.view().preferences?.autoInstallUpdates,true);
  await c.channel('dev');
  assert.equal(c.view().preferences?.autoInstallUpdates,false);
});

for (const broken of [false,true]) test('real Linux supervisor '+(broken?'rolls back a missing mount':'accepts two mounts')+' on the original pipe',async t=>{
  const {pipe,install,log}=await fixture(t);
  let selected=false, probes=0, paused=0;
  const close=setTimeout(pipe.close,10000);
  t.after(()=>clearTimeout(close));
  await linuxSession(pipe,71,()=>{},(_pipe,entry,center)=>{
    assert.ok(center);
    const next=entry?.href!==initial.entry.href;
    return {
      alive:()=>true,async prepare(){},async pause(){if(!next)paused++;},async close(){},
      async tick(receipts){
        if (!selected) {
          selected=true;
          await center.act('pt:check');
          await center.confirm(center.view().available!.token);
        }
        if(next)probes++;
        if(!next || !broken || probes===1)receipts?.add('one');
        return {windows:1,counts:{'no-thread':1}};
      },
    };
  },undefined,event=>{
    if(event.stage!=='maintenance')return;
    log.push(event.code);
    if(event.code==='updated'||event.code==='rolled-back')pipe.close();
  },install);
  assert.equal(paused,1);
  assert.equal(probes,2);
  assert.ok(log.includes(broken?'rolled-back':'updated'));
  assert.equal(readState(join(install.state,'maintenance')).active,broken?'source':version);
});
