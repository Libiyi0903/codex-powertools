import { join } from 'node:path';
import { dotIssues, isDotIssue, type DotIssue } from './dot-issues.ts';
import { readFileSync } from 'node:fs';
import { deferred } from './check-cache.ts';
import { hotUpdateBlock, isClientVersion } from './compatibility.ts';
import { compareVersions, download, identify, type Manifest, type Transport } from './feed.ts';
import { readPreferences } from './preferences.ts';
import { atomic, begin, folder, locked, readState, stage, type State, type Transition } from './state.ts';

export const desktopProtocol = 1;
export type ActivitySnapshot = {state:'unknown'|'busy'|'idle'; generation:number; dot?:'unknown'|'busy'|'idle'; dotIssue?:DotIssue};
export type ActivityMonitor = {
  // Snapshot covers all desktop windows, loaded threads and input activity.
  // Lazily subscribe on the first sample after close. Never reuse a generation
  // across disconnections, changes of scope or intervening activity.
  sample(confirm?:boolean): Promise<ActivitySnapshot>;
  close(): void;
};
export type DesktopOptions = {
  ubuntu?: {host:string; report:(event:MaintenanceEvent)=>void};
  clientVersion?:string;
  run?:string;
  activity?: ActivityMonitor;
  probe?: () => ActivityMonitor;
  signal?: AbortSignal;
};
export type MaintenanceEvent = 'check'|'checked'|'ready'|'check-failed'|'no-release'|'channel-dev'|'channel-main';

function baseline(s:State) {
  return s.active==='source' && s.ubuntu ? s.ubuntu.version : s.active;
}

const quietMs = 30_000;
const maxSampleGap = 5_000;
type Candidate = {manifest:Manifest; epoch:number; revision:number; key:string};

// This clock has no installation authority. A gap, a generation change or
// any unverified part of the desktop invalidates the previous interval.
export class DesktopQuietPeriod {
  #last=0;
  #since=0;
  #generation?:number;

