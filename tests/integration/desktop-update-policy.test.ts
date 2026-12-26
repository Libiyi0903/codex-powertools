import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { project } from '../../scripts/local-release-store.ts';
import { buildPackage } from '../../scripts/release/package.ts';
import { recover, UpdateCenter } from '../../src/backend/maintenance/center.ts';
import { checkTtl } from '../../src/backend/maintenance/check-cache.ts';
import { directory, finish, folder, locked, readState } from '../../src/backend/maintenance/state.ts';
import { asset, type Transport } from '../../src/backend/maintenance/feed.ts';
import { readPreferences } from '../../src/backend/maintenance/preferences.ts';
import { type ActivitySnapshot } from '../../src/backend/maintenance/idle-update.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const clientVersion='26.1218.6710.0';
const options={clientVersion,run:'isolated'};
const pkg=()=>buildPackage(project,'0.5.1','c'.repeat(40));

test('an explicit source activity check shares one sample and only returns status, time and Dot status',async t=>{
  const root=await tempdir(t);
  await mkdir(join(root,'.git'));
  const reply=Promise.withResolvers<ActivitySnapshot>();
  let created=0, samples=0, closed=0, requests=0;
  const center=new UpdateCenter(root,async()=>{requests++;throw new Error('Unexpected network');},{
    probe:()=>{
      created++;
      return {sample(){samples++;return reply.promise;},close(){closed++;}};
    },
  });
  t.after(()=>center.close());
  const original=center.view();
  assert.deepEqual(original.activityCheck,{state:'ready'});
  assert.equal(created,0);
  const task=center.act('pt:activity');
  assert.deepEqual(center.view().activityCheck,{state:'checking'});
  const duplicate=center.act('pt:activity');
  await center.pulse();
  assert.deepEqual([created,samples,closed,requests],[1,1,0,0]);
  reply.resolve({state:'idle',dot:'busy',generation:4,threadId:'private'} as ActivitySnapshot);
  await Promise.all([task,duplicate]);
  const {activityCheck,...rest}=center.view();
  assert.ok(activityCheck?.at);
  assert.deepEqual(activityCheck,{state:'busy',dot:'busy',at:activityCheck.at});
  assert.deepEqual({...rest,activityCheck:original.activityCheck},original);
  assert.deepEqual([created,samples,closed,requests],[1,1,1,0]);
  assert.equal(existsSync(folder(root)),false,'no state, settings or cache was written');
});

test('source activity checks reject malformed snapshots, timeout and ignore late replies',async t=>{
  const root=await tempdir(t);
  await mkdir(join(root,'.git'));
  t.mock.timers.enable({apis:['setTimeout','Date'],now:10_000});
  let closed=0;
  const late=Promise.withResolvers<ActivitySnapshot>();
  let sample=()=>late.promise;
  const center=new UpdateCenter(root,async()=>assert.fail('No network'),{
    probe:()=>({sample,close(){closed++;}}),
  });
  t.after(()=>center.close());
  const checking=center.act('pt:activity');
  t.mock.timers.tick(3000);
  await checking;
  assert.deepEqual(center.view().activityCheck,{state:'unknown',at:13_000});
  assert.equal(closed,1);
  for(const invalid of [{state:'idle',generation:-1},{state:'idle'},{state:'idle',generation:1,dot:'private'},
      {state:'ready',generation:1},null]) {
    sample=async()=>invalid as ActivitySnapshot;
    await center.act('pt:activity');
    assert.deepEqual(center.view().activityCheck,{state:'unknown',at:13_000});
  }
  sample=async()=>{throw new Error('Private desktop details');};
  await center.act('pt:activity');
  assert.deepEqual(center.view().activityCheck,{state:'unknown',at:13_000});
  sample=async()=>({state:'idle',generation:1,dot:'unknown'});
  await center.act('pt:activity');
  assert.deepEqual(center.view().activityCheck,{state:'unknown',dot:'unknown',at:13_000});
  sample=async()=>({state:'unknown',generation:2,dot:'unknown',dotIssue:'topics'});
  await center.act('pt:activity');
  assert.equal(center.view().activityCheck?.dotReason,'任务列表不完整或未同步');
  sample=async()=>({state:'idle',generation:2});
  await center.act('pt:activity');
  late.resolve({state:'busy',generation:1});
  await Promise.resolve();
  assert.deepEqual(center.view().activityCheck,{state:'idle',at:13_000});
  assert.equal(closed,10);
});

