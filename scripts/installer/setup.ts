import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, readFile, unlink, rmdir, rename, rm, link, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { disableStatusline, enableStatusline, inspectStatusline } from '../statusline/index.ts';
import { releases } from '../local-release-store.ts';
import { checkReleases, download, manifestName, validateManifest, type Manifest } from './feed.ts';
import { atomic, desktopInUse, directory, folder, locked, readState, stage, stateFile } from './state.ts';
import { extractFresh, inventory, unpack, verifyFiles } from './archive.ts';
import { approve } from './update-cli.ts';
import { resolveCli } from '../cli/accounts.ts';

const receipt = (root:string)=>join(folder(root),'ownership.json');
const removed = (root:string)=>join(folder(root),'removed');
const marker = 'codex-powertools/windows-v1';
type Ownership={managed:boolean; files?:Record<string,string>; path?:boolean; follow?:boolean; footer?:boolean};
export type Options = {
  apply:boolean; desktop:boolean; cli:boolean; auto:boolean; statusline:boolean; replace:boolean;
  path:boolean; target?:string; archive?:string; manifest?:string; release?:'main'|'dev';
};
export function parseSetup(args:string[]):Options|null{
  const options=new Map<string,string>();
  for(let i=0;i<args.length;i++){
    const key=args[i]!;
    if(options.has(key))return null;
    if(['--archive','--manifest','--target','--release'].includes(key)){
      const v=args[++i];
      if(!v||v.startsWith('--'))return null;
      options.set(key,v);
    }else if(['--plan','--apply','--cli','--desktop','--no-auto-follow','--add-to-path','--no-statusline','--replace-statusline'].includes(key)){
      options.set(key,'yes');
    }else return null;
  }
  const has=(key:string)=>options.has('--'+key);
  const release=options.get('--release');
  if(has('apply')&&has('plan') || has('no-statusline')&&has('replace-statusline') ||
    release&&(!['main','dev'].includes(release)||has('archive'))||has('manifest')&&!has('archive')||
    has('target')&&!has('archive')&&!release)return null;
  return { apply:has('apply'),desktop:has('desktop')||!has('cli'),cli:has('cli')||!has('desktop'),
    auto:!has('no-auto-follow'),statusline:!has('no-statusline'),replace:has('replace-statusline'),
    path:has('add-to-path'),target:options.get('--target'),archive:options.get('--archive'),
    manifest:options.get('--manifest'),release:release as Options['release'] };
}
function powershell(args:string[],root:string) {
  const exe=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  return spawnSync(exe,['-NoProfile','-NonInteractive',...args],{cwd:root,encoding:'utf8',windowsHide:true,
    env:{...process.env,POWERTOOLS_SETUP_ROOT:root},timeout:30000});
}
function pathEntry(root:string,add:boolean){
  if(root.includes(';')||root.includes('%'))throw new Error('不支持此 PATH 目录');
  const result=powershell(['-Command',[
    "$ErrorActionPreference='Stop'",
    "$p=[Environment]::GetEnvironmentVariable('Path','User')",
    "$root=$env:POWERTOOLS_SETUP_ROOT",
    add?"if (($p -split ';') -contains $root) { exit 2 }":"if (($p -split ';') -notcontains $root) { exit 2 }",
    add?"$n=if ($p) { $p+';'+$root } else { $root }":"$n=(($p -split ';') | Where-Object { $_ -ne $root }) -join ';'",
    "[Environment]::SetEnvironmentVariable('Path',$n,'User')",
  ].join('\n')],root);
  if(result.status!==0&&result.status!==2)throw new Error('无法写入用户 PATH');
  return result.status===0;
}
function follow(root:string,enable:boolean){
  const previous=enable&&powershell(['-Command',[
    "$ErrorActionPreference='Stop'",
    ". (Join-Path $env:POWERTOOLS_SETUP_ROOT 'scripts\\manage-desktop-auto-follow.ps1')",
    'Get-PowertoolsLoginKind (Get-PowertoolsLoginSpec)',
  ].join('\n')],root);
  if(previous && (previous.status!==0 || !['ours','absent','legacy'].includes(previous.stdout.trim()))) {
    throw new Error('无法确认原有启动项归属，未修改登录项');
  }
  const result=powershell(['-File',join(root,'scripts','control-desktop-plugin.ps1'),'-Action',enable?'AutoOn':'AutoOff'],root);
  if(result.status!==0)throw new Error('自动挂载设置未完成，请核对同名启动项及客户端安装');
  return previous && previous.stdout.trim()==='absent';
}
function components(options:Options):('desktop'|'cli')[]{
  const list:('desktop'|'cli')[]=[];
  if(options.desktop)list.push('desktop');
  if(options.cli)list.push('cli');
  return list;
}
function validateTarget(target:string){
  if(target.startsWith('\\\\') || !/^[a-z]:\\/i.test(target) || /[%;]/.test(target))throw new Error('请选择本机用户目录');
  for(let p=target;;p=dirname(p)) {
    if(existsSync(p)&&!lstatSync(p).isDirectory())throw new Error('安装目录存在文件或重定向');
    if(p===dirname(p))break;
  }
}

