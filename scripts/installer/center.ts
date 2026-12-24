import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MaintenanceAction, MaintenanceView, Choice, Channel, Density } from '../../src/contracts/maintenance.ts';
import { releases } from '../local-release-store.ts';
import { watchBranch } from '../watch-branch.ts';
import { checkReleases, compareVersions, download, github, identify, type Manifest, type Transport } from './feed.ts';
import { atomic, baseVersion, begin, connectedRun, locked, newest, readDensity, readState,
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
export class UpdateCenter {
  readonly root:string;
  readonly #get:Transport;
  readonly #base:string;
  #phase:MaintenanceView['phase']='idle';
  #message?:string;
  #checkedAt?:number;
  #known?:{epoch:number;manifest:Manifest;token:string};
  #other?:{epoch:number;target:string;token:string};
  #flight?:Promise<void>;
  #installing=false;
  #epoch=-1;
  constructor(root:string,get:Transport=github){
    this.root=root;this.#get=get;this.#base=baseVersion(root);
  }
  view():MaintenanceView {
    const s=readState(this.root);
    if(this.#epoch!==s.epoch) {
      this.#known=undefined;this.#other=undefined;
      this.#message=undefined;this.#checkedAt=undefined;
      this.#phase='idle';this.#epoch=s.epoch;
    }
    const local=!s.managed&&existsSync(join(this.root,'.git'));
    const eligible=local&&!!watchBranch(this.root);
    const version=alternate(s);
    let alt:Choice|undefined;
    if(version && (version!=='source'||eligible)) {
      this.#other??={epoch:s.epoch,target:version,token:randomUUID()};
      const token=this.#other.token;
      alt=version==='source'?{version:'biyi',token,notes:'核对本地工作树，恢复先前的源码监听偏好。'}:
        choice(s.packages[version]!.info,token);
    }
    return {
      source:s.active==='source'?'source':'package',
      activeVersion:s.active==='source'?this.#base:s.active,
      installed:newest(s,'dev'),channel:s.channel,density:readDensity(this.root),local,eligible,
      watching:s.active==='source'&&eligible&&!s.pending&&watching(this.root),
      phase:s.pending?'pending':this.#installing?'applying':this.#phase,
      checkedAt:this.#checkedAt,components:s.components.slice(),alternate:alt,
      message:s.pending?'等待桌面连接验证，当前版本保持运行。':this.#message??s.failure,
      available:this.#known?choice(this.#known.manifest,this.#known.token):undefined,
    };
  }

  async channel(channel:Channel) {
    if(channel!=='main'&&channel!=='dev')throw new Error('未知渠道');
    await locked(this.root,async s=>{
      if(s.pending)throw new Error('正在切换');
      if(s.channel!==channel){s.channel=channel;delete s.failure;}
    });
    this.view();
  }
  async check() {
    if(this.#flight)return this.#flight;
    if(this.#installing)return;
    const initial=this.view();
    const epoch=this.#epoch;
    if(initial.phase==='pending')return;
    this.#known=undefined;this.#message=undefined;this.#phase='checking';
    this.#flight=(async()=>{
      try{
        const m=await checkReleases(initial.channel,this.#get);
        const s=readState(this.root);
        if(s.epoch!==epoch)return;
        this.#phase='current';
        const local=m&&s.packages[m.version];
        if(m&&local&&identify(local.info)!==identify(m))throw new Error('同版本内容不一致');
        const baseline=s.active==='source'?(newest(s,'dev')??this.#base):s.active;
        if(m&&compareVersions(m.version,baseline)>0) {
          this.#known={manifest:m,epoch,token:randomUUID()};
          this.#phase='ready';
        } else if(!m)this.#message='此渠道尚无可用的 Windows 发行包。';
        else if(compareVersions(m.version,baseline)<0)this.#message='已安装的版本较高。切换渠道不会自动降级。';
        else this.#message='已是此渠道的最新版本。';
      }catch{
        if(this.#epoch===epoch){this.#phase='error';this.#message='检查失败，请核对网络、发布来源或同版本内容冲突。';}
      }finally{if(this.#epoch===epoch)this.#checkedAt=Date.now();}
    })().finally(()=>{this.#flight=undefined;});
    return this.#flight;
  }

  // Tokens only select an in-memory offer. Never take a path, URL or version
  // from the renderer. The install lock is shared by desktop and CLI processes.
  async confirm(token:string) {
    if(this.#installing||this.#flight)throw new Error('当前操作尚未完成');
    const offer=this.#known?.token===token?this.#known:undefined;
    const other=this.#other?.token===token?this.#other:undefined;
    const epoch=offer?.epoch??other?.epoch;
    if(epoch===undefined)throw new Error('需要重新确认');
    this.#installing=true;
    this.#known=this.#other=undefined;
    try {
      await locked(this.root,async s=>{
        if(s.epoch!==epoch||s.pending)throw new Error('选择已失效');
        if(offer){
          const m=offer.manifest;
          if(s.channel==='main'&&m.channel!=='main')throw new Error('渠道已改变');
          const bytes=await download(m,this.#get);
          await stage(this.root,s,m,bytes);
          begin(this.root,s,m.version);
        }else if(other){
          const dir=await verifiedRoot(this.root,s,other.target);
          if(s.components.includes('desktop'))await releases(dir).initial(true);
          begin(this.root,s,other.target);
        }
      });
      this.view();
      this.#message='版本已选定。新 CLI 启动时生效，宿主变更在下次完整启动时生效。';
    }catch{
      this.#phase='error';this.#message='切换失败。请核对版本、工作树、空间或网络后重试。';
      throw new Error(this.#message);
    }finally{this.#installing=false;}
  }
  async act(action:MaintenanceAction) {
    if(typeof action!=='string'||action.length>90||this.#installing)return;
    try{
      if(action==='pt:check')await this.check();
      else if(action==='pt:later'){this.#known=undefined;this.#phase='idle';this.#message='本次已跳过，下次启动会再次检查。';}
      else if(action==='pt:channel:main'||action==='pt:channel:dev')await this.channel(action.slice(11) as Channel);
      else if(/^pt:density:(compact|standard|detail)$/.test(action)){
        const density=action.slice(11) as Density;
        await atomic(join(this.root,'.runtime','cli-density'),density);
      }else if(/^pt:confirm:[0-9a-f-]{36}$/.test(action))await this.confirm(action.slice(11));
    }catch{this.#phase='error';this.#message='操作未完成，保留当前版本。请重新检查后确认。';}
  }
}

export async function recover(root:string,run=connectedRun(root)) {
  const pending=readState(root).pending;
  if(!pending||(pending.run===run&&pending.until>Date.now()))return;
  await locked(root,async s=>{
    if(s.pending?.id!==pending.id)return;
    delete s.pending;
    s.failure='上次切换被中断，保留原版本。';
  });
}
