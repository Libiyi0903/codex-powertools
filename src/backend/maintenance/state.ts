import { existsSync, readFileSync, lstatSync, renameSync } from 'node:fs';
import { mkdir, writeFile, rename, readFile, unlink, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { watchBranch } from './watch-branch.ts';
import { releases } from './local-release-store.ts';
import type { Channel } from '../../contracts/maintenance.ts';
import { compareVersions, identify, isVersion, validateManifest, type Manifest } from './feed.ts';
import { verifyFiles, unpack, inventory, extractFresh } from './archive.ts';

export type Installed = { info: Manifest; files: Record<string,string> };
export type Transition = { id: string; target: string; run: string; until: number; branch?:string; automatic?:true };
export type State = {
  epoch: number; channel: Channel; active: string;
  // The user menu points to an immutable Ubuntu snapshot. Keep writable
  // packages and preferences in the launcher's private state tree.
  ubuntu?: {host:string; paired:boolean; version:string};
  packages: Record<string,Installed>; pending?: Transition;
  components: ('cli'|'desktop')[]; managed?: boolean; previous?: string;
  failure?: string;
};
export const folder = (root: string) => join(root,'.runtime','powertools');
export const stateFile = (root: string) => join(folder(root),'state.json');
export function directory(root: string, key: string) {
  if (key === 'source') return root;
  if (!isVersion(key)) throw new Error('版本目录无效');
  return join(folder(root),'versions',key);
}
export function readState(root: string): State {
  const path = stateFile(root);
  if (!existsSync(path)) return { epoch:0, active:'source', channel:'main', packages:{}, components:['desktop','cli'] };
  const s: State = JSON.parse(readFileSync(path,'utf8'));
  if (!Number.isSafeInteger(s.epoch) || s.epoch<0 || !['dev','main'].includes(s.channel) ||
      !Array.isArray(s.components) || !s.components.length || s.components.some(v=>!['desktop','cli'].includes(v)) ||
      !s.packages || typeof s.packages !== 'object') throw new Error('安装状态损坏');
  if (s.ubuntu !== undefined && (!s.ubuntu || !/^[a-f0-9]{64}$/.test(s.ubuntu.host) ||
      typeof s.ubuntu.paired !== 'boolean' || !isVersion(s.ubuntu.version) || s.managed ||
      s.components.length !== 1 || s.components[0] !== 'desktop')) throw new Error('Ubuntu 安装记录不完整');
  for (const [v,item] of Object.entries(s.packages)) {
    if (!isVersion(v) || validateManifest(item.info,s.ubuntu?'linux':'win32').version!==v || !item.files?.['scripts/codex-pt.ts']) {
      throw new Error('安装记录不完整');
    }
  }
  for (const version of [s.active, ...(s.pending?[s.pending.target]:[]), ...(s.previous?[s.previous]:[])]) {
    if (version==='source' ? s.managed : !isVersion(version)||!Object.hasOwn(s.packages,version)) throw new Error('未识别的运行版本');
  }
  return s;
}
export async function atomic(path:string, value:string, beforeRename?:()=>void) {
  await mkdir(join(path,'..'),{recursive:true});
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(tmp,value,{flag:'wx',mode:0o600});
    // Avoid another asynchronous gap after checking a live desktop worker.
    if (beforeRename) {
      beforeRename();
      renameSync(tmp,path);
    } else await rename(tmp,path);
  } finally { await unlink(tmp).catch(()=>{}); }
}
export async function locked<T>(root:string, work:(s:State)=>Promise<T>, beforeRename?:()=>void) {
  const dir=folder(root), lock=join(dir,'install.lock');
  await mkdir(dir,{recursive:true});
  if (!lstatSync(dir).isDirectory()) throw new Error('安装目录无效');
  let conflicts=0;
  for(let i=0;;i++){
    try { await mkdir(lock); break; }
    catch(error) {
      const code=(error as NodeJS.ErrnoException).code;
      // On Windows mkdir can race the previous owner's rmdir while the
      // directory is delete-pending. Always reacquire it before any write.
      if (process.platform==='win32' && (code==='EPERM'||code==='EACCES') && conflicts<3 && i<40) {
        await wait(20 * ++conflicts);
        continue;
      }
      if (code!=='EEXIST') throw error;
      // A killed installer leaves a PID. Never steal a lock from a live process.
      if (i===3) {
        try {
          const owner=Number(await readFile(join(lock,'pid'),'utf8'));
          if (Number.isSafeInteger(owner)&&owner>0) {
            try { process.kill(owner,0); }
            catch(e) {
              if ((e as NodeJS.ErrnoException).code==='ESRCH') {
                const stale=lock+'.'+randomUUID();
                await rename(lock,stale);
                await unlink(join(stale,'pid')); await rmdir(stale);
                continue;
              }
            }
          }
        } catch { /* Retry while a different owner completes the exchange. */ }
      }
      if (i>=40) throw new Error('已有安装操作，请稍后再试');
      await wait(50);
    }
  }
  try {
    await writeFile(join(lock,'pid'),String(process.pid),{flag:'wx'});
    const state=readState(root);
    const original=JSON.stringify(state);
    const result=await work(state);
    if (JSON.stringify(state)!==original) {
      state.epoch++;
      await atomic(stateFile(root),JSON.stringify(state),beforeRename);
    }
    return result;
  } finally {
    await unlink(join(lock,'pid')).catch(()=>{});
    await rmdir(lock).catch(()=>{});
  }
}