function reusable(root:string) {
  try {
    return [root,join(root,'.runtime'),folder(root)].every(p=>lstatSync(p).isDirectory()) &&
      lstatSync(removed(root)).isFile() && readFileSync(removed(root),'utf8')===marker &&
      ![join(root,'.git'),stateFile(root),receipt(root)].some(p=>existsSync(p));
  } catch { return false; }
}

// Only an explicitly uninstalled location can be reused. Never move the
// user's directory or replace an existing file, even in a partially used tree.
async function restoreAt(temp:string,root:string) {
  const paths=(await readdir(temp)).filter(p=>p!=='.runtime');
  const data=join('.runtime','powertools');
  // A previous desktop may have left its public cache behind. Merge only
  // these known parent paths, never pre-existing src or scripts directories.
  const slot=join(data,'versions',readState(temp).active);
  const parents=new Set([join(data,'versions'),slot,join(slot,'.runtime')]);
  async function add(relative:string){
    const existing=lstatSync(join(root,relative),{throwIfNoEntry:false});
    if(!existing){paths.push(relative);return;}
    if(!existing.isDirectory()||!parents.has(relative))throw new Error('目标中有同名文件，未覆盖');
    if(relative===join(slot,'.runtime')&&['ready','accepted','rejected','release.lock'].some(
      name=>existsSync(join(root,relative,name))))throw new Error('原版本快照尚未清理');
    for(const child of await readdir(join(temp,relative)))await add(join(relative,child));
  }
  await add(join(data,'versions'));
  paths.push(join(data,'ownership.json'),join(data,'state.json'));
  if(!reusable(root)||paths.some(p=>lstatSync(join(root,p),{throwIfNoEntry:false}))) {
    throw new Error('目标中有同名文件，未覆盖');
  }
  const undo:(()=>Promise<void>)[]=[];
  try{
    for(const path of paths){
      const src=join(temp,path), dest=join(root,path);
      if(lstatSync(src).isDirectory()){
        await rename(src,dest);
        undo.push(()=>rename(dest,src));
      }else{
        await link(src,dest);
        undo.push(()=>unlink(dest));
      }
    }
    await unlink(removed(root));
  }catch(error){
    for(const revert of undo.reverse())await revert().catch(()=>{});
    throw error;
  }
}

export async function installArchive(target:string,info:Manifest,bytes:Buffer,parts:('desktop'|'cli')[]){
  const m=validateManifest(info);
  const files=unpack(bytes,m);
  const reinstall=existsSync(target);
  if(reinstall&&!reusable(target))throw new Error('目标已存在，禁止覆盖');
  await mkdir(dirname(target),{recursive:true});
  const temp=target+'.partial-'+randomUUID();
  try{
    // The original copy is a stable bootstrap. Runtime and its pointers are
    // per-version so a new download can never overwrite a running worker.
    await extractFresh(temp,files);
    const ownership:Ownership={managed:true,files:inventory(files)};
    await verifyFiles(temp,ownership.files!);
    await locked(temp,async state=>{
      await stage(temp,state,m,bytes);
      state.active=m.version;state.channel=m.channel;state.managed=true;state.components=parts;
      await atomic(receipt(temp),JSON.stringify(ownership));
    });
    if(reinstall)await restoreAt(temp,target);
    else await rename(temp,target);
    return ownership;
  }finally{await rm(temp,{recursive:true,force:true});}
}

async function removeFiles(root:string,files:Record<string,string>){
  const dirs=new Set<string>();
  for(const name of Object.keys(files)){
    const file=join(root,name);
    await unlink(file);
    for(let dir=dirname(file);dir!==root&&dir!==dirname(dir);dir=dirname(dir))dirs.add(dir);
  }
  for(const dir of [...dirs].sort((a,b)=>b.length-a.length))await rmdir(dir).catch(()=>{});
}

// Never recursively remove an existing install, a source checkout or any
// user's data. Remove only inventoried files whose bytes still match.
export async function uninstall(root:string,apply:boolean){
  if(!existsSync(receipt(root))){console.error('未找到本安装器的清单，未删除任何内容。');return 3;}
  if(!apply)return removeInstallation(root,false);
  return locked(root,async()=>removeInstallation(root,true));
}