test('a probe is cancelled on window changes, preference changes, disconnect or retirement',async t=>{
  const root=await tempdir(t);
  await mkdir(join(root,'.git'));
  for(const cancel of ['windows','reconnecting','pause','abort','close'] as const){
    const reply=Promise.withResolvers<ActivitySnapshot>();
    const pipe=new AbortController();
    let closed=0;
    const center=new UpdateCenter(root,async()=>assert.fail('No network'),{
      signal:pipe.signal,probe:()=>({sample:()=>reply.promise,close(){closed++;}}),
    });
    center.synced(1);
    const pending=center.act('pt:activity');
    if(cancel==='windows')center.synced(2);
    if(cancel==='reconnecting')center.synced(1,undefined,1);
    if(cancel==='pause')center.paused();
    if(cancel==='abort')pipe.abort();
    if(cancel==='close')await center.close();
    await pending;
    reply.resolve({state:'idle',generation:4});
    await Promise.resolve();
    assert.equal(closed,1);
    assert.equal(center.view().activityCheck?.state,cancel==='pause'||cancel==='windows'?'ready':undefined);
    await center.close();
  }
  let probes=0;
  const center=new UpdateCenter(root,async()=>assert.fail('No network'),{
    probe:()=>{probes++;return{sample:()=>new Promise(()=>{}),close(){}};},
  });
  t.after(()=>center.close());
  const pending=center.act('pt:activity');
  await center.act('pt:pref:autoCheckUpdates:0:0');
  await pending;
  await center.act('pt:activity');
  assert.equal(center.view().activityCheck,undefined);
  await center.act('pt:pref:autoCheckUpdates:1:1');
  await center.act('pt:pref:enabled:0:2');
  await center.act('pt:activity');
  assert.equal(center.view().activityCheck,undefined);
  assert.equal(probes,1);
});

test('activity detection cannot be invoked without a local source or alongside another operation',async t=>{
  const root=await tempdir(t);
  let created=0;
  const reply=Promise.withResolvers<Buffer>();
  const center=new UpdateCenter(root,()=>reply.promise,{probe:()=>{created++;throw new Error('Unexpected probe');}});
  t.after(()=>center.close());
  async function unavailable(){
    assert.equal(center.view().activityCheck,undefined);
    await center.act('pt:activity');
    assert.equal(created,0);
  }
  await unavailable();
  await mkdir(join(root,'.git'));
  const checking=center.check();
  await unavailable();
  const {manifest}=await pkg();
  reply.resolve(Buffer.from(JSON.stringify(manifest)));
  await checking;
  await locked(root,async s=>{
    s.packages[manifest.version]={info:manifest,files:{'scripts/codex-pt.ts':'fixture'}};
    s.pending={id:'waiting',run:'isolated',target:manifest.version,until:Date.now()+5000};
  });
  await unavailable();
  await locked(root,async s=>{delete s.pending;s.active=manifest.version;});
  await unavailable();
});

