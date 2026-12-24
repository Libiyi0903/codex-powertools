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
  const header=(title:string,...rows:HTMLElement[])=>el('section','',el('h2','',title),box('card',...rows));
  const copy=(title:string,description:string)=>box('pt-copy',el('strong','',title),el('p','',description));
  const row=(title:string,description:string,...items:HTMLElement[])=>box('pt-option',copy(title,description),box('pt-choices',...items));
  function clear(){
    previous='';confirmation=undefined;
    pane.replaceChildren(copy('设置','正在读取本机安装状态…'));
  }
  function update(data:MaintenanceView|undefined){
    const key=JSON.stringify(data??null);
    if(key===previous)return;
    previous=key;
    if(!data) {
      pane.replaceChildren(copy('设置暂不可用','当前宿主尚未加载更新管理模块。请在下次完整启动后查看。'));
      return;
    }
    const busy=['applying','checking','pending'].includes(data.phase);
    const source=data.source==='source';
    const current=source?'本地源码 · '+(data.eligible?'biyi':'已暂停监听')+' · v'+data.activeVersion:'发行包 · v'+data.activeVersion;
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
      const restart=data.components.includes('cli')?'CLI 与启动器':'启动器';
      confirm.replaceChildren(copy('切换至'+version(item)+'？',
        '影响 '+components+size+'。保留窗口和未提交的文件。桌面验证通过后切换，'+restart+'在下次启动时生效。'),
        box('pt-choices',cancel,accept));
      confirm.hidden=false;
      cancel.focus({preventScroll:true});
      confirm.scrollIntoView({block:'nearest'});
    };
    // A changed offer, installation or channel invalidates the old confirmation.
    confirmation=undefined;
    if(data.local) {
      const alt=data.alternate;
      const switcher=button(alt?'切换到'+version(alt):source?'尚未安装发行包':'返回本地源码','border',()=>{
        if(alt)ask(alt,false);
      });
      switcher.disabled=busy||!alt;
      sections.push(header('系统与维护',
        row('运行来源',current+'。'+(source?'下方可检查和安装发行包。':'切换来源不会修改 Git 分支。'),switcher),
        row('保存源码后热更新',source?(data.watching?'已启用，检查通过后自动加载本地修改。':
          '已暂停。需要在 biyi 分支中开启本地监听。'):'发行包运行时不会加载本地修改。')));
    }
    if(data.components.includes('cli'))sections.push(header('终端显示',row('对话底栏','分支信息随密度调整。下次 CLI 读取设置后生效。',
      select('精简',data.density==='compact','pt:density:compact'),
      select('标准',data.density==='standard','pt:density:standard'),
      select('详细',data.density==='detail','pt:density:detail'))));
    const check=button(data.phase==='checking'?'正在检查…':'检查更新','border',()=>dispatch('pt:check'));
    check.disabled=busy;
    const main=row('Codex Powertools',current+(source&&data.installed?'　已安装发行包 v'+data.installed:''),check);
    const channel=row('更新渠道','只改变检查目标。切回正式渠道不会自动降级。',
      select('正式版',data.channel==='main','pt:channel:main'),
      select('测试版',data.channel==='dev','pt:channel:dev'));
    const status=el('p',data.phase==='error'?'pt-error':'',data.phase==='checking'?'正在检查可用版本…':
      data.phase==='applying'?'正在验证并准备版本…':data.message??'每次启动自动检查，由你确认后安装。');
    status.setAttribute('role','status');
    const body=box('pt-copy',status);
    if(data.checkedAt)body.append(el('p','','上次检查 '+new Date(data.checkedAt).toLocaleString()));
    const actions=box('pt-choices');
    if(data.available&&!busy){
      const offer=data.available;
      body.prepend(el('strong','','发现'+version(offer)));
      body.append(el('details','',el('summary','','查看更新说明'),el('p','',offer.notes||'此版本未附加说明。')));
      actions.append(button('稍后','border',()=>dispatch('pt:later')),
        button(source?'切换并更新':'更新','pt-accent',()=>ask(offer,true)));
    }
    sections.push(header('关于',main,channel,box('pt-option',body,actions),confirm));
    pane.replaceChildren(...sections);
  }
  clear();
  return {pane,clear,update};
}