async function removeInstallation(root:string,apply:boolean){
  const own:Ownership=JSON.parse(await readFile(receipt(root),'utf8'));
  const s=readState(root);
  if(!!s.managed!==own.managed||s.managed&&(!own.files||existsSync(join(root,'.git'))))throw new Error('卸载清单不匹配');
  console.log('移除 Powertools 自有注册与安装文件，保留官方应用、账号、对话、源码和个人设置。');
  console.log((own.managed?'托管安装':'源码安装')+' · '+root+' · '+s.components.join(' + '));
  console.log('已登记的发行包 '+(Object.keys(s.packages).join('、')||'无'));
  if(!apply)return 0;
  if(s.pending||desktopInUse(root)){console.error('桌面仍在使用。请等正常退出后再卸载，当前窗口未变更。');return 3;}
  if(own.managed)await verifyFiles(root,own.files!);
  for(const [key,item] of Object.entries(s.packages))await verifyFiles(directory(root,key),item.files);
  if(own.footer || own.managed && (await inspectStatusline(root)).state==='registered'){
    const result=await disableStatusline(root);
    if(result.state==='conflict'){console.error(result.reason);return 3;}
  }
  if(own.follow)follow(root,false);
  if(own.path)pathEntry(root,false);
  for(const [key,item] of Object.entries(s.packages)){
    const slot=directory(root,key);
    const builds=releases(slot);
    // Snapshots contain copies of the executable files. Only remove verified
    // immutable snapshots, never an arbitrary path supplied by a pointer.
    const keys=new Set<string>();
    for(const pointer of ['accepted','ready','rejected']){
      const file=join(slot,'.runtime',pointer);
      const key=(await readFile(file,'utf8').catch(()=>'')).trim();
      if(key&&await builds.resolve(key)){keys.add(key);await unlink(file);}
    }
    for(const key of keys) {
      const snap=join(slot,'.runtime',key);
      const snapshot=Object.fromEntries(Object.entries(item.files).filter(([f])=>f.startsWith('src/')).map(([f,v])=>[f.slice(4),v]));
      await removeFiles(snap,snapshot);
      await rmdir(snap).catch(()=>{});
      await unlink(snap+'.manual').catch(()=>{});
    }
    await rmdir(join(slot,'.runtime')).catch(()=>{});
    await removeFiles(slot,item.files);
    await rmdir(slot).catch(()=>{});
  }
  if(own.managed)await removeFiles(root,own.files!);
  await unlink(receipt(root));
  if(existsSync(stateFile(root)))await unlink(stateFile(root));
  await rmdir(join(folder(root),'versions')).catch(()=>{});
  if(own.managed)await atomic(removed(root),marker);
  console.log('已按清单卸载。未列入清单的文件已保留。');
  return 0;
}