export function baseVersion(root:string) {
  try {
    const v=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
    if (isVersion(v)) return v;
  } catch { /* development checkout */ }
  return '0.0.0';
}
export function newest(s:State, channel=s.channel) {
  return Object.keys(s.packages).filter(v=>channel==='dev'||s.packages[v]?.info.channel==='main')
    .sort(compareVersions).at(-1);
}
export async function verifiedRoot(root:string,s:State,key=s.active) {
  const dir=directory(root,key);
  if (key!=='source') {
    const entry=s.packages[key];
    if (!entry || !lstatSync(join(folder(root),'versions')).isDirectory()) throw new Error('安装版本不存在');
    await verifyFiles(dir,entry.files,s.ubuntu?'linux':'win32');
  }
  return dir;
}
// The guardian can outlive its plugin service. It still owns a live desktop
// pipe, but cannot accept an update or finish a pending transition.
const servicePhases = ['starting','connected','paused'];
const desktopPhases = [...servicePhases,'protected','stopped'];
function desktopRun(root:string, phases:string[]):string|undefined {
  try {
    const state=JSON.parse(readFileSync(join(root,'.runtime','desktop-host','state.json'),'utf8'));
    if (typeof state.run==='string' && state.run && phases.includes(state.phase) &&
      Math.abs(Date.now()-state.heartbeat)<45000) return state.run;
  }catch{/* No live desktop. */}
}
export function connectedRun(root:string) {
  return desktopRun(root,servicePhases);
}
export function desktopInUse(root:string) {
  return !!desktopRun(root,desktopPhases);
}
export async function stage(root:string, s:State, m:Manifest, bytes:Buffer) {
  const prior=s.packages[m.version];
  const dest=directory(root,m.version);
  if(prior) {
    if (identify(prior.info)!==identify(m)) throw new Error('相同版本的发行清单发生冲突');
    await verifiedRoot(root,s,m.version);
    return;
  }
  const platform=s.ubuntu?'linux':'win32';
  const files=unpack(bytes,m,platform);
  const container=join(folder(root),'versions');
  await mkdir(container,{recursive:true});
  if (!lstatSync(container).isDirectory()) throw new Error('版本目录无效');
  const temp=join(container,'.stage-'+randomUUID());
  const hashes=inventory(files);
  try{
    await extractFresh(temp,files);
    await verifyFiles(temp,hashes,platform);
    const builds=releases(temp);
    await builds.publish(await builds.fingerprint());
    if(existsSync(dest)){
      // Recovery after a crash between directory rename and state exchange.
      await verifyFiles(dest,hashes,platform);
      const store=releases(dest);
      if (!(await store.initial(true)).request?.startsWith(await store.fingerprint())) throw new Error('目录与目标版本不符');
    } else await rename(temp,dest);
    s.packages[m.version]={ info:m, files:hashes };
  }finally{await rm(temp,{recursive:true,force:true});}
}
export function begin(root:string,s:State,target:string, run=connectedRun(root)) {
  if (s.pending || target===s.active) throw new Error('版本已在使用或正在切换');
  const branch=target==='source'?(s.ubuntu?.host??watchBranch(root)):null;
  if (target==='source' && (s.managed||!branch)) throw new Error('请先回到受信任的 biyi 工作树');
  if (target!=='source'&&!s.packages[target]) throw new Error('未找到目标版本');
  delete s.failure;
  if (run&&s.components.includes('desktop')) {
    s.pending={target,run,id:randomUUID(),until:Date.now()+120000,branch:branch??undefined};
  }else{
    if (s.components.includes('desktop')) s.previous=s.active;
    s.active=target;
  }
}
export function transitionValid(root:string,t:Transition) {
  try{
    const state=readState(root);
    const run=connectedRun(root);
    return state.pending?.id===t.id && state.pending.target===t.target &&
      state.pending.run===t.run && (run===t.run || (!run && !t.automatic)) &&
      state.pending.automatic===t.automatic && state.pending.branch===t.branch && state.pending.until===t.until &&
      t.until>Date.now() && (t.target!=='source'||!!t.branch&&(state.ubuntu?.host??watchBranch(root))===t.branch);
  }catch{return false;}
}
export async function finish(root:string,t:Transition,success:boolean|'restore-failed'|'cancelled',
    verifyAuto?:()=>Promise<void>, ready?:()=>boolean) {
  await locked(root,async s=>{
    if(s.pending?.id!==t.id)throw new Error('切换已失效');
    if(success===true) {
      if(s.pending.automatic){
        if(!verifyAuto)throw new Error('需复查自动更新条件');
        await verifyAuto();
      }
      s.active=t.target;
      delete s.previous;
      delete s.failure;
    } else if (success==='cancelled') delete s.failure;
    else s.failure=success==='restore-failed'
      ? '切换未通过检查，原版本的桌面挂载恢复失败。请核实窗口和设置入口。'
      : '切换未通过检查，已保留原版本。';
    delete s.pending;
  },success===true?()=>{
    if(!transitionValid(root,t) || (ready && !ready()))throw new Error('切换条件已变化');
  }:undefined);
}
