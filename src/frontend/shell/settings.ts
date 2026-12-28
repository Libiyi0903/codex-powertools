import type { MaintenanceAction, MaintenanceView, Choice, Channel } from '../../contracts/maintenance.ts';
import type { dashboardControls } from './dashboard-controls.ts';
import { createDom } from './dom.ts';

// Shipped into the isolated renderer. Only pass typed choices back to the host.
// Release notes and version labels always enter the document as text.
export function mountSettings(dispatch: (action: MaintenanceAction)=>void, controls: ReturnType<typeof dashboardControls>) {
  const {el,box,svg}=createDom();
  const {button,icon}=controls;
  const pane=box('pt-settings');
  type ActivityCheck=NonNullable<MaintenanceView['activityCheck']>;
  let updateActivity:((check:ActivityCheck)=>void)|undefined;
  let previous='';
  let status:HTMLElement|undefined;
  let closePicker:(()=>void)|undefined;
  let install:((token:string)=>boolean)|undefined;
  let notes:{key:string;details?:HTMLDetailsElement}|undefined;
  const header=(title:string,...rows:HTMLElement[])=>el('section','',el('h2','',title),box('card',...rows));
  const copy=(title:string|HTMLElement,description:string)=>box('pt-copy',el('strong','',title),el('p','',description));
  const row=(title:string|HTMLElement,description:string,...items:HTMLElement[])=>box('pt-option',copy(title,description),box('pt-choices',...items));
  const channels={main:'稳定版 (Stable)',dev:'测试版 (Beta)'};
  function channelPicker(channel:Channel,disabled:boolean,choose:(value:Channel)=>void) {
    const values=['main','dev'] as const;
    const list=box('pt-channel-menu');
    list.id='pt-channels';
    list.setAttribute('role','listbox');
    list.setAttribute('aria-label','更新渠道');
    list.hidden=true;
    const trigger=button(channels[channel],'border pt-channel-button',()=>list.hidden?open():close());
    trigger.id='pt-channel';
    trigger.disabled=disabled;
    trigger.setAttribute('role','combobox');
    trigger.setAttribute('aria-label','更新渠道');
    trigger.setAttribute('aria-describedby','pt-channel-hint');
    trigger.setAttribute('aria-controls',list.id);
    trigger.setAttribute('aria-expanded','false');
    trigger.append(icon('next'));
    let active=channel;
    let viewport:Element|null=null;
    let observer:ResizeObserver|undefined;
    function close(){
      observer?.disconnect();
      viewport?.removeEventListener('scroll',position);
      viewport=null;
      closePicker=undefined;
      list.hidden=true;
      trigger.setAttribute('aria-expanded','false');
      trigger.removeAttribute('aria-activedescendant');
    }
    function highlight(value:Channel){
      active=value;
      trigger.setAttribute('aria-activedescendant','pt-channel-'+value);
      for(const item of options)item.toggleAttribute('data-active',item.id==='pt-channel-'+value);
    }
    function position(){
      if(!viewport)return;
      if(!trigger.isConnected){close();return;}
      const rect=trigger.getBoundingClientRect();
      const bounds=viewport.getBoundingClientRect();
      const before=rect.top-bounds.top,after=bounds.bottom-rect.bottom;
      list.toggleAttribute('data-above',after<list.scrollHeight+12&&before>after);
      list.style.maxHeight=Math.max(0,Math.max(before,after)-10)+'px';
    }
    function open(){
      viewport=pane.closest('.scroll');
      if(!viewport)return;
      closePicker=close;
      list.hidden=false;
      position();
      observer=new ResizeObserver(position);
      observer.observe(viewport);
      viewport.addEventListener('scroll',position,{passive:true});
      trigger.setAttribute('aria-expanded','true');
      highlight(channel);
    }
    function select(value:Channel){
      if(list.hidden||trigger.disabled)return;
      close();
      trigger.focus({preventScroll:true});
      if(value!==channel)choose(value);
    }
    const options=values.map(value=>{
      const item=box('pt-channel-option',channels[value]);
      item.id='pt-channel-'+value;
      item.setAttribute('role','option');
      item.setAttribute('aria-selected',String(value===channel));
      const tick=svg('svg',{viewBox:'0 0 24 24',width:17,height:17,'aria-hidden':'true'});
      tick.append(svg('path',{d:'m5 12 4.2 4.3L19 6.7',stroke:'currentColor',fill:'none','stroke-width':2.3,'stroke-linecap':'round','stroke-linejoin':'round'}));
      item.append(tick);
      item.onpointermove=()=>{if(active!==value)highlight(value)};
      item.onclick=e=>{if(e.isTrusted)select(value)};
      return item;
    });
    list.append(...options);
    // The trigger owns focus. Dismiss on Tab or an outside click without moving
    // focus back from another control. A highlighted option is only a preview.
    list.onmousedown=e=>e.preventDefault();
    trigger.onblur=close;
    trigger.onkeydown=e=>{
      if(!e.isTrusted||e.isComposing||trigger.disabled)return;
      if(e.key==='Escape'&&!list.hidden)close();
      else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
        if(list.hidden)open();
        if(e.key==='Home'||e.key==='ArrowUp')highlight('main');
        else highlight('dev');
      } else if(!list.hidden&&(e.key==='Enter'||e.key===' '))select(active);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const result=row('更新渠道','稳定版仅接收正式发布。测试版也会检查预发布版本。切回稳定版不会自动降级。',
      box('pt-channel',trigger,list));
    result.querySelector('p')!.id='pt-channel-hint';
    return result;
  }
  function requestInstall(token:string):boolean {
    return install?.(token)??false;
  }
  function forgetNotes(){
    if(notes?.details)notes.details.open=false;
    else notes=undefined;
  }
  function clear(keepNotes=false){
    closePicker?.();
    // Between tabs keep only the identity of open notes, never the DOM,
    // handlers or pending confirmation from the previous settings render.
    if(!keepNotes||notes?.details?.open===false)notes=undefined;
    else if(notes)delete notes.details;
    previous='';install=undefined;status=undefined;updateActivity=undefined;
    pane.onkeydown=null;
    pane.replaceChildren(copy('设置','正在读取本机安装状态…'));
  }
  function activityPanel(check:ActivityCheck){
    const labels={idle:'空闲',busy:'忙碌',unknown:'无法核实'};
    const result=el('p','pt-checked');
    result.setAttribute('aria-live','polite');
    const hint=el('p','pt-checked','仅检测一次，不计入连续空闲 30 秒，也不会授权更新。');
    hint.id='pt-activity-hint';
    const detect=button('检测空闲','border pt-check',()=>{
      if(detect.disabled)return;
      render({state:'checking'});
      dispatch('pt:activity');
    },'clock');
    detect.id='pt-activity';
    detect.setAttribute('aria-describedby',hint.id);
    let last:ActivityCheck|undefined;
    function render(next:ActivityCheck){
      const {state,at,dot,dotReason}=next;
      if(last?.state===state&&last.at===at&&last.dot===dot&&last.dotReason===dotReason)return;
      last=next;
      detect.disabled=state==='checking';
      detect.setAttribute('aria-busy',String(detect.disabled));
      if(state==='ready'||state==='checking'){
        result.textContent=state==='ready'?'':'正在检测…';
        return;
      }
      const time=at===undefined?'':new Date(at).toLocaleTimeString('zh-CN',{hour12:false});
      const reason=dot==='unknown'&&dotReason?'（'+dotReason+'）':'';
      result.textContent=[time,labels[state],dot&&'Dot '+labels[dot]+reason].filter(Boolean).join(' · ');
    }
    updateActivity=render;
    render(check);
    return box('pt-copy pt-activity-panel',box('pt-activity',detect,result),hint);
  }
  function feedback(data:MaintenanceView){
    if(data.phase==='checking')return '正在检查可用版本…';
    if(data.phase==='applying')return '正在验证并准备版本…';
    if(data.manualInstallBlocked)return data.manualInstallBlocked;
    const message=data.message??'';
    if(data.phase!=='ready'||!data.available)return message;
    if(data.preferences?.enabled===false)return message+'重新启用后可确认安装。';
    if(!data.deferred)return message;
    return message?message+' 已选择稍后，仍可手动更新。':'已选择稍后，12 小时内不会自动安装，仍可手动更新。';
  }
  function update(data:MaintenanceView|undefined){
    const limited=data?.phase==='error'&&(data.retryAt??0)>Date.now();
    const offer=data?.phase==='ready'?data.available:undefined;
    const message=data?feedback(data):'';
    // Idle progress changes frequently. Updating only its live region keeps the
    // current confirmation, release notes, open picker and keyboard focus intact.
    const activity=data&&(data.ubuntu||data.source==='source'&&data.local)&&data.preferences?.enabled&&data.preferences.autoCheckUpdates
      ?data.activityCheck:undefined;
    const key=JSON.stringify([data&&{...data,message:undefined,activityCheck:!!activity},limited]);
    if(key===previous){
      if(status&&status.textContent!==message)status.textContent=message;
      if(activity)updateActivity?.(activity);
      return;
    }
    previous=key;
    if(!offer)notes=undefined;
    updateActivity=undefined;
    closePicker?.();
    // Changing the offer, installation or channel revokes both entry points.
    install=undefined;
    pane.onkeydown=null;
    if(!data) {
      status=undefined;
      pane.replaceChildren(copy('设置暂不可用','当前宿主未提供更新管理信息。请核对已安装的 Powertools 启动器版本和运行状态。'));
      return;
    }
    const busy=['applying','checking','pending'].includes(data.phase);
    const prefs=data.preferences;
    const enabled=prefs?.enabled!==false;
    const auto=prefs?.autoCheckUpdates!==false;
    const hot=!!prefs?.autoInstallUpdates&&prefs.authorizedChannel===data.channel;
    const legacy='当前宿主不支持此设置，下次完整启动后可用。';
    const source=data.source==='source';
    const paired=data.ubuntu==='paired';
    const current=data.ubuntu?'Ubuntu x64 · '+(source?(paired?'双端开发 · 基线':'独立安装 · 基线'):'发行包')+' v'+data.activeVersion:
      source?'本地源码 · '+(data.eligible?'biyi · ':'')+'基础版本 v'+data.activeVersion:'发行包 v'+data.activeVersion;
    const sections:HTMLElement[]=[];
    const version=(choice:Choice)=>choice.version==='source'?(paired?'双端开发版':'原图标安装版'):choice.version==='biyi'?'本地源码 biyi':
      (choice.channel==='dev'?'测试版':'正式版')+' v'+choice.version;
    const confirm=box('pt-confirm');
    confirm.id='pt-confirm';
    confirm.setAttribute('role','group');
    let returnTo:HTMLElement|undefined;
    function dismiss(restoreFocus=true){
      confirm.remove();
      confirm.replaceChildren();
      returnTo?.removeAttribute('aria-controls');
      if(restoreFocus)returnTo?.focus();
      returnTo=undefined;
    }
    function send(action:MaintenanceAction){
      if(returnTo)dismiss(false);
      dispatch(action);
    }
    pane.onkeydown=e=>{
      if(e.isTrusted&&e.key==='Escape'&&!e.isComposing&&returnTo){
        e.preventDefault();
        dismiss();
      }
    };
    function ask(title:string,text:string,label:string,action:MaintenanceAction,origin:HTMLElement){
      const option=origin.closest('.pt-option');
      if(!option||!pane.contains(option)||!origin.isConnected)return;
      // Only the active row owns a confirmation, including notification entry.
      if(returnTo)dismiss(false);
      const cancel=button('取消','border',dismiss);
      const accept=button(label,'pt-accent',()=>{
        if(!confirm.contains(accept)||!confirm.isConnected||returnTo!==origin)return;
        dismiss();
        dispatch(action);
      });
      returnTo=origin;
      origin.setAttribute('aria-controls',confirm.id);
      confirm.setAttribute('aria-label',action.startsWith('pt:pref:')?'确认自动热更新':
        option.classList.contains('pt-offer')?'确认版本更新':'确认版本切换');
      confirm.replaceChildren(copy(title,text),box('pt-choices',cancel,accept));
      option.after(confirm);
      cancel.focus({preventScroll:true});
      confirm.scrollIntoView({block:'nearest'});
      cancel.scrollIntoView({block:'nearest'});
    }
    const askInstall=(item:Choice,download:boolean,origin:HTMLElement)=>{
      const size=download&&item.size?'下载 '+(item.size/1024/1024).toFixed(2)+' MB。':'';
      const startup=data.components.includes('cli')?'CLI 与启动器':'启动器';
      const impact=data.ubuntu?(paired?(source?'切换后暂停双端开发热更新，保留配对。':'将恢复双端开发热更新。'):'')+
        (item.version==='source'&&hot?'切回后需重新授权空闲时自动更新。':''):
        source?'切换到发行包后会暂停 biyi 源码热更新，保留 Git 分支和本地修改。':
        item.version==='biyi'?'将按原有设置恢复 biyi 源码监听。':'';
      ask((item===offer?'更新到':'切换到')+version(item)+'？',
        size+impact+(data.ubuntu?'确认后请收起面板。仅更新桌面插件，验证通过后在当前窗口生效。启动器与 CLI 保持不变。':
          '桌面插件验证通过后生效，保留当前窗口。'+startup+'下次启动时生效。'),
        download?'确认下载并更新':'确认切换',`pt:confirm:${item.token}`,origin);
    };
    const toggle=(name:'enabled'|'autoCheckUpdates'|'autoInstallUpdates',title:string,hint:string,checked:boolean,disabled=false)=>{
      const b=button('','pt-switch',()=>{
        if(!prefs||b.disabled)return;
        const target=checked?0:1;
        if(name==='autoInstallUpdates'){
          const action=`pt:pref:autoInstallUpdates:${target}:${prefs.revision}:${data.channel}` as const;
          if(target)ask('启用空闲时自动热更新？','允许在'+channels[data.channel]+'渠道自动下载并安装兼容的同大版本更新，无需逐次确认。所有会话连续空闲 30 秒且桌面验证通过后生效。'+
            (data.components.includes('cli')?'CLI 下次启动时生效。':''),'确认启用',action,b);
          else send(action);
        } else send(`pt:pref:${name}:${target}:${prefs.revision}`);
      });
      b.id='pt-'+name;
      b.disabled=!prefs||disabled;
      b.setAttribute('role','switch');
      b.setAttribute('aria-label',title);
      b.setAttribute('aria-checked',String(checked));
      b.setAttribute('aria-describedby',b.id+'-hint');
      const option=row(title,!prefs&&name==='enabled'?legacy:hint,b);
      option.classList.add('pt-toggle');
      option.querySelector('p')!.id=b.id+'-hint';
      return option;
    };
    const general=toggle('enabled','启用 Powertools',enabled?'关闭后暂停所有桌面增强，保留当前设置。':'桌面增强已暂停。可从侧栏返回此处，随时重新启用。',enabled);
    if(data.preferenceError){
      const error=el('p','pt-error',data.preferenceError);
      error.setAttribute('role','alert');
      general.querySelector('.pt-copy')!.append(error);
    }
    sections.push(header('通用',general));
    const ext = data.extensions;
    if (ext && enabled && prefs) {
      const flags = ext.flags;
      const choice = (key: keyof typeof flags, label: string, detail: string, parent = true) => {
        const b = button('', 'pt-switch', () => {
          if (!b.disabled && b.isConnected) send(`pt:ext:${key}:${flags[key] ? 0 : 1}:${ext.revision}:${prefs.revision}`);
        });
        b.id = 'pt-ext-' + key;
        b.disabled = !parent || ext.revision < 0;
        b.setAttribute('role','switch');
        b.setAttribute('aria-label', label);
        b.setAttribute('aria-checked', String(flags[key]));
        b.setAttribute('aria-describedby', b.id + '-hint');
        const item = row(label, parent ? detail : '上级功能已关闭，保留原有选择。', b);
        item.classList.add('pt-toggle');
        item.querySelector('p')!.id = b.id + '-hint';
        return item;
      };
      const features = header('任务与对话',
        choice('tasks', '多任务分析', '比较可核实的任务进度、等待时间和用量。'),
        choice('waiting', '长时间等待提醒', '等待操作超过 5 分钟，或多次复核仍无进展时提示。', flags.tasks),
        choice('sidebar', '侧栏异常提示', '仅在任务需要关注时显示。', flags.tasks),
        choice('exportChat', '对话导出', '预览并复制或保存脱敏的 Markdown。'),
        choice('handoff', 'AI 任务交接', '主动生成可能消耗额度。交接稿仅在本次操作中保留。'));
      if (ext.error) {
        const message = el('p','pt-error',ext.error);
        message.setAttribute('role','alert');
        features.prepend(message);
      }
      sections.push(features);
    }
    if(enabled&&(data.local||data.ubuntu)) {
      const alt=data.alternate;
      const actions:HTMLButtonElement[]=[];
      if(alt) {
        const switcher=button('切换到'+version(alt),'border',()=>askInstall(alt,false,switcher));
        switcher.disabled=busy||!!data.alternateBlocked;
        actions.push(switcher);
      }
      const pkg=source&&data.phase==='current'&&data.sourcePackage;
      if(pkg){
        const download=button('下载并切换到'+version(pkg),'border',()=>askInstall(pkg,true,download));
        download.disabled=!!data.manualInstallBlocked;
        actions.push(download);
      }
      const origin=row('运行来源',current,...actions);
      if(alt&&data.alternateBlocked)origin.querySelector('.pt-copy')!.append(el('p','pt-error',data.alternateBlocked));
      if(data.ubuntu) sections.push(header('系统与维护',origin,
        paired?row('双端开发热更新',source?'已保留配对，接收 Windows biyi 分支通过检查的修改。':
          '配对已保留，切回双端开发版即可继续接收修改。'):
          row('独立更新','从 GitHub 检查 Ubuntu x64 桌面插件。启动器和 CLI 可通过安装脚本单独更新。')));
      else sections.push(header('系统与维护',
        origin,
        row('保存源码后热更新',source?(data.watching?'已启用。保存后通过检查即可自动加载本地修改。':
          '已暂停。请在 biyi 分支开启本地监听。'):alt?'已暂停。切回本地源码后可恢复热更新。':
          '已暂停。请先回到 biyi 分支，再切换到本地源码。')));
    }
    const check=button('检查更新','border pt-check',()=>send('pt:check'),'refresh');
    check.id='pt-check';
    check.disabled=busy||limited;
    check.setAttribute('aria-busy',String(data.phase==='checking'));
    const link=el('a','','Codex Powertools',icon('external'));
    link.href='https://github.com/Libiyi0903/codex-powertools';
    link.target='_blank';
    link.rel='noopener noreferrer';
    link.id='pt-project';
    const product=box('pt-product',link,el('span','pt-version',(source?(data.ubuntu?'安装基线 v':'源码基线 v'):'v')+data.activeVersion));
    status=el('p',data.phase==='error'||data.manualInstallBlocked?'pt-error':'',message);
    status.setAttribute('role','status');
    const summary=box('pt-copy',product,status);
    if(source&&data.installed)summary.append(el('p','',data.ubuntu?
      '已保存发行包 v'+data.installed+'，当前使用原图标安装版。':'已安装发行包 v'+data.installed+'，当前使用本地源码。'));
    if(data.checkedAt)summary.append(el('p','pt-checked',(data.cached?'缓存结果 · ':'')+'上次检查 '+new Date(data.checkedAt).toLocaleString()));
    const about=[box('pt-option',summary,box('pt-choices',check))];
    if(offer){
      const actions=box('pt-choices');
      const details=el('details','',el('summary','','查看更新说明'),el('p','',offer.notes||'此版本未附加说明。'));
      const key=JSON.stringify([data.channel,offer.channel,offer.version,offer.token]);
      details.open=notes?.key===key&&notes.details?.open!==false;
      notes={key,details};
      const body=box('pt-copy',el('strong','','发现'+version(offer)),details);
      if(enabled){
        if(!data.deferred)actions.append(button('稍后','border',()=>send(
          data.updaterVersion ? `pt:later:${offer.version}` : 'pt:later')));
        const now=button('现在更新','pt-accent',()=>requestInstall(offer.token));
        now.disabled=!!data.manualInstallBlocked;
        install=token=>{
          if(!token||token!==offer.token||now.disabled)return false;
          askInstall(offer,true,now);
          return true;
        };
        actions.append(now);
      }
      about.push(box('pt-option pt-offer',body,actions));
    }
    about.push(channelPicker(data.channel,busy||!enabled,value=>send(`pt:channel:${value}`)));
    about.push(toggle('autoCheckUpdates','启动时自动检查更新',!prefs?'沿用当前宿主的启动检查设置。':!enabled?'已随桌面增强暂停，保留原有选择。':
      auto?'启动时检查 GitHub，此后每 12 小时检查一次。Codex 升级后会重新检查适配版本。':
        '仅手动检查。空闲热更新随之暂停，原有选择会保留。',auto,!enabled));
    if(auto){
      const reason=!prefs?'需支持自动热更新的桌面宿主。':!enabled?'已暂停，重新启用后按原设置执行。':
        source&&!data.ubuntu?'本地源码由 biyi 监听。切换到发行包后可启用此项。':data.autoInstallBlocked;
      const idle=toggle('autoInstallUpdates','空闲时自动热更新',reason||
        (hot?'已授权当前渠道。':'默认关闭。')+'所有会话空闲时，自动校验并安装兼容的同大版本更新，无需重启 Codex。',
        hot,!enabled||(!hot&&!!reason));
      if(activity){
        idle.classList.add('pt-activity-option');
        idle.append(activityPanel(activity));
      }
      about.push(idle);
    }
    sections.push(header('关于',...about));
    const focused=(pane.getRootNode() as ShadowRoot).activeElement;
    const keep=focused&&pane.contains(focused)?focused.id:'';
    pane.replaceChildren(...sections);
    if(keep)pane.querySelector<HTMLElement>('#'+CSS.escape(keep))?.focus({preventScroll:true});
  }
  clear();
  return {pane,clear,forgetNotes,update,requestInstall};
}