test('desktop scheduling coalesces across pulses, shares the TTL, and rechecks on a verified client upgrade',async t=>{
  const root=await tempdir(t);
  const {manifest}=await pkg();
  let now=Date.now(),calls=0;
  t.mock.method(Date,'now',()=>now);
  const transport:Transport=async url=>{
    assert.ok(!url.endsWith(asset));
    calls++;
    return Buffer.from(JSON.stringify(manifest));
  };
  const center=new UpdateCenter(root,transport,options);
  assert.deepEqual(center.view().preferences,{enabled:true,revision:0,autoCheckUpdates:true,autoInstallUpdates:false});
  await Promise.all([center.pulse(),center.pulse()]);
  await new UpdateCenter(root,transport,options).pulse();
  now+=checkTtl-1;
  await center.pulse();
  assert.equal(calls,1);
  now+=1;
  await center.pulse();
  assert.equal(calls,2);
  const upgraded=new UpdateCenter(root,transport,{...options,clientVersion:'26.1219.6710.0'});
  await upgraded.pulse();
  assert.equal(calls,3);
  await upgraded.act('pt:pref:autoCheckUpdates:0:0');
  now+=2*checkTtl;
  await upgraded.pulse();
  await new UpdateCenter(root,transport,options).pulse();
  assert.equal(calls,3);
  await upgraded.act('pt:check');
  assert.equal(calls,4);
  assert.ok(upgraded.view().available);
  // A separate CLI check still works even with the desktop preference off.
  now+=checkTtl;
  await new UpdateCenter(root,transport).check('auto');
  assert.equal(calls,5);
});

test('pause invalidates a pending response, rejects stale windows and retains settings until explicit resume',async t=>{
  const root=await tempdir(t),{manifest}=await pkg();
  const reply=Promise.withResolvers<Buffer>();
  let aborted=false;
  const center=new UpdateCenter(root,async(_url,_size,_timeout,signal)=>{
    signal?.addEventListener('abort',()=>{aborted=true});
    return reply.promise;
  },options);
  const pending=center.pulse();
  await center.act('pt:pref:enabled:0:0');
  reply.resolve(Buffer.from(JSON.stringify(manifest)));
  await pending;
  assert.equal(aborted,true);
  assert.equal(center.view().available,undefined);
  assert.equal(center.view().phase,'idle');
  await center.act('pt:pref:enabled:1:0');
  assert.match(center.view().preferenceError!,/变化/);
  await center.act('pt:channel:dev');
  await center.act('pt:pref:autoCheckUpdates:0:1');
  assert.equal(center.view().channel,'main');
  const next=new UpdateCenter(root,undefined,options);
  assert.deepEqual(next.view().preferences,{enabled:false,revision:1,autoCheckUpdates:true,autoInstallUpdates:false});
  next.synced(2,1);
  assert.match(next.view().preferenceError!,/未同步/);
  next.synced(2,2);
  assert.equal(next.view().preferenceError,undefined);
  await next.act('pt:pref:enabled:1:1');
  assert.equal(readPreferences(root).value.enabled,true);
  assert.equal(next.view().preferences!.revision,2);
});

test('corrupt settings start paused and an explicit recovery cannot enroll automatic installs',async t=>{
  const root=await tempdir(t);
  await mkdir(folder(root),{recursive:true});
  await writeFile(join(folder(root),'desktop-preferences.json'),'{"enabled":true,"autoInstallUpdates":true}');
  const center=new UpdateCenter(root,async()=>assert.fail('unexpected check'),options);
  await center.pulse();
  assert.equal(center.view().preferences?.enabled,false);
  assert.match(center.view().preferenceError!,/无法读取/);
  await center.act('pt:pref:enabled:1:0');
  assert.deepEqual(center.view().preferences,{enabled:true,revision:1,autoCheckUpdates:false,autoInstallUpdates:false});
});

