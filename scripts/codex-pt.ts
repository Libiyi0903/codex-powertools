import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readState, verifiedRoot } from './installer/state.ts';

const home=dirname(dirname(fileURLToPath(import.meta.url)));
const linux = process.platform === 'linux';
const usage = [
  linux ? 'Codex Powertools · Linux x64 · 源码 CLI' : 'Codex Powertools · Windows',
  '  codex-pt doctor [--json]                 离线环境检查',
  '  codex-pt dashboard                       交互面板，R 刷新，Q 退出',
  '  codex-pt quota [--details]               额度与重置时间',
  '  codex-pt session [--thread <id>]         绑定会话的用量',
  '  codex-pt usage [--period cycle|today|7d|30d|24h|latest] [--origin all|desktop|cli|unknown]',
  '  codex-pt usage --source workspace        官方工作空间汇总',
  '  codex-pt radar | git status              公共公告或本机仓库',
  linux ? '  codex-pt desktop status [--json]        只读核对官方桌面包和系统入口' :
    '  codex-pt desktop status|start|pause|resume|stop',
  '  codex-pt statusline status|enable|disable',
  ...(linux ? [
    '  codex-pt install --cli [--plan|--apply] [--no-statusline|--replace-statusline]',
    '  codex-pt uninstall [--plan|--apply]     仅卸载 CLI，默认先展示计划',
    '  桌面版请在项目根目录执行 sh ./install.sh --desktop --help。',
    '  单次查询可附加 --json。Linux 使用本机源码更新。',
  ] : [
    '  codex-pt update [--status | --check | --channel main|dev | --switch local|package]',
    '  codex-pt install | uninstall [--apply]   默认先展示计划',
    '  单次查询可附加 --json。交互式更新经确认后才会下载。',
  ]),
].join('\n');

// The command path registered in Codex stays stable across managed upgrades.
// Never run a second bootstrap or send banners down a machine protocol.
export async function main(args:string[],root=home):Promise<number>{
  const [command,...rest]=args;
  if(!command||['-h','--help','help'].includes(command)){console.log(usage);return 0;}
  // The existing package pointers select Windows payloads only. A Linux
  // checkout must never follow a copied .runtime into a Windows package.
  const state=linux ? undefined : readState(root);
  const active=state ? await verifiedRoot(root,state) : root;
  const modulePath=(name:string)=>pathToFileURL(join(active,'scripts',name+'.ts')).href;
  if(command==='--version'||command==='-v'){
    const { baseVersion }=await import('./installer/state.ts');
    console.log(!state||state.active==='source'?baseVersion(root)+' (source)':state.active);return 0;
  }
  if(command==='install'||command==='uninstall'){
    const {setup}=await import(modulePath('installer/setup'));
    return setup(root,command,rest);
  }
  if(command==='statusline'){
    const {statusline}=await import(modulePath('statusline/index'));
    return statusline(rest,root);
  }
  if(command==='update'){
    const {updateCommand}=await import(modulePath('installer/update-cli'));
    return updateCommand(root,rest);
  }
  if(command==='dashboard'&&!rest.includes('--json')&&process.stdout.isTTY&&process.stdin.isTTY){
    const {hint}=await import(modulePath('installer/update-cli'));
    // Never block the interactive dashboard waiting for a network response.
    const {runCli}=await import(modulePath('cli/index'));
    return runCli(args,root,()=>hint(root));
  }
  const {runCli}=await import(modulePath('cli/index'));
  return runCli(args,root);
}
if(import.meta.main) {
  const args=process.argv.slice(2);
  try{process.exitCode=await main(args);}
  catch {
    if(args.includes('--json'))console.log(JSON.stringify({schemaVersion:1,state:'error',source:'powertools',
      observedAt:Date.now(),data:null,reason:'操作未完成，请检查版本、权限或安装状态。'}));
    else if(!args.includes('--hint')&&!args.includes('serve'))console.error('操作未完成，请检查版本、权限或安装状态。');
    process.exitCode=4;
  }
}
