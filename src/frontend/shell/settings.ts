import type { MaintenanceAction, MaintenanceView, Choice } from '../../contracts/maintenance.ts';
import type { dashboardControls } from './dashboard-controls.ts';
import { createDom } from './dom.ts';

// Shipped into the isolated renderer. Only pass typed choices back to the host.
// Release notes and version labels always enter the document as text.
export function mountSettings(dispatch: (action: MaintenanceAction)=>void, controls: ReturnType<typeof dashboardControls>) {
  const {el,box}=createDom();
  const {button}=controls;
  const pane=box('pt-settings');
  let previous='', confirmation:Choice|undefined;
  let install:((token:string)=>boolean)|undefined;
  const header=(title:string,...rows:HTMLElement[])=>el('section','',el('h2','',title),box('card',...rows));
  const copy=(title:string|HTMLElement,description:string)=>box('pt-copy',el('strong','',title),el('p','',description));
  const row=(title:string|HTMLElement,description:string,...items:HTMLElement[])=>box('pt-option',copy(title,description),box('pt-choices',...items));
  function requestInstall(token:string):boolean {
    return install?.(token)??false;
  }
  function clear(){
    previous='';confirmation=undefined;install=undefined;
    pane.replaceChildren(copy('设置','正在读取本机安装状态…'));
  }
  function update(data:MaintenanceView|undefined){
    const limited=data?.phase==='error'&&(data.retryAt??0)>Date.now();
    const key=JSON.stringify([data,limited]);
    if(key===previous)return;
    previous=key;
    // Changing the offer, installation or channel revokes both entry points.
    confirmation=undefined;install=undefined;
    if(!data) {
      pane.replaceChildren(copy('设置暂不可用','当前宿主尚未加载更新管理模块。请在下次完整启动后查看。'));
      return;
    }
    const busy=['applying','checking','pending'].includes(data.phase);
    const source=data.source==='source';
    const current=source?'本地源码 · '+(data.eligible?'biyi · ':'')+'基础版本 v'+data.activeVersion:'发行包 v'+data.activeVersion;
    const components=data.components.map(c=>c==='desktop'?'桌面插件':'CLI').join(' 和 ');
    function select(label:string, active:boolean, action:MaintenanceAction){
      const b=button(label,'border pt-choice',()=>{if(!active)dispatch(action)});
      b.setAttribute('aria-pressed',String(active));
      b.disabled=busy;
      return b;
    }
    const sections:HTMLElement[]=[];
    const version=(choice:Choice)=>choice.version==='biyi'?'本地源码 biyi':
      (choice.channel==='dev'?'测试版':'正式版')+' v'+choice.version;
    const confirm=box('pt-confirm');
    confirm.hidden=true;
    confirm.setAttribute('role','group');
    confirm.setAttribute('aria-label','确认版本切换');
    const ask=(item:Choice,download:boolean)=>{
      confirmation=item;
      const cancel=button('取消','border',()=>{confirmation=undefined;confirm.hidden=true});
      const accept=button(download?'确认下载并更新':'确认切换','pt-accent',()=>{
        if(confirmation!==item||accept.disabled)return;
        accept.disabled=true;
        dispatch(`pt:confirm:${item.token}`);
        confirmation=undefined;
        confirm.hidden=true;
      });
      const size=download&&item.size?'，下载 '+(item.size/1024/1024).toFixed(2)+' MB':'';
      const startup=data.components.includes('cli')?'CLI 与启动器':'启动器';
      const impact=source?'切换到发行包后会暂停 biyi 源码热更新，保留 Git 分支和本地修改。':
        item.version==='biyi'?'将按原有设置恢复 biyi 源码监听。':'';
      confirm.replaceChildren(copy('切换至'+version(item)+'？',
        '影响 '+components+size+'。'+impact+'保留当前窗口，桌面验证通过后切换。'+startup+'在下次启动时生效。'),
        box('pt-choices',cancel,accept));
      confirm.hidden=false;
      cancel.focus({preventScroll:true});
      confirm.scrollIntoView({block:'nearest'});
    };
    if(data.local) {
      const alt=data.alternate;
      const title=el('span','pt-source','运行来源',el('span','pt-mode',source?'开发模式运行中':'发行包运行中'));
      const actions:HTMLButtonElement[]=[];
      if(alt) {
        const switcher=button('切换到'+version(alt),'border',()=>ask(alt,false));
        switcher.disabled=busy;
        actions.push(switcher);
      }
      sections.push(header('系统与维护',
        row(title,current,...actions),
        row('保存源码后热更新',source?(data.watching?'已启用。保存后通过检查即可自动加载本地修改。':
          '已暂停。请在 biyi 分支开启本地监听。'):alt?'已暂停。切回本地源码后可恢复热更新。':
          '已暂停。请先回到 biyi 分支，再切换到本地源码。')));
    }
    if(data.components.includes('cli'))sections.push(header('终端显示',row('对话底栏','分支信息随密度调整。下次 CLI 读取设置后生效。',
      select('精简',data.density==='compact','pt:density:compact'),
      select('标准',data.density==='standard','pt:density:standard'),
      select('详细',data.density==='detail','pt:density:detail'))));
    const check=button(data.phase==='checking'?'正在检查…':'检查更新','border',()=>dispatch('pt:check'),'refresh');
    check.disabled=busy||limited;
    check.setAttribute('aria-busy',String(data.phase==='checking'));
    const main=row('Codex Powertools',source?
      (data.installed?'已安装发行包 v'+data.installed+'，当前使用本地源码。':'可单独安装发行包。切换到发行包后会暂停源码热更新。'):current,check);
    const channel=row('更新渠道','只改变检查目标。切换渠道不会更改 Git 分支或自动降级。',
      select('正式版',data.channel==='main','pt:channel:main'),
      select('测试版',data.channel==='dev','pt:channel:dev'));
    const offer=data.phase==='ready'?data.available:undefined;
    const status=el('p',data.phase==='error'?'pt-error':'',data.phase==='checking'?'正在检查可用版本…':
      data.phase==='applying'?'正在验证并准备版本…':data.message??(data.deferred?'已选择稍后，可在这里继续安装。':
        offer?'确认后将下载并校验发行包。':'启动时自动检查更新，由你确认后安装。'));
    status.setAttribute('role','status');
    const body=box('pt-copy',status);
    if(data.checkedAt)body.append(el('p','pt-checked',(data.cached?'缓存结果 · ':'')+'上次检查 '+new Date(data.checkedAt).toLocaleString()));
    const actions=box('pt-choices');
    if(offer){
      install=token=>{
        if(!token||token!==offer.token)return false;
        ask(offer,true);
        return true;
      };
      body.prepend(el('strong','','发现'+version(offer)));
      body.append(el('details','',el('summary','','查看更新说明'),el('p','',offer.notes||'此版本未附加说明。')));
      if(!data.deferred)actions.append(button('稍后','border',()=>dispatch(
        data.updaterVersion ? `pt:later:${offer.version}` : 'pt:later')));
      actions.append(button('现在更新','pt-accent',()=>requestInstall(offer.token)));
    }
    sections.push(header('关于',main,channel,box('pt-option',body,actions),confirm));
    pane.replaceChildren(...sections);
  }
  clear();
  return {pane,clear,update,requestInstall};
}