  get observing(){return this.#generation!==undefined;}
  get elapsed(){return this.observing?this.#last-this.#since:0;}
  reset(){this.#generation=undefined;}
  ready(now:number){
    return this.elapsed>=quietMs && now>=this.#last && now-this.#last<=maxSampleGap;
  }
  observe(sample:ActivitySnapshot|undefined,now:number){
    if(sample?.state!=='idle'||sample.dotIssue!==undefined||(sample.dot!==undefined && sample.dot!=='idle')||
        !Number.isSafeInteger(sample.generation)||sample.generation<0){
      this.reset();
      return;
    }
    if(sample.generation!==this.#generation || now<this.#last || now-this.#last>maxSampleGap){
      this.#generation=sample.generation;
      this.#since=now;
    }
    this.#last=now;
  }
}

function liveRun(root:string,run?:string) {
  try {
    const host=JSON.parse(readFileSync(join(root,'.runtime','desktop-host','state.json'),'utf8'));
    return !!run && host.run===run && host.phase==='connected' && Math.abs(host.heartbeat-Date.now())<45000;
  } catch { return false; }
}

function failed(root:string,key:string) {
  try {
    const saved=readFileSync(join(folder(root),'failed-auto-update'),'utf8');
    return saved===key || !/^[0-9a-f]{64}$/.test(saved);
  }
  catch(error) { return (error as NodeJS.ErrnoException).code!=='ENOENT'; }
}

export async function rememberFailedUpdate(root:string,key:string) {
  await atomic(join(folder(root),'failed-auto-update'),key).catch(()=>{});
}

// The host owns the monitor for the entire handover, including the interval
// between old worker pause and new worker activation. The channel preference
// persists, but a runtime observation never survives restart.
export class IdleInstaller {
  readonly root:string;
  readonly options:DesktopOptions;
  #candidate?:Candidate;
  readonly #quiet=new DesktopQuietPeriod();
  #lastPoll?:number;
  #controller?:AbortController;
  #handover?:string;
  #interrupted?:string;
  #failed?:{key:string;reason?:string};
  message?:string;
  constructor(root:string,options:DesktopOptions) {
    this.root=root;
    this.options=options;
    options.signal?.addEventListener('abort',()=>this.reset(),{once:true});
  }
  get applying(){ return !!this.#controller; }

  reset() {
    if (this.#handover) this.#interrupted=this.#handover;
    this.#controller?.abort();
    if (this.#quiet.observing || this.#candidate) this.options.activity?.close();
    this.#quiet.reset();
    this.#candidate=this.#handover=this.#lastPoll=this.message=undefined;
  }

  blocked(s:State) {
    if (s.active==='source' && !s.ubuntu) return '本地源码沿用 biyi 监听。切换到发行包后才可启用。';
    if (s.active==='source' && s.ubuntu?.paired) return '正在使用双端开发热更新。手动切换到 Ubuntu 发行包后才可启用。';
    if (!isClientVersion(this.options.clientVersion)) return '暂时无法核实 Codex 版本，请在下次完整启动后查看。';
    if (!this.options.activity || !this.options.run) return '当前客户端无法核实所有会话状态，仅支持手动更新。';
  }

  #eligible(s:State,c:Candidate,transition?:Transition) {
    const p=readPreferences(this.root).value;
    return this.#candidate===c && !this.options.signal?.aborted && !this.blocked(s) && p.enabled && p.autoCheckUpdates && p.autoInstallUpdates &&
      p.authorizedChannel===s.channel && p.revision===c.revision && s.components.includes('desktop') &&
      baseline(s).split('.')[0]===c.manifest.version.split('.')[0] && compareVersions(c.manifest.version,baseline(s))>0 &&
      (s.channel==='dev'||c.manifest.channel==='main') && !deferred(this.root,s.channel,c.manifest.version) &&
      liveRun(this.root,this.options.run) && !this.#controller?.signal.aborted &&
      (transition ? s.pending?.automatic===true && this.#handover===transition.id && s.pending.id===transition.id &&
        transition.run===s.pending.run && transition.target===s.pending.target && transition.until===s.pending.until &&
        s.pending.run===this.options.run && s.pending.target===c.manifest.version &&
        s.epoch===c.epoch+1 && identify(s.packages[s.pending.target]!.info)===c.key :
        !s.pending && s.epoch===c.epoch);
  }

  valid(t:Transition) {
    const c=this.#candidate;
    if (!c || t.automatic!==true || t.id!==this.#handover || this.interrupted(t)) return false;
    const now=Date.now();
    if (!this.#quiet.ready(now)) {
      this.#interrupted=t.id;
      return false;
    }
    return t.until>now && this.#eligible(readState(this.root),c,t);
  }
  interrupted(t:Transition) {
    return this.#interrupted===t.id;
  }
  async verify(t:Transition) {
    const c=this.#candidate;
    if (!c || !this.valid(t)) throw new Error('自动更新已中止');
    if (!await this.#idle(c)) this.#interrupted=t.id;
    if (!this.valid(t)) throw new Error('自动更新已中止');
  }

  async #sample(activity=this.options.activity) {
    let timer: NodeJS.Timeout|undefined;
    const timeout=new Promise<undefined>(resolve=>{ timer=setTimeout(()=>resolve(undefined),2000); });
    // Force a fresh read of non-live task lists on any sample that could
    // complete the interval and at every download and handover checkpoint.
    const confirm=this.#quiet.elapsed>=quietMs-maxSampleGap;
    return Promise.race([Promise.resolve().then(()=>activity!.sample(confirm)),timeout])
      .catch(()=>undefined).finally(()=>clearTimeout(timer));
  }

  // Permission is requested explicitly. A busy but observable desktop may
  // opt in. Never count a preflight as part of the candidate's quiet period.
  async canObserve() {
    if (this.blocked(readState(this.root)) || this.#candidate || this.options.signal?.aborted) return false;
    try {
      // A settings panel is open while asking for consent. Its read-only
      // probe cannot contribute any samples to the automatic idle interval.
      const probe = this.options.ubuntu && this.options.probe?.();
      let sample:ActivitySnapshot|undefined;
      try { sample=await this.#sample(probe); }
      finally { probe?.close(); }
      return (sample?.state==='busy'||sample?.state==='idle') &&
        sample.dotIssue===undefined && (sample.dot===undefined||sample.dot==='busy'||sample.dot==='idle') &&
        Number.isSafeInteger(sample.generation) && sample.generation>=0 &&
        !this.options.signal?.aborted && liveRun(this.root,this.options.run);
    } finally {
      this.options.activity?.close();
    }
  }

  async #idle(c:Candidate) {
    const sample=await this.#sample();
    if (this.#candidate!==c) return false;
    const now=Date.now();
    this.#quiet.observe(sample,now);
    if (!this.#quiet.observing) {
      if (!sample) this.options.activity?.close();
      this.message=isDotIssue(sample?.dotIssue)?'无法核实 Dot 后台活动（'+dotIssues[sample.dotIssue]+'），已暂停自动安装。':
        sample?.dot==='unknown'?'无法核实 Dot 后台活动，已暂停自动安装。':
        sample?.dot==='busy'?'Dot 仍有活动，等待空闲。':
        sample?.state==='busy'?'仍有会话或输入活动，等待空闲。':'无法核实所有会话状态，已暂停自动安装。';
      return false;
    }
    if (!this.#quiet.ready(now)) {
      this.message='等待所有会话连续空闲 30 秒。';
      return false;
    }
    return true;
  }

  // Keep sampling while a slow ZIP is in flight. The host loop coalesces
  // pulses and cannot supply these samples until the download finishes.
  async #transfer(c:Candidate,controller:AbortController,request:()=>Promise<Buffer>) {
    let watching=true;
    let timer:NodeJS.Timeout|undefined;
    let running:Promise<void>|undefined;
    const schedule=()=>{
      timer=setTimeout(()=>{
        running=(async()=>{
          if(!this.#eligible(readState(this.root),c) || !await this.#idle(c)){
            controller.abort();
            return;
          }
          if(watching)schedule();
        })().catch(()=>{controller.abort();});
      },1500);
    };
    schedule();
    try {
      return await request();
    } finally {
      watching=false;
      clearTimeout(timer);
      await running;
    }
  }

  async consider(s:State,m:Manifest,revision:number,get:Transport) {
    if (this.applying || s.pending) return;
    const key=identify(m);
    if (this.#candidate?.key!==key || this.#candidate.epoch!==s.epoch || this.#candidate.revision!==revision) {
      this.reset();
      this.#candidate={key,epoch:s.epoch,manifest:m,revision};
    }
    const c=this.#candidate;
    const blocked=this.blocked(s) ?? hotUpdateBlock(m,this.options.clientVersion,desktopProtocol) ??
      (baseline(s).split('.')[0]!==m.version.split('.')[0]?'跨大版本更新，需手动确认。':undefined);
    if (blocked) {this.message=blocked; return;}
    if (this.#failed?.key===key||failed(this.root,key)) {
      const reason=this.#failed?.key===key && this.#failed.reason;
      this.message=(reason||'无法确认上次自动更新成功')+'，已停止自动重试。可手动检查并确认。';
      return;
    }
    if (!this.#eligible(s,c)) {this.reset();return;}
    // Coalesce fast host ticks only during the waiting period. The native
    // subscriptions remain live and every handover checkpoint samples anew.
    const now=Date.now();
    if (this.#lastPoll!==undefined && now>=this.#lastPoll && now-this.#lastPoll<1000) return;
    this.#lastPoll=now;
    if (!await this.#idle(c) || !this.#eligible(readState(this.root),c)) return;
    const controller=this.#controller=new AbortController();
    let reason='发行清单复核失败';
    const guard=async()=>{
      if (controller.signal.aborted || !await this.#idle(c) || !this.#eligible(readState(this.root),c)) {
        controller.abort();
        throw new Error('自动更新条件变化');
      }
    };
    const guarded:Transport=async(url,limit,timeout)=>{
      // Manifest verification and ZIP transfer are two independent requests.
      // Drain the first watchdog before sampling for the next request.
      await guard();
      if (url.endsWith(m.asset)) reason='安装包下载失败';
      const bytes=await this.#transfer(c,controller,()=>get(url,limit,timeout,controller.signal));
      if (url.endsWith(m.asset)) reason='安装包大小或摘要校验失败';
      return bytes;
    };
    try {
      this.message='正在校验自动更新…';
      // No install lock during network I/O. The user can still revoke consent.
      const bytes=await download(c.manifest,guarded);
      await guard();
      reason='安装包暂存或文件校验失败';
      await locked(this.root,async state=>{
        await guard();
        await stage(this.root,state,m,bytes);
        await guard();
        begin(this.root,state,m.version,this.options.run);
        if (!state.pending) throw new Error('无法验证桌面连接');
        state.pending.automatic=true;
        this.#handover=state.pending.id;
      });
    } catch {
      if (this.#candidate===c && !controller.signal.aborted) await this.failure(key,reason);
    } finally {
      this.#controller=undefined;
      if (!this.#handover && this.#candidate===c) this.reset();
    }
  }

  async failure(key=this.#candidate?.key,reason?:string) {
    if (!key) return;
    this.#failed={key,reason};
    await rememberFailedUpdate(this.root,key);
  }
}
