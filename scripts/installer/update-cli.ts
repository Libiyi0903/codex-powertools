import { createInterface } from 'node:readline/promises';
import { UpdateCenter, recover } from './center.ts';
import { readState } from './state.ts';
import type { Transport } from './feed.ts';

export async function approve(question:string) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)return false;
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{return /^(y|yes|是)$/i.test((await rl.question(question+' [y/N] ')).trim());}
  finally{rl.close();}
}
export async function hint(root:string,get?:Transport) {
  if(process.platform==='linux')return '';
  try{
    const center=new UpdateCenter(root,get);
    await center.check('auto');
    const view=center.view();
    const offer=!view.deferred && view.available;
    return offer?'Powertools '+(offer.channel==='dev'?'测试版':'正式版')+' v'+offer.version+' 可用 · 运行 codex-pt update 查看':'';
  }catch{return '';}
}

export async function updateCommand(root:string,args:string[],get?:Transport) {
  if(args.length===1&&args[0]==='--hint') {
    const line=await hint(root,get);
    if(line)console.log(line);
    return 0;
  }
  const json=args.includes('--json'), flags=args.filter(v=>v!=='--json');
  if(process.platform==='linux'){
    const reason='Linux 源码版暂未提供发行包更新，未访问 Windows 发行源。';
    if(json)console.log(JSON.stringify({schemaVersion:1,state:'unavailable',source:'powertools',observedAt:Date.now(),data:null,reason}));
    else console.error(reason);
    return 3;
  }
  const [option,value,extra]=flags;
  const onlyCheck=!option||option==='--check'||option==='--status';
  if(extra||onlyCheck&&value||!onlyCheck&&!(option==='--channel'&&['main','dev'].includes(value!))&&
    !(option==='--switch'&&['local','package'].includes(value!))||json&&option==='--switch') {
    console.error('用法 codex-pt update [--check | --status | --channel main|dev | --switch local|package] [--json]');
    return 2;
  }
  const manager=new UpdateCenter(root,get);
  await recover(root);
  if(option==='--channel')await manager.channel(value as 'main'|'dev');
  if(!option||option==='--check')await manager.check();
  const v=manager.view();
  if(json){
    const clean=JSON.parse(JSON.stringify(v,(k,x)=>k==='token'?undefined:x));
    console.log(JSON.stringify({schemaVersion:1,state:v.phase,source:'powertools',observedAt:Date.now(),data:clean,reason:v.message??null}));
    return v.phase==='error'?4:0;
  }
  console.log('Powertools · '+(v.source==='source'?'本地源码':'发行包')+' v'+v.activeVersion+' · '+(v.channel==='main'?'正式':'测试')+'渠道');
  if(v.message)console.log(v.message);
  if(option==='--channel'){console.log('仅变更检查渠道。运行 codex-pt update 查看更新。');return 0;}
  if(v.phase==='error')return 4;
  if(v.phase==='pending'||option==='--status')return 0;
  const switchOnly=option==='--switch';
  if(switchOnly&&(value==='local')===(v.source==='source'))return 0;
  const item=switchOnly?v.alternate:v.available??(!option?v.sourcePackage:undefined);
  if(!item){
    if(switchOnly){console.error('目标来源不可用，请先核对 biyi 工作树或安装发行包。');return 3;}
    return 0;
  }
  const label=item.version==='biyi'?'本地源码 biyi':(item.channel==='main'?'正式版':'测试版')+' v'+item.version;
  console.log(label+' · '+v.components.join(' + ')+(item.size&&!switchOnly?' · '+item.size+' bytes':''));
  if(item.notes)console.log(item.notes);
  if(option==='--check')return 0;
  if(!await approve((switchOnly?'确认切换至':'确认下载、校验并切换至')+label+'？')){
    console.log('未更改运行版本。'); return 0;
  }
  await manager.confirm(item.token);
  console.log(readState(root).pending?'已准备，等待桌面验证。':'已选定。新 CLI 在下次启动时生效。');
  return 0;
}