export async function setup(root:string,command:string,args:string[]){
  const o=parseSetup(args);
  if(!o||command==='uninstall'&&args.some(a=>!['--apply','--plan'].includes(a)))return 2;
  if(process.platform==='linux'){
    const {linuxSetup}=await import('./linux-cli.ts');
    return linuxSetup(root,command,o);
  }
  if(command==='uninstall')return uninstall(root,o.apply);
  const packaged=!!(o.archive||o.release);
  const target=packaged?resolve(o.target??join(process.env.LOCALAPPDATA??homedir(),'CodexPowertools')):root;
  if(process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])<24){
    console.error('当前安装器要求 Windows x64 和 Node.js 24 或更高版本。');return 3;
  }
  validateTarget(target);
  const busyMessage='桌面仍在使用。请等正常退出后再安装，当前窗口未变更。';
  if(o.apply&&desktopInUse(target)){console.error(busyMessage);return 3;}
  const footer=o.cli&&o.statusline?await inspectStatusline(target):undefined;
  const app=o.desktop&&powershell(['-Command',[
    '$packages=@(Get-AppxPackage -Name OpenAI.Codex)',
    "if ($packages.Count -ne 1 -or !(Test-Path -LiteralPath (Join-Path $packages[0].InstallLocation 'app\\ChatGPT.exe') -PathType Leaf)) { exit 2 }",
    '$packages[0].PackageFamilyName',
  ].join('\n')],root);
  const appFound=!app||app.status===0&&app.stdout.trim()==='OpenAI.Codex_2p2nqsd0c76g0';
  const cliFound=resolveCli();
  const gitFound=spawnSync('git',['--version'],{windowsHide:true}).status===0;
  console.log('Windows x64 · '+components(o).join(' + ')+' · '+(packaged?'发行包':'本地源码'));
  console.log('目标目录 '+target);
  console.log('Node.js '+process.version+' · Git '+(gitFound?'可用':'缺失，请自行安装 Git for Windows'));
  if(!appFound)console.log('未验证官方桌面安装，请在 Microsoft Store 安装，或仅选择 -Cli。');
  else if(o.desktop)console.log('已找到官方桌面安装。挂载和交互需要另行验证。');
  if(o.cli&&cliFound)console.log('Codex CLI · '+(cliFound.kind==='desktop-bundled'?'桌面随附版，请在日常终端另行检查 codex --version':'独立版')+' · 尚未核验底栏渲染');
  if(o.cli&&!cliFound)console.log('未找到 Codex CLI，请按官方说明安装。独立查询部分可用，暂不启用底栏。');
  if(footer)console.log('底栏 · '+footer.reason);
  console.log('自动挂载 '+(o.desktop&&o.auto?'为当前用户启用':'不变')+' · 用户 PATH '+(o.path?'添加安装目录':'不变'));
  if(o.archive){
    const m=validateManifest(JSON.parse(await readFile(o.manifest??join(dirname(o.archive),manifestName),'utf8')));
    unpack(await readFile(o.archive),m);
    console.log('离线校验仅核对清单与压缩包。请先确认二者来自受信任的同一发行版本。');
    console.log('安装包 v'+m.version+' · '+m.sha256);
  }
  if(!appFound)return 3;
  if(packaged&&existsSync(target)&&!reusable(target)){
    console.error('目标已存在，请用现有安装的 update 命令或选择新的空路径。');return 3;
  }
  // Recheck after preflight in case the desktop started while it was running.
  const live=desktopInUse(target);
  if(live)console.log(busyMessage);
  if(!o.apply){console.log('仅预检。添加 -Apply 后才写入，未安装或升级依赖。');return 0;}
  if(live)return 3;
  let ownership:Ownership;
  if(packaged){
    const m=o.release?await checkReleases(o.release):validateManifest(JSON.parse(await readFile(o.manifest??join(dirname(o.archive!),manifestName),'utf8')));
    if(!m){console.error('未找到可用的 Windows 发行包。');return 3;}
    if(o.release&&!await approve('确认下载并安装 v'+m.version+' ('+m.size+' bytes)？'))return 3;
    const bytes=o.archive?await readFile(o.archive):await download(m);
    ownership=await installArchive(target,m,bytes,components(o));
  }else{
    if(!existsSync(join(root,'.git'))||readState(root).managed){console.error('当前目录不是源码仓库。请指定 -Archive 和官方发行清单。');return 3;}
    if(o.desktop){
      if(!existsSync(join(root,'node_modules','typescript','bin','tsc'))){
        console.error('缺少开发依赖，请自行执行 npm.cmd ci --ignore-scripts。');return 3;
      }
      const store=releases(root),hash=await store.fingerprint();
      for(const check of [[join(root,'node_modules','typescript','bin','tsc'),'--noEmit'],
        ['--test','tests/unit/*.test.ts','tests/integration/*.test.ts','tests/integration/*.test.mjs']]){
        if(spawnSync(process.execPath,check,{cwd:root,stdio:'inherit',windowsHide:true}).status!==0)return 4;
      }
      await store.publish(hash);
    }
    ownership=existsSync(receipt(root))?JSON.parse(await readFile(receipt(root),'utf8')):{managed:false};
    await locked(root,async state=>{
      const installed=existsSync(receipt(root));
      const desktopPresent=['accepted','ready'].some(k=>existsSync(join(root,'.runtime',k)));
      state.components=installed?[...new Set([...state.components,...components(o)])]:components(o);
      if(desktopPresent && !state.components.includes('desktop'))state.components.unshift('desktop');
      await atomic(receipt(root),JSON.stringify(ownership));
    });
  }
  const save=()=>atomic(receipt(target),JSON.stringify(ownership));
  let result=0;
  if(footer&&cliFound){
    const replace=o.replace||footer.state==='custom'&&await approve('已存在自定义底栏，确认改用 Powertools 并保留恢复入口？');
    const selected=await enableStatusline(target,replace);
    console.log(selected.reason);
    if(selected.state==='registered'&&footer.state!=='registered'){
      ownership.footer=true;await save();
    }else if(!['registered','custom','blocked'].includes(selected.state))result=5;
  }
  if(o.path&&pathEntry(target,true)){ownership.path=true;await save();}
  if(o.desktop&&o.auto){
    if(follow(target,true)){ownership.follow=true;await save();}
  }
  console.log('已安装 · '+join(target,'codex-pt.cmd')+' doctor');
  return result;
}