async function fixture(t:TestContext) {
  const root=await tempdir(t),{manifest,archive}=await pkg();
  let now=Date.now(),downloads=0;
  t.mock.method(Date,'now',()=>now);
  await locked(root,async s=>{
    s.active='0.5.0';
    s.packages[s.active]={info:{...manifest,version:s.active},files:{'scripts/codex-pt.ts':'stub'}};
  });
  manifest.compatibility={codexMin:clientVersion,codexMax:clientVersion,hostProtocolMin:1,hostProtocolMax:1,hotUpdate:true};
  const status=join(root,'.runtime','desktop-host');
  await mkdir(status);
  const heartbeat=()=>writeFile(join(status,'state.json'),JSON.stringify({run:options.run,phase:'connected',heartbeat:now}));
  await heartbeat();
  const activity:ActivitySnapshot={state:'idle',generation:0};
  const provider={sample:async()=>({...activity}),close(){}};
  let onManifest: (()=>void)|undefined;
  let onDownload: ((signal?:AbortSignal)=>Promise<Buffer>)|undefined;
  const get:Transport=async (url,_size,_time,signal)=>{
    if(!url.endsWith(asset)){
      onManifest?.();
      return Buffer.from(JSON.stringify(manifest));
    }
    downloads++;
    return onDownload?onDownload(signal):archive;
  };
  const pipe=new AbortController();
  const center=new UpdateCenter(root,get,{...options,activity:provider,signal:pipe.signal});
  const grant=async()=>{
    await center.act('pt:pref:autoInstallUpdates:1:0:main');
    assert.equal(center.view().preferences?.autoInstallUpdates,true);
    await center.pulse();
    await center.pulse();
  };
  const advance=async (seconds:number)=>{
    for(let i=0;i<seconds;i++){
      now+=1000;
      if(i%15===0)await heartbeat();
      await center.pulse();
    }
  };
  return {root,manifest,center,grant,advance,get,activity,pipe,provider,downloads:()=>downloads,
    jump:(ms:number)=>{now+=ms;}, onManifest:(fn:typeof onManifest)=>{onManifest=fn;},
    onDownload:(fn:typeof onDownload)=>{onDownload=fn;}};
}

test('unknown coverage, local sources and stale authorizations cannot silently opt in',async t=>{
  const {root,center,get}=await fixture(t);
  const unsupported=new UpdateCenter(root,get,options);
  assert.match(unsupported.view().autoInstallBlocked!,/会话/);
  await unsupported.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(unsupported.view().preferences?.autoInstallUpdates,false);
  await center.act('pt:pref:autoInstallUpdates:1:0:dev');
  assert.equal(center.view().preferences?.autoInstallUpdates,false);
  await center.act('pt:pref:autoInstallUpdates:1:0:main');
  await center.act('pt:pref:autoCheckUpdates:0:1');
  assert.equal(center.view().preferences?.autoInstallUpdates,true);
  const cli=new UpdateCenter(root,get);
  await cli.channel('dev');
  await cli.channel('main');
  assert.equal(center.view().preferences?.autoInstallUpdates,false);
  assert.equal(center.view().preferences?.authorizedChannel,undefined);
  const source=new UpdateCenter(await tempdir(t),get,options);
  assert.match(source.view().autoInstallBlocked!,/biyi/);
  await source.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(source.view().preferences?.autoInstallUpdates,false);
});

test('the authorization probe refuses an incomplete desktop but allows a known busy one without installing',async t=>{
  const {center,activity,downloads}=await fixture(t);
  activity.state='unknown';
  await center.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(center.view().preferences?.autoInstallUpdates,false);
  assert.match(center.view().preferenceError!,/无法核实/);
  activity.state='busy';
  await center.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(center.view().preferences?.autoInstallUpdates,true);
  assert.equal(center.view().preferenceError,undefined);
  assert.equal(downloads(),0);
});

test('authorization cannot start or finish while windows are unsynchronized',async t=>{
  const {center,provider}=await fixture(t);
  center.synced(1,undefined,0,1);
  const optIn='pt:pref:autoInstallUpdates:1:0:main';
  await center.act(optIn);
  assert.equal(center.view().preferences?.autoInstallUpdates,false);
  center.synced(1);
  const before=provider.sample;
  provider.sample=async()=>{ center.synced(0); return before(); };
  await center.act(optIn);
  assert.equal(center.view().preferences?.autoInstallUpdates,false);
});

