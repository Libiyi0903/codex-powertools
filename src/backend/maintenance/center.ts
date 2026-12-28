import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MaintenanceAction, MaintenanceView, Choice, Channel, PreferenceAction } from '../../contracts/maintenance.ts';
import { dotIssues, isDotIssue } from './dot-issues.ts';
import { changePreference, readPreferences, revokeAuthorization, parsePreference } from './preferences.ts';
import { IdleInstaller, desktopProtocol, rememberFailedUpdate,
  type ActivityMonitor, type ActivitySnapshot, type DesktopOptions } from './idle-update.ts';
import { manualUpdateBlock } from './compatibility.ts';
import { releases } from './local-release-store.ts';
import { watchBranch } from './watch-branch.ts';
import { compareVersions, download, github, identify, UpdateError, type Manifest, type Transport } from './feed.ts';
import { ApiCooldown, checkTtl, defer, deferred, lookup } from './check-cache.ts';
import { baseVersion, begin, connectedRun, locked, newest, readState,
  stage, verifiedRoot, type State } from './state.ts';

function watching(root:string) {
  try {
    const dir=join(root,'.runtime');
    const pref=join(dir,'watch.enabled');
    const current=connectedRun(root);
    const token=existsSync(pref)?readFileSync(pref,'utf8'):current;
    const status=JSON.parse(readFileSync(join(dir,'watch.json'),'utf8'));
    return !!current && current===status.run && token!=='off' && token===status.token &&
      status.phase!=='branch-paused' && Math.abs(Date.now()-status.heartbeat)<45000;
  }catch{return false;}
}
function choice(m:Manifest,token:string):Choice {
  return {version:m.version,channel:m.channel,size:m.size,notes:m.notes.slice(0,1500),token};
}
function alternate(s:State) {
  const best=newest(s)??newest(s,'dev');
  return s.active==='source'?best:s.managed?undefined:'source';
}
type ActivityCheck = NonNullable<MaintenanceView['activityCheck']>;
const probeTimeout = 3000;
function activityResult(sample:ActivitySnapshot | undefined):ActivityCheck {
  const valid=(value:unknown)=>value==='idle'||value==='busy'||value==='unknown';
  if (!sample || !Number.isSafeInteger(sample.generation) || sample.generation<0 ||
      !valid(sample.state) || (sample.dot!==undefined && !valid(sample.dot))) return {state:'unknown'};
  const {state,dot,dotIssue}=sample;
  if (dotIssue!==undefined) return dot==='unknown' && isDotIssue(dotIssue)?
    {state:'unknown',dot,dotReason:dotIssues[dotIssue]}:{state:'unknown'};
  if (dot===undefined) return {state};
  return {state:state==='unknown'||dot==='unknown'?'unknown':state==='busy'||dot==='busy'?'busy':'idle',dot};
}
// Increment for changes that must also replace an already-running host's updater.
export const updaterVersion = 6;
export class UpdateCenter {
  readonly root:string;
  readonly #get:Transport;
  readonly #base:string;
  #phase:MaintenanceView['phase']='idle';
  #message?:string;
  #checkedAt?:number;
  #cached=false;
  #retryAt?:number;
  #laterUntil=0;
  readonly #localDeferrals=new Map<Channel,{version:string;until:number;unsaved:boolean}>();
  readonly #stop=new AbortController();
  readonly #actions=new Set<Promise<void>>();
  #known?:{epoch:number;manifest:Manifest;token:string;included:boolean};
  #other?:{epoch:number;target:string;token:string};
  #flight?:Promise<void>;
  #installing=false;
  #epoch=-1;
  #revision=-1;
  #preferenceError?:string;
  #sync?:string;
  #windows?:number;
  #windowRevision=0;
  #nextCheck=0;
  #pulse?:Promise<void>;
  #checkController?:AbortController;
  #manualTransfer?:AbortController;
  #probe?:AbortController;
  #activity?:ActivityCheck;
  readonly desktop?:IdleInstaller;
  constructor(root:string,get:Transport=github,desktop?:DesktopOptions){
    this.root=root;
    this.#get=(url,limit,timeout,signal)=>get(url,limit,timeout,signal??this.#stop.signal);
    this.#base=desktop?.ubuntu ? readState(root).ubuntu!.version : baseVersion(root);
    if(desktop)this.desktop=new IdleInstaller(root,desktop);
  }
  view():MaintenanceView {
    const s=readState(this.root);
    if (s.ubuntu?.host!==this.desktop?.options.ubuntu?.host) throw new Error('安装平台或启动器已变化');
    const ubuntu=s.ubuntu ? s.ubuntu.paired?'paired':'standalone' : undefined;
    const prefs=this.desktop && readPreferences(this.root);
    const revision=prefs?.value.revision??-1;
    if(this.#epoch!==s.epoch || this.#revision!==revision) {
      this.#cancelProbe();
      this.#checkController?.abort();
      if(!s.pending?.automatic)this.desktop?.reset();
      this.#revision=revision;
      this.#nextCheck=0;
      this.#known=undefined;this.#other=undefined;
      this.#message=undefined;this.#checkedAt=undefined;
      this.#cached=false;this.#retryAt=undefined;this.#laterUntil=0;
      this.#phase='idle';this.#epoch=s.epoch;
    }
    const local=!ubuntu&&!s.managed&&existsSync(join(this.root,'.git'));
    const canProbe=(ubuntu || local && s.active==='source') && s.components.includes('desktop') &&
      !!this.desktop?.options.probe && !this.desktop.options.signal?.aborted && !this.#stop.signal.aborted &&
      prefs?.value.enabled && prefs.value.autoCheckUpdates && !this.#sync && !s.pending &&
      !this.#installing && !this.desktop.applying && !this.#flight && this.#phase!=='checking';
    if (!canProbe) this.#cancelProbe();
    const eligible=local&&!!watchBranch(this.root);
    const version=alternate(s);
    let alt:Choice|undefined;
    if(prefs?.value.enabled!==false && version && (version!=='source'||eligible||ubuntu)) {
      this.#other??={epoch:s.epoch,target:version,token:randomUUID()};
      const token=this.#other.token;
      alt=version==='source'&&ubuntu?{version:'source',token,notes:'返回原图标安装的 Ubuntu 版本。'}:
        version==='source'?{version:'biyi',token,notes:'核对本地工作树，恢复先前的源码监听偏好。'}:
        choice(s.packages[version]!.info,token);
    }
    const offer=this.#known && choice(this.#known.manifest,this.#known.token);
    const manualInstallBlocked=this.#known && this.blocked(this.#known.manifest);
    const later=this.#localDeferrals.get(s.channel);
    const warning=later?.unsaved && later.until>Date.now() && later.version===this.#known?.manifest.version ?
      '本次已暂停自动安装，未能保存稍后设置，重新启动后请核对。':undefined;
    const feedback=warning??manualInstallBlocked??this.desktop?.message??this.#message;
    return {
      updaterVersion, ...(ubuntu ? {ubuntu} : {}),
      activityCheck:canProbe ? {...(this.#activity ?? {state:'ready'})} : undefined,
      preferences:prefs?.value,
      preferenceError:prefs?.error??this.#preferenceError??this.#sync,
      autoInstallBlocked:this.desktop?.blocked(s),
      manualInstallBlocked,
      alternateBlocked:alt && version && version!=='source' ? this.blocked(s.packages[version]!.info) : undefined,
      source:s.active==='source'?'source':'package',
      activeVersion:s.active==='source'?this.#base:s.active,
      installed:newest(s,'dev'),channel:s.channel,local,eligible,
      watching:s.active==='source'&&eligible&&!s.pending&&watching(this.root),
      phase:s.pending?'pending':this.#installing||this.desktop?.applying?'applying':this.#phase,
      checkedAt:this.#checkedAt,components:s.components.slice(),alternate:alt,
      cached:this.#cached,retryAt:this.#retryAt,deferred:this.#laterUntil>Date.now(),
      message:s.pending?(ubuntu?'等待桌面验证。请收起面板，保留当前窗口，待任务和输入结束后自动切换。':'等待桌面连接验证，当前版本保持运行。'):
        s.failure && feedback?s.failure+' '+feedback:s.failure??feedback,
      available:this.#known?.included?undefined:offer,
      sourcePackage:this.#known?.included?offer:undefined,
    };
  }
  blocked(m:Manifest) {
    if (m.platform!==(this.desktop?.options.ubuntu?'linux':'win32')) return '发行包与当前平台不兼容。';
    return manualUpdateBlock(m,this.desktop?.options.clientVersion,this.desktop?desktopProtocol:0);
  }

  #cancelProbe() {
    this.#probe?.abort();
    this.#probe=undefined;
    this.#activity=undefined;
  }

  // One explicit diagnostic. It neither shares subscriptions with the
  // installer nor contributes a sample to the continuous idle period.
  async #probeOnce() {
    const options=this.desktop?.options;
    if (!options?.probe || this.#probe || !this.view().activityCheck) return;
    const run=this.#probe=new AbortController();
    const signal=options.signal ? AbortSignal.any([run.signal,options.signal]) : run.signal;
    this.#activity={state:'checking'};
    const started=Date.now();
    const stopped=Promise.withResolvers<undefined>();
    const stop=()=>stopped.resolve(undefined);
    signal.addEventListener('abort',stop,{once:true});
    const timer=setTimeout(stop,probeTimeout);
    let monitor:ActivityMonitor|undefined;
    let result:ActivityCheck={state:'unknown'};
    try {
      monitor=options.probe();
      result=activityResult(await Promise.race([monitor.sample(),stopped.promise]));
    } catch { /* Never forward a native error or identifiers to the panel. */ }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      try { monitor?.close(); } catch { result={state:'unknown'}; }
    }
    if (this.#probe!==run) return;
    // A concurrent switch, pause, lost window or preference write invalidates
    // even a completed reply. Re-read disk before publishing to any window.
    try {
      if (!this.view().activityCheck || this.#probe!==run || signal.aborted) return;
      const at=Date.now();
      this.#activity=at<started || at-started>=probeTimeout ? {state:'unknown',at} : {...result,at};
    } catch { this.#cancelProbe(); }
    finally { if (this.#probe===run) this.#probe=undefined; }
  }

  // Called only by the desktop host (or its sole compatibility worker).
  // Reusing the host loop also covers waking from sleep without a timer per tab.
  pulse() {
    if (!this.desktop || this.#stop.signal.aborted || this.#installing || this.#probe) return;
    if (this.#pulse) return this.#pulse;
    const desktop=this.desktop;
    this.#pulse=(async()=>{
      const view=this.view();
      if(view.phase==='pending'||view.phase==='checking'||view.phase==='applying')return;
      const p=view.preferences!;
      if(!p.enabled||!p.autoCheckUpdates){desktop.reset();return;}
      if(Date.now()>=this.#nextCheck && Date.now()>=(this.#retryAt??0)){
        await this.check('auto');
        return;
      }
      if(!this.#known||view.deferred||!p.autoInstallUpdates||view.phase!=='ready'||
        p.authorizedChannel!==view.channel||this.#sync){desktop.reset();return;}
      await desktop.consider(readState(this.root),this.#known.manifest,p.revision,this.#get);
    })().catch(()=>{desktop.reset();this.#nextCheck=Date.now()+60000;}).finally(()=>{this.#pulse=undefined;});
    return this.#pulse;
  }
  paused(){
    this.#cancelProbe();
    this.#windowRevision++;
    this.desktop?.reset();
    this.#checkController?.abort();
  }
  synced(windows:number, settingsOnly?:number,reconnecting?:number,switching?:number) {
    if(!this.desktop)return;
    const enabled=readPreferences(this.root).value.enabled;
    this.#sync=windows>0 && !reconnecting && !switching && (enabled?settingsOnly===undefined:settingsOnly===windows) ? undefined :
      '部分窗口尚未同步，请等待连接恢复。';
    if (this.#sync || this.#windows!==undefined && windows!==this.#windows) {
      this.#cancelProbe();
      this.#windowRevision++;
      this.desktop.reset();
    }
    this.#windows=windows;
  }

  async channel(channel:Channel) {
    if(channel!=='main'&&channel!=='dev')throw new Error('未知渠道');
    await locked(this.root,async s=>{
      if(s.pending)throw new Error('正在切换');
      if(s.channel!==channel){
        if (s.components.includes('desktop'))await revokeAuthorization(this.root);
        s.channel=channel;
        delete s.failure;
      }
    });
    if (this.view().channel===channel) this.desktop?.options.ubuntu?.report(channel==='dev'?'channel-dev':'channel-main');
  }
  async check(mode:'auto'|'manual'='manual') {
    if(this.#flight)return this.#flight;
    if(this.#installing||this.desktop?.applying)return;
    const initial=this.view();
    if(mode==='auto'&&initial.preferences&&(!initial.preferences.enabled||!initial.preferences.autoCheckUpdates))return;
    const epoch=this.#epoch;
    if(initial.phase==='pending'||this.#stop.signal.aborted||(this.#retryAt??0)>Date.now())return;
    this.#cancelProbe();
    this.desktop?.reset();
    const controller=this.#checkController=new AbortController();
    const get:Transport=(url,limit,timeout)=>this.#get(url,limit,timeout,controller.signal);
    this.#known=undefined;this.#message=undefined;this.#phase='checking';
    this.#retryAt=undefined;this.#cached=false;this.#laterUntil=0;
    this.#checkedAt=undefined;
    this.#flight=(async()=>{
      try{
        const report=mode==='manual'?this.desktop?.options.ubuntu?.report:undefined;
        report?.('check');
        const result=await lookup(this.root,initial.channel,get,mode,this.desktop?.options.clientVersion,controller.signal,
          initial.ubuntu?'linux':'win32');
        const m=result.manifest;
        const baseline=initial.source==='source'&&!initial.ubuntu?(initial.installed??this.#base):initial.activeVersion;
        const newer=!!m && compareVersions(m.version,baseline)>0;
        // Only the public manifest is cached. HEAD may have moved since the
        // last check. Missing Git or incomplete history must not hide updates.
        // A matching source baseline does not imply the ZIP is installed.
        const included=!!m && initial.source==='source' && initial.local &&
          (newer || (!initial.installed && m.version===this.#base)) &&
          await import('../../adapters/git/git-command.ts')
            .then(git=>git.containsCommit(this.root,m.commit,controller.signal)).catch(()=>false);
        const s=readState(this.root);
        if(s.epoch!==epoch||controller.signal.aborted)return;
        this.#checkedAt=result.checkedAt;
        this.#nextCheck=result.checkedAt+checkTtl;
        this.#cached=!!result.cached;
        this.#phase='current';
        const local=m&&s.packages[m.version];
        if(m&&local&&identify(local.info)!==identify(m))
          throw new UpdateError('manifest','发行包 v'+m.version+' 的清单与本机已安装的同版本内容不一致，已停止更新。');
        if(m && (newer || included)) {
          this.#known={manifest:m,epoch,token:randomUUID(),included};
          if(included) {
            this.#message='本地源码已包含'+(m.channel==='dev'?'测试版':'正式版')+' v'+m.version+' 的提交。';
          } else {
            const localLater=this.#localDeferrals.get(s.channel);
            this.#laterUntil=Math.max(deferred(this.root,s.channel,m.version),
              localLater?.version===m.version?localLater.until:0);
            this.#phase='ready';
          }
        } else if(!m)this.#message=initial.ubuntu?'此渠道尚无可用的 Ubuntu 发行包。':'此渠道尚无可用的 Windows 发行包。';
        else if(compareVersions(m.version,baseline)<0)this.#message='已安装的版本较高。切换渠道不会自动降级。';
        else this.#message='已是此渠道的最新版本。';
        report?.(!m?'no-release':'checked');
        if(result.fallback) {
          const via=result.fallback==='atom'?'发布订阅源':'发行列表';
          const reason=result.apiRetryAt?'GitHub API 已限流，':'';
          this.#message=reason+'已通过'+via+'完成检查。'+(this.#message??'');
        }
      }catch(error){
        if(this.#epoch!==epoch||controller.signal.aborted)return;
        if(mode==='manual')this.desktop?.options.ubuntu?.report(error instanceof UpdateError && error.kind==='unpublished'?'no-release':'check-failed');
        this.#phase='error';
        this.#checkedAt??=Date.now();
        this.#retryAt=error instanceof UpdateError && !(error instanceof ApiCooldown)?error.retryAt:undefined;
        this.#nextCheck=this.#retryAt??(Date.now()+15*60000);
        this.#message=error instanceof UpdateError?error.message:'无法读取更新信息，请检查网络或本机安装状态。';
      }
    })().finally(()=>{
      if(controller.signal.aborted&&this.#phase==='checking')this.#phase='idle';
      this.#flight=this.#checkController=undefined;
    });
    return this.#flight;
  }

  // Tokens only select an in-memory offer. Never take a path, URL or version
  // from the renderer. The install lock is shared by desktop and CLI processes.
  async confirm(token:string) {
    if(this.#installing||this.#flight||this.desktop?.applying)throw new Error('当前操作尚未完成');
    const preferences=this.view().preferences;
    if(preferences?.enabled===false)throw new Error('桌面增强已暂停');
    const offer=this.#known?.token===token?this.#known:undefined;
    const other=this.#other?.token===token?this.#other:undefined;
    const epoch=offer?.epoch??other?.epoch;
    if(epoch===undefined)throw new Error('需要重新确认');
    this.#cancelProbe();
    this.desktop?.reset();
    const transfer=this.#manualTransfer=new AbortController();
    const signal=AbortSignal.any([transfer.signal,this.#stop.signal]);
    const check=()=>{
      const current=preferences && readPreferences(this.root).value;
      if(signal.aborted || current && (!current.enabled || current.revision!==preferences?.revision))
        throw new Error('确认已失效');
    };
    this.#installing=true;
    this.#known=this.#other=undefined;
    try {
      await locked(this.root,async s=>{
        check();
        if(s.epoch!==epoch||s.pending)throw new Error('选择已失效');
        const manifest=offer?.manifest??(other && s.packages[other.target]?.info);
        const reason=manifest && this.blocked(manifest);
        if(reason)throw new UpdateError('manifest',reason);
        if(offer){
          const m=offer.manifest;
          if(s.channel==='main'&&m.channel!=='main')throw new Error('渠道已改变');
          const bytes=await download(m,(url,limit,timeout)=>this.#get(url,limit,timeout,signal));
          check();
          await stage(this.root,s,m,bytes);
          check();
          begin(this.root,s,m.version,s.ubuntu?this.desktop?.options.run:undefined);
        }else if(other){
          if (!s.ubuntu || other.target!=='source') {
            const dir=await verifiedRoot(this.root,s,other.target);
            if(s.components.includes('desktop'))await releases(dir).initial(true);
          }
          check();
          // A deliberate return to the original Ubuntu launcher must not
          // reinstall the just-removed release at the next idle interval.
          if (s.ubuntu && other.target==='source' && preferences?.autoInstallUpdates)
            await revokeAuthorization(this.root);
          begin(this.root,s,other.target,s.ubuntu?this.desktop?.options.run:undefined);
        }
      });
      this.view();
      this.#message=this.desktop?.options.ubuntu?'已选定 Ubuntu 桌面插件，等待验证。':
        '版本已选定。新 CLI 启动时生效，宿主变更在下次完整启动时生效。';
    }catch(error){
      this.#phase='error';
      this.#message=error instanceof UpdateError?error.message:'切换失败。请核对版本、工作树、空间或网络后重试。';
      throw new Error(this.#message);
    }finally{this.#installing=false;this.#manualTransfer=undefined;}
  }
  // An older host can retire its compatibility worker during a download.
  // Abort the request and drain pending writes before releasing the worker.
  async close() {
    this.#stop.abort();
    this.paused();
    await Promise.allSettled([...this.#actions,this.#pulse,this.#flight]);
  }
  async act(action:MaintenanceAction) {
    if(typeof action!=='string'||action.length>90||this.#stop.signal.aborted)return;
    const deferTransfer=this.desktop?.applying && action==='pt:later:'+this.#known?.manifest.version;
    if((this.#installing||this.desktop?.applying)&&!action.startsWith('pt:pref:')&&!deferTransfer)return;
    const task=this.#perform(action);
    this.#actions.add(task);
    try { await task; } finally { this.#actions.delete(task); }
  }
  async #perform(action:MaintenanceAction) {
    try{
      if (action==='pt:activity') return await this.#probeOnce();
      if(action.startsWith('pt:pref:')){
        const change=parsePreference(action);
        if(!change||!this.desktop)return;
        if(!change.checked && change.revision===this.#revision){
          this.#cancelProbe();
          this.desktop.reset();
          if(change.key==='enabled')this.#manualTransfer?.abort();
        }
        try{
          const windows=this.#windowRevision;
          let observed=false;
          if (change.key==='autoInstallUpdates' && change.checked) {
            const view=this.view();
            const p=view.preferences!;
            if (p.enabled && p.autoCheckUpdates && !p.autoInstallUpdates && p.revision===change.revision &&
                change.channel===view.channel && !view.autoInstallBlocked) {
              observed=!this.#sync && await this.desktop.canObserve();
              if(!observed || this.#sync || windows!==this.#windowRevision) {
                this.#preferenceError='无法核实全部窗口和后台会话，未开启自动热更新。请在连接恢复后重试。';
                return;
              }
            }
            if(this.#stop.signal.aborted)return;
          }
          const ok=await changePreference(this.root,action as PreferenceAction,
            ()=>observed && !this.#sync && windows===this.#windowRevision && !this.#stop.signal.aborted &&
              !this.desktop?.options.signal?.aborted && !this.desktop?.blocked(readState(this.root)));
          this.#preferenceError=ok?undefined:'设置已变化或当前不可用，请核对最新选择。';
          if(ok&&change.key==='enabled')this.#sync='正在同步桌面窗口…';
          this.view();
        } catch {this.#preferenceError='设置保存失败，保留原有选择。请稍后再试。';}
        return;
      }
      if(action!=='pt:check'&&this.view().preferences?.enabled===false)return;
      if(action==='pt:check')await this.check();
      else if(action==='pt:later'||action.startsWith('pt:later:')){
        const view=this.view();
        const offer=this.#known;
        const transferring=view.phase==='applying' && this.desktop?.applying;
        if(!offer || (view.phase!=='ready' && !transferring) ||
            (action!=='pt:later' && action!=='pt:later:'+offer.manifest.version))return;
        offer.token=randomUUID();
        this.desktop?.reset();
        this.#laterUntil=Date.now()+checkTtl;
        this.#message=undefined;
        const later={version:offer.manifest.version,until:this.#laterUntil,unsaved:false};
        this.#localDeferrals.set(view.channel,later);
        try { await defer(this.root,view.channel,later.version,later.until); }
        catch { later.unsaved=true; }
      }
      else if(action==='pt:channel:main'||action==='pt:channel:dev')await this.channel(action.slice(11) as Channel);
      else if(/^pt:confirm:[0-9a-f-]{36}$/.test(action))await this.confirm(action.slice(11));
    }catch{
      if(this.#phase!=='error'){
        this.#phase='error';this.#message='操作未完成，保留当前版本。请重新检查后确认。';
      }
    }
  }
}

export async function recover(root:string,run=connectedRun(root)) {
  const pending=readState(root).pending;
  if(!pending||(pending.run===run&&pending.until>Date.now()))return;
  await locked(root,async s=>{
    if(s.pending?.id!==pending.id)return;
    const info=s.packages[pending.target]?.info;
    if(pending.automatic && info)await rememberFailedUpdate(root,identify(info));
    delete s.pending;
    s.failure='上次切换被中断，保留原版本。';
  });
}
