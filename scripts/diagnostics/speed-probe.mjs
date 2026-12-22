// Temporary, single-window experiment. No source edits or persistent watch settings.
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { project, releases } from '../local-release-store.ts';
import { compareDelivery, installSpeedProbe } from './speed-observer.mjs';

const runtime = join(project, '.runtime'), builds = releases();
const bridge = 'adapters/desktop/desktop-page-bridge.ts';
const text = async file => (await readFile(file, 'utf8')).trim();
const json = async file => JSON.parse(await text(file));
const host = () => json(join(runtime, 'desktop-host/state.json'));
const accepted = () => text(join(runtime, 'accepted'));
const ready = () => text(join(runtime, 'ready'));
const folder = key => join(runtime, key);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const thread = process.env.CODEX_THREAD_ID;
const run = process.argv[3] ?? 'speed-' + randomUUID();
const dir = join(project, 'tmp', run);
const digest = s => createHash('sha256').update(run + s).digest('hex');
function check(ok, reason) { if (!ok) throw Error('PROBE_' + reason); }
async function verifyHost(base) {
  const h = await host();
  check(h.phase === 'connected' && Date.now() - h.heartbeat < 12000 && h.summary?.windows === 1 &&
    h.summary.counts?.bound === 1 && h.release === base.slice(0,10), 'NOT_BOUND');
  check(base === await accepted() && base === await ready() && await builds.resolve(base), 'CHANGED');
  return h.run;
}
function replaceOnce(source, from, to) {
  check(source.split(from).length === 2, 'BRIDGE_CHANGED');
  return source.replace(from, () => to);
}
async function compare(dir1, dir2, path = '') {
  const names = (await readdir(join(dir1, path))).sort();
  check(names.join('/') === (await readdir(join(dir2, path))).sort().join('/'), 'FILE_LIST');
  for (const name of names) {
    const rel = path ? path + '/' + name : name, one = join(dir1,rel), two = join(dir2,rel);
    if ((await lstat(one)).isDirectory()) await compare(dir1, dir2, rel);
    else check((await readFile(one)).equals(await readFile(two)) === (rel !== bridge), 'PAYLOAD');
  }
}
async function prepare() {
  const base = await accepted();
  const owner = await verifyHost(base);
  const initialHash = await builds.fingerprint();
  await mkdir(join(project,'tmp'), {recursive:true});
  check(await realpath(join(project,'tmp')) === join(project,'tmp'), 'PATH');
  await mkdir(dir);
  const src = join(dir,'src');
  await cp(folder(base), src, {recursive:true});
  const until = Date.now() + 12 * 60_000;
  const config = { run, until, key:'__ptSpeed' + randomUUID().replaceAll('-',''), target:digest(thread),
    observe: installSpeedProbe.toString() };
  const hook = (await text(new URL('speed-bridge.ts.in', import.meta.url))).replace('CONFIG_HERE', () => JSON.stringify(config));
  const file = join(src,bridge);
  let code = await readFile(file,'utf8');
  code = replaceOnce(code, 'let disposed = false, listening = false;', 'const probe = speedProbe(evaluate); let disposed = false, listening = false;');
  code = replaceOnce(code, 'return cache && !disposed', 'if (!disposed) void probe.tick(reading).catch(() => {});\n            return cache && !disposed');
  code = replaceOnce(code, "present: next => evaluate<RenderResult>", "present: next => { probe.present(next); return evaluate<RenderResult>");
  code = replaceOnce(code, "JSON.stringify(next) + ')'),", "JSON.stringify(next) + ')'); },");
  code = replaceOnce(code, 'disposed = true;', 'disposed = true; await probe.stop().catch(() => {});');
  await writeFile(file,code+'\n'+hook+'\n');
  const ts = await json(join(project,'tsconfig.json'));
  await writeFile(join(dir,'tsconfig.json'), JSON.stringify({...ts,include:['src/**/*.ts']}));
  const checkTypes = spawnSync(process.execPath,[join(project,'node_modules/typescript/bin/tsc'),'-p',dir,'--noEmit'],
    { cwd:project, windowsHide:true, encoding:'utf8' });
  if (checkTypes.status !== 0) console.log(checkTypes.stdout?.slice(0,1300));
  check(checkTypes.status === 0,'TYPES');
  const stage = releases(dir);
  const key = await stage.publish(await stage.fingerprint());
  await compare(folder(base), join(dir,'.runtime',key));
  check(await stage.resolve(key),'STAGE');
  await writeFile(join(dir,'run.json'), JSON.stringify({base,key,until,initialHash,owner:digest(owner),target:digest(thread)}),{flag:'wx'});
  console.log({run,changed:bridge,base:base.slice(0,10),verified:true});
}
async function swap(before, next) {
  check(await builds.resolve(next),'INVALID');
  const temp = join(runtime,randomUUID()+'.tmp');
  await writeFile(temp,next,{flag:'wx'});
  try {
    check(await ready() === before,'NEWER_RELEASE');
    await rename(temp,join(runtime,'ready'));
  } finally { await unlink(temp).catch(()=>{}); }
}
async function restore(meta) {
  if (await ready() === meta.key) await swap(meta.key,meta.base);
  for (let i=0;i<45;i++) {
    const h = await host();
    if (await accepted() !== meta.key && h.release === (await accepted()).slice(0,10) && await ready() === await accepted() &&
        h.phase==='connected' && digest(h.run)===meta.owner && Date.now()-h.heartbeat<12000) {
      console.log({restored:await accepted()===meta.base,release:h.release,phase:h.phase,update:h.update,
        detached:await text(join(dir,'detached')).then(x=>x==='ok',()=>false),bound:h.summary?.counts?.bound,
        readings:h.summary?.readings});
      return;
    }
    await pause(300);
  }
  throw Error('PROBE_RESTORE_PENDING');
}
// A standalone watchdog can restore the accepted build if the terminal running
// the experiment exits. It may act only while this exact probe is still ready.
async function guard(meta) {
  check(meta.until <= Date.now()+13*60000,'EXPIRED');
  const pid=Number(process.argv[4]);
  check(Number.isSafeInteger(pid)&&pid>0,'OWNER');
  const deadline=Date.now()+12000;
  while(await ready()!==meta.key && Date.now()<deadline) await pause(300);
  while(await ready()===meta.key){
    let running=true;
    try {process.kill(pid,0);} catch {running=false;}
    if (!running || Date.now()>meta.until+4000) {await restore(meta);return;}
    await pause(1200);
  }
}
async function start(meta) {
  const {base,key,until,owner} = meta;
  check(until-Date.now() > 60000 && until-Date.now() < 13*60_000, 'EXPIRED');
  const stage = releases(dir);
  check(await stage.resolve(key),'INVALID');
  await compare(folder(base),join(dir,'.runtime',key));
  check(!await lstat(folder(key)).then(()=>true,()=>false),'STAGE_EXISTS');
  await cp(join(dir,'.runtime',key),folder(key),{recursive:true,force:false,errorOnExist:true});
  check(digest(await verifyHost(base))===owner,'HOST_CHANGED');
  check((await builds.fingerprint()) === meta.initialHash,'SOURCE_CHANGED');
  const fallback=spawn(process.execPath,[process.argv[1],'guard',run,String(process.pid)],
    {cwd:project,windowsHide:true,detached:true,stdio:'ignore'});
  await new Promise((done,fail)=>{fallback.once('spawn',done);fallback.once('error',fail);});
  fallback.unref();
  await swap(base,key);
  try {
    let active = false;
    while (Date.now()<until && await ready()===key) {
      const h=await host();
      if(digest(h.run)!==owner || h.phase!=='connected' || Date.now()-h.heartbeat>15000 ||
        h.summary?.windows!==1 || (active && await lstat(join(dir,'detached')).then(()=>true,()=>false))) break;
      if(!active && await accepted()===key && h.release===key.slice(0,10)){
        active=true; console.log({observing:key.slice(0,10),bound:h.summary?.counts?.bound});
      }
      if (await lstat(join(dir,'stop')).then(()=>true,()=>false)) break;
      await pause(700);
    }
  } finally { await restore(meta); }
}
// Watch delivery of complete lines only. Never follow a different file on rotation.
// Date.now is shared with the renderer. performance.timeOrigin is process-specific on Windows.
async function followFile(meta) {
  const {resolveThread}=await import(pathToFileURL(join(folder(meta.base),'adapters/local-session/thread-index.ts')).href);
  const {workspace:w}=await resolveThread(thread);
  check(w && resolve(w.cwd)===resolve(project),'INDEX');
  const file=await open(w.rollout,'r');
  const first=await file.stat();
  const { watch }=await import('node:fs');
  const rows=[], buffer=Buffer.alloc(256*1024);
  let offset=first.size, busy=false, changed=false, tail=Buffer.alloc(0), ended=false;
  async function poll() {
    if(busy || ended){changed=true;return;}
    busy=true;
    try {
      do {
        changed=false;
        const state=await file.stat();
        check(state.size >= offset && state.size-offset < 8*1024*1024, 'FILE_CHANGED');
        while(offset < state.size) {
          const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,state.size-offset),offset);
          const seen=Date.now();
          check(bytesRead>0,'TRUNCATED');
          const bytes=Buffer.concat([tail,buffer.subarray(0,bytesRead)]);
          offset+=bytesRead;
          let a=0;
          for(let end=bytes.indexOf(10);end>=0;end=bytes.indexOf(10,a)) {
            const line=bytes.subarray(a,end);
            a=end+1;
            if(!line.includes('"item_completed"') || !line.includes('"AgentMessage"'))continue;
            let row;
            try{row=JSON.parse(line.toString('utf8'));}catch{continue;}
            const p=row.payload;
            if(row.type!=='event_msg'||p?.type!=='item_completed'||p.thread_id!==thread||
               p.item?.type!=='AgentMessage'||!p.item.id||!p.turn_id)continue;
            const scope=await json(join(dir,'sample.json')).catch(()=>null);
            if (!scope?.turn || scope.turn!==digest(p.turn_id))continue;
            rows.push({item:digest(p.item.id),seen,stamp:Date.parse(row.timestamp)});
            await writeFile(join(dir,'seen.json'),JSON.stringify(rows));
          }
          tail=Buffer.from(bytes.subarray(a));
          check(tail.length<2*1024*1024,'LARGE_LINE');
        }
      } while(changed && !ended);
    } finally {busy=false;}
  }
  const watcher=watch(w.rollout,kind=>{
    if(kind==='rename') ended=true;
    else void poll().catch(()=>{ended=true;});
  });
  watcher.on('error',()=>{ended=true;});
  console.log('Listening for local message completions');
  try {
    while(!ended && Date.now()<meta.until && rows.length<32 && await ready()===meta.key &&
        !await lstat(join(dir,'stop')).then(()=>true,()=>false) &&
        !await lstat(join(dir,'detached')).then(()=>true,()=>false)){
      if((await host()).summary?.windows!==1)break;
      await pause(300);
    }
  } finally {
    ended=true;watcher.close();
    while(busy)await pause(20);
    await file.close();
  }
  console.log({fileObserverStopped:true,observed:rows.length});
}
async function read(meta) {
  const data=await json(join(dir,'sample.json')).catch(()=>null);
  const h=await host();
  console.log({state:data?.state??'pending',active:h.release===meta.key.slice(0,10),phase:h.phase,
    visible:data?.visible,stats:data?.stats,currentSpeed:data?.panel?.speed,remaining:Math.round((meta.until-Date.now())/1000)});
  if(!data?.turn) return;
  const module = file => import(pathToFileURL(join(folder(meta.base),file)).href);
  const {resolveThread} = await module('adapters/local-session/thread-index.ts');
  const {MetricAccumulator} = await module('backend/metrics/metrics-model.ts');
  const {workspace:w} = await resolveThread(thread);
  check(w && resolve(w.cwd)===resolve(project),'INDEX');
  check(!w.history?.length,'INHERITED_HISTORY');
  const seen=await json(join(dir,'seen.json')).catch(()=>[]);
  const acc = new MetricAccumulator(thread), samples=[];
  const f=await open(w.rollout,'r');
  try {
    let current=false,verified=false;
    const items=new Set();
    for await (const line of f.readLines({end:(await f.stat()).size-1,autoClose:false})) {
      let row;
      try { row=JSON.parse(line); } catch { acc.skipped(); continue; }
      const p=row.payload;
      if (!verified || row.type==='session_meta') {
        check(row.type==='session_meta' && p.id===thread,'HEADER');
        verified=true;
      }
      if (!p || p.thread_id && p.thread_id!==thread) continue;
      acc.add(row);
      if(row.type!=='event_msg') continue;
      if(p.type==='task_started')current=digest(p.turn_id)===data.turn;
      if(!current || p.type!=='item_completed'||p.item?.type!=='AgentMessage'||digest(p.turn_id)!==data.turn)continue;
      if(!p.item.id || !Number.isSafeInteger(p.started_at_ms) || !Number.isSafeInteger(p.completed_at_ms) ||
         !Number.isSafeInteger(p.content_token_count) || p.content_token_count<=0 ||
         p.completed_at_ms<=p.started_at_ms || p.completed_at_ms<data.epoch || p.completed_at_ms>meta.until)continue;
      if (items.has(p.item.id)) continue;
      items.add(p.item.id);
      const {speed}=acc.snapshot();
      const count=p.content_token_count,ms=p.completed_at_ms-p.started_at_ms;
      const item=digest(p.item.id);
      const hit=data.events.find(x=>x.item===item);
      const ui=data.dom.find(x=>x.item===item);
      if (!hit && !ui && !seen.some(x=>x.item===item)) continue;
      const disk=seen.find(x=>x.item===item);
      const metrics=compareDelivery({count,start:p.started_at_ms,end:p.completed_at_ms,event:hit,disk});
      const panel=data.presentations?.find(x=>x.output===count&&x.duration===ms&&x.at>=p.completed_at_ms);
      samples.push({...metrics,median:speed==null?null:+speed.toFixed(1),match:!!hit,uiMatch:!!ui,
        panel:panel?.speed!=null?+panel.speed.toFixed(1):null,panelLag:panel?panel.at-p.completed_at_ms:null});
    }
  } finally { await f.close(); }
  const safe = row => Object.fromEntries(Object.entries(row).filter(([k])=>!['wall','opened','received','nativeStart','nativeEnd'].includes(k)).filter(([,v])=>typeof v==='number'||typeof v==='boolean'));
  console.log(JSON.stringify({samples,events:data.events.map(safe),dom:data.dom.map(safe)}));
}
try {
  const action = process.argv[2];
  check(uuid.test(thread) && run.startsWith('speed-') && uuid.test(run.slice(6)),'SCOPE');
  if(action==='prepare' && !process.argv[3]) await prepare();
  else {
    check(await realpath(dir)===dir,'PATH');
    const meta=await json(join(dir,'run.json'));
    check(meta.target===digest(thread) && await builds.resolve(meta.base),'TARGET');
    if(action==='start')await start(meta);
    else if(action==='guard')await guard(meta);
    else if(action==='observe')await followFile(meta);
    else if(action==='read')await read(meta);
    else if(action==='stop')await writeFile(join(dir,'stop'),'1');
    else if(action==='restore') { check(digest((await host()).run)===meta.owner,'HOST_CHANGED'); await restore(meta); }
    else throw Error('PROBE_UNKNOWN_COMMAND');
  }
} catch (error) {
  console.error(/^PROBE_[A-Z_]+$/.test(error.message)?error.message:'PROBE_IO_ERROR',error.code??'',error.syscall??'');
  process.exitCode=1;
}