test('a round trip by CLI invalidates an unanswered same-channel authorization prompt',async t=>{
  const {root,get,center}=await fixture(t);
  assert.equal(center.view().preferences!.revision,0);
  const cli=new UpdateCenter(root,get);
  await cli.channel('dev');
  await cli.channel('main');
  await center.act('pt:pref:autoInstallUpdates:1:0:main');
  assert.equal(center.view().preferences!.autoInstallUpdates,false);
  assert.ok(center.view().preferenceError);
});

test('a Windows delete-pending install lock permits a bounded retry, never an unlocked write', {
  skip:process.platform!=='win32',
},async t=>{
  const {center,root}=await fixture(t);
  const lock=join(folder(root),'install.lock');
  const original=fs.mkdir;
  let attempts=0, permanent=false;
  const mock=t.mock.method(fs,'mkdir',async (path:string,options?:object)=>{
    if(path===lock && (++attempts===1 || permanent)) throw Object.assign(new Error('busy'),{code:'EPERM'});
    return original(path,options);
  });
  syncBuiltinESMExports();
  try {
    await center.act('pt:pref:enabled:0:0');
    assert.equal(center.view().preferences!.enabled,false);
    assert.equal(attempts,2);
    permanent=true;
    attempts=0;
    await center.act('pt:pref:enabled:1:1');
    assert.ok(attempts>1 && attempts<=5);
    assert.match(center.view().preferenceError!,/保存失败/);
    assert.equal(center.view().preferences!.enabled,false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('turning off the desktop aborts its own in-progress manual download and preserves the selection',async t=>{
  const {center,root,onDownload}=await fixture(t);
  const started=Promise.withResolvers<void>();
  onDownload(signal=>new Promise((_,reject)=>{
    signal!.addEventListener('abort',()=>reject(new Error('cancelled')));
    started.resolve();
  }));
  await center.check();
  const downloading=center.act(`pt:confirm:${center.view().available!.token}`);
  await started.promise;
  await center.act('pt:pref:enabled:0:0');
  await downloading;
  assert.equal(center.view().preferences!.enabled,false);
  assert.equal(readState(root).pending,undefined);
  assert.equal(readState(root).active,'0.5.0');
});

test('unattended handover needs 30 uninterrupted seconds, current approval, and a final live proof',async t=>{
  const {center,root,grant,advance,activity,downloads}=await fixture(t);
  await grant();
  await advance(12);
  activity.state='unknown';
  await advance(1);
  assert.match(center.view().message!,/核实/);
  activity.state='busy';
  await advance(1);
  assert.match(center.view().message!,/空闲/);
  activity.state='idle';
  await advance(16);
  activity.generation++;
  await advance(30);
  assert.equal(downloads(),0);
  await advance(1);
  assert.equal(downloads(),1);
  const pending=readState(root).pending!;
  assert.equal(pending.automatic,true);
  assert.equal(readState(root).active,'0.5.0');
  await assert.rejects(finish(root,pending,true));
  assert.ok(center.desktop!.valid(pending));
  await finish(root,pending,true,()=>center.desktop!.verify(pending));
  assert.equal(readState(root).active,'0.5.1');
  assert.equal(readState(root).pending,undefined);
});

test('the sample that can authorize download demands a fresh Dot check',async t=>{
  const {grant,advance,provider,downloads,root}=await fixture(t);
  await grant();
  await advance(29);
  let checked=false;
  provider.sample=async(confirm?:boolean)=>{
    checked=confirm===true;
    return {generation:0,state:checked?'busy':'idle'};
  };
  await advance(1);
  assert.equal(checked,true);
  assert.equal(downloads(),0);
  assert.equal(readState(root).pending,undefined);
});

test('a busy or unknown Dot vetoes a contradictory idle result until 30 fresh seconds pass',async t=>{
  const {grant,advance,activity,downloads}=await fixture(t);
  await grant();
  await advance(29);
  activity.dot='busy';
  await advance(1);
  activity.dot='unknown';
  await advance(2);
  activity.dot='idle';
  await advance(30);
  assert.equal(downloads(),0);
  await advance(1);
  assert.equal(downloads(),1);
});

test('activity during manifest verification prevents even starting the ZIP transfer',async t=>{
  const {root,grant,advance,activity,onManifest,downloads}=await fixture(t);
  await grant();
  onManifest(()=>{activity.generation++;});
  await advance(30);
  assert.equal(downloads(),0);
  assert.equal(readState(root).pending,undefined);
  onManifest(undefined);
  await advance(31);
  assert.equal(downloads(),1);
  assert.ok(readState(root).pending?.automatic);
});

test('a stale or invalid sample cannot authorize a transfer',async t=>{
  const {grant,advance,activity,jump,downloads}=await fixture(t);
  await grant();
  await advance(29);
  jump(6000);
  await advance(29);
  assert.equal(downloads(),0);
  activity.generation=-1;
  await advance(31);
  assert.equal(downloads(),0);
});

test('an interrupted automatic transition is not repeated on host recovery',async t=>{
  const {root,grant,advance,downloads,center,get,provider}=await fixture(t);
  await grant();
  await advance(30);
  assert.ok(readState(root).pending?.automatic);
  await center.close();
  await recover(root,'replacement');
  assert.equal(readState(root).pending,undefined);
  const restarted=new UpdateCenter(root,get,{...options,activity:provider});
  await restarted.pulse();
  await restarted.pulse();
  assert.equal(downloads(),1);
  assert.match(restarted.view().message!,/停止自动重试/);
  assert.match(restarted.view().message!,/上次切换被中断/);
  assert.ok(restarted.view().available);
});

test('an unreadable failure marker never grants permission to retry',async t=>{
  const {center,root,grant,advance,downloads}=await fixture(t);
  await writeFile(join(folder(root),'failed-auto-update'),'incomplete');
  await grant();
  await advance(31);
  assert.equal(downloads(),0);
  assert.match(center.view().message!,/自动重试/);
});

test('activity returning during handover invalidates acceptance and retains the previous release',async t=>{
  const {center,root,grant,advance,activity}=await fixture(t);
  await grant();
  await advance(30);
  const pending=readState(root).pending!;
  activity.generation++;
  await assert.rejects(finish(root,pending,true,()=>center.desktop!.verify(pending)));
  assert.ok(center.desktop!.interrupted(pending));
  await finish(root,pending,false);
  assert.equal(readState(root).active,'0.5.0');
});

test('an in-flight Later click wins over a just-started automatic transfer',async t=>{
  const {center,root,grant,advance,onDownload,downloads}=await fixture(t);
  const started=Promise.withResolvers<void>(),complete=Promise.withResolvers<Buffer>();
  let aborted=false;
  onDownload(async signal=>{
    signal!.addEventListener('abort',()=>{aborted=true;});
    started.resolve();
    return complete.promise;
  });
  await grant();
  const task=advance(30);
  await started.promise;
  await center.act('pt:later:0.5.1');
  complete.resolve(Buffer.from('cancelled'));
  await task;
  assert.ok(aborted);
  assert.equal(center.view().deferred,true);
  assert.equal(readState(root).pending,undefined);
  await advance(60);
  assert.equal(downloads(),1);
  assert.equal(existsSync(join(folder(root),'failed-auto-update')),false);
});

test('activity during staging discards the transition but allows retry after a fresh interval',async t=>{
  const {center,root,manifest,grant,advance,provider,activity,downloads}=await fixture(t);
  const original=provider.sample;
  let resumed=false;
  provider.sample=async()=>{
    if (!resumed && existsSync(directory(root,manifest.version))) {
      activity.generation++;
      resumed=true;
    }
    return original();
  };
  await grant();
  await advance(30);
  assert.equal(resumed,true);
  assert.equal(readState(root).pending,undefined);
  assert.equal(existsSync(join(folder(root),'failed-auto-update')),false);
  await advance(30);
  assert.equal(downloads(),1);
  await advance(1);
  assert.equal(downloads(),2);
  assert.ok(center.desktop!.valid(readState(root).pending!));
});

test('revoking authorization cancels an unattended download without blocking preference writes',async t=>{
  const {center,root,grant,advance,onDownload}=await fixture(t);
  const started=Promise.withResolvers<void>();
  onDownload(signal=>new Promise((_,reject)=>{
    signal!.addEventListener('abort',()=>reject(new Error('cancelled')));
    started.resolve();
  }));
  await grant();
  const task=advance(30);
  await started.promise;
  await center.act('pt:pref:autoInstallUpdates:0:1:main');
  await task;
  assert.equal(center.view().preferences!.autoInstallUpdates,false);
  assert.equal(readState(root).pending,undefined);
  assert.equal(readState(root).active,'0.5.0');
});

for(const interruption of ['no windows','new window','reconnecting','switching','pipe closed','short turn'] as const) {
  test('automatic transfer is cancelled on '+interruption+' despite a fresh heartbeat',async t=>{
    const {center,root,grant,advance,onDownload,activity,pipe,downloads}=await fixture(t);
    const started=Promise.withResolvers<void>();
    center.synced(1);
    onDownload(signal=>new Promise((_,reject)=>{
      signal!.addEventListener('abort',()=>reject(new Error('cancelled')));
      started.resolve();
    }));
    await grant();
    const task=advance(30);
    await started.promise;
    if(interruption==='short turn') activity.generation++;
    else if(interruption==='pipe closed') pipe.abort();
    else if(interruption==='no windows') center.synced(0);
    else if(interruption==='new window') center.synced(2);
    else if(interruption==='switching') center.synced(1,undefined,0,1);
    else center.synced(1,undefined,1);
    center.synced(1);
    await task;
    await advance(29);
    assert.equal(downloads(),1);
    assert.equal(readState(root).pending,undefined);
    assert.equal(readState(root).active,'0.5.0');
  });
}

test('a connection loss withdraws an already staged transition before acceptance',async t=>{
  const {center,root,grant,advance,pipe}=await fixture(t);
  await grant();
  await advance(30);
  const pending=readState(root).pending!;
  assert.ok(center.desktop!.valid(pending));
  pipe.abort();
  assert.ok(!center.desktop!.valid(pending));
  await assert.rejects(finish(root,pending,true,()=>center.desktop!.verify(pending)));
  await finish(root,pending,false);
  assert.equal(readState(root).active,'0.5.0');
});

for(const scenario of ['major','legacy','incompatible','later','corrupt'] as const){
  test('automatic update stays on the active version for '+scenario,async t=>{
    const {center,manifest,root,downloads,onDownload,grant,advance}=await fixture(t);
    if(scenario==='major')manifest.version='1.0.0';
    if(scenario==='legacy')delete manifest.compatibility;
    if(scenario==='incompatible')manifest.compatibility!.codexMin=manifest.compatibility!.codexMax='27.1.1.0';
    if(scenario==='corrupt')onDownload(async()=>Buffer.from('bad'));
    await grant();
    if(scenario==='later')await center.act('pt:later:0.5.1');
    if(scenario==='incompatible'){
      assert.ok(center.view().manualInstallBlocked);
      await assert.rejects(center.confirm(center.view().available!.token));
    }
    await advance(65);
    assert.equal(downloads(),scenario==='corrupt'?1:0);
    if(scenario==='corrupt')assert.match(center.view().message!,/安装包.*校验.*停止自动重试/);
    assert.equal(readState(root).active,'0.5.0');
    assert.equal(readState(root).pending,undefined);
  });
}
