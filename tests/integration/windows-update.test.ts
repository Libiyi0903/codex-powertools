import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { gitAt, makeRepo } from '../fixtures/git-fixtures.ts';
import { createAssistant } from '../../scripts/desktop-plugin-runtime.ts';
import { desktopReady } from '../../scripts/desktop-plugin-host.ts';
import { project, releases } from '../../scripts/local-release-store.ts';
import { watchControl } from '../../scripts/watch-local-updates.ts';
import { buildPackage } from '../../scripts/release/package.ts';
import { UpdateCenter, recover } from '../../scripts/installer/center.ts';
import { checkTtl } from '../../src/backend/maintenance/check-cache.ts';
import { asset, checkReleases, manifestName, sha256, UpdateError, RateLimitError, type Transport, type Manifest } from '../../scripts/installer/feed.ts';
import { hint, updateCommand } from '../../scripts/installer/update-cli.ts';
import { unpack } from '../../scripts/installer/archive.ts';
import { begin, directory, finish, folder, locked, readState, stateFile, verifiedRoot } from '../../scripts/installer/state.ts';
import { installArchive, uninstall } from '../../scripts/installer/setup.ts';

const release = (v:string) => ({tag_name:'v'+v, draft:false, prerelease:v.includes('-'),
  assets:[{name:asset},{name:manifestName}]});
const packet=()=>buildPackage(project,'0.5.1','d'.repeat(40),'Windows 桌面与 CLI');
function remote(manifest:Manifest,archive:Buffer) {
  const calls:string[]=[];
  const get:Transport=async url=>{
    calls.push(url);
    if (url.includes('api.github.com/')) return Buffer.from(JSON.stringify([release(manifest.version)]));
    if (url.endsWith(manifestName))return Buffer.from(JSON.stringify(manifest));
    if (url.endsWith(asset))return archive;
    throw new Error('unexpected');
  };
  return {calls,get};
}
test('offline, empty channel, later and noninteractive CLI never download or change the selected version',async t=>{
  const root=await tempdir(t), pkg=await packet();
  const offline:Transport=async()=>{throw new Error('network offline')};
  const empty=new UpdateCenter(root,async url=>{
    if(url.includes('/latest/download/')) throw new UpdateError('http','HTTP 404');
    return Buffer.from('[]');
  });
  await empty.check();
  assert.equal(empty.view().phase,'current');
  assert.match(empty.view().message!,/尚无/);
  const failure=new UpdateCenter(root,offline);
  await failure.check();
  assert.equal(failure.view().phase,'error');
  assert.equal(await hint(root,offline),'');
  const {get,calls}=remote(pkg.manifest,pkg.archive);
  const live=new UpdateCenter(root,get);
  await live.check();
  const id=live.view().available!.token;
  await live.act('pt:later');
  await assert.rejects(live.confirm(id));
  assert.equal(live.view().deferred,true);
  assert.equal(live.view().available?.version,'0.5.1');
  assert.notEqual(live.view().available?.token,id);
  assert.equal(await hint(root,get),'');
  assert.equal(calls.length,1);
  assert.match(await hint(await tempdir(t),get),/^Powertools 正式版 v0\.5\.1 可用 · 运行 codex-pt update 查看$/);
  const lines:string[]=[];
  t.mock.method(console,'log',(value:string)=>lines.push(value));
  assert.equal(await updateCommand(root,['--json'],get),0);
  assert.equal(lines.length,1);
  assert(!lines[0]!.includes('token'));
  assert.equal(JSON.parse(lines[0]!).data.available.version,'0.5.1');
  if(!process.stdin.isTTY || !process.stdout.isTTY){
    assert.equal(await updateCommand(root,[],get),0);
    assert.match(lines.at(-1)!,/未更改/);
  }
  assert(!existsSync(stateFile(root)));
  assert(!calls.some(url=>url.endsWith('.zip')));
});

test('source at or beyond the release stays current without losing an explicit package switch',async t=>{
  const root=await tempdir(t);
  const git=await makeRepo(root);
  git('switch','-c','biyi');
  await writeFile(join(root,'package.json'),'{"version":"0.5.0"}');
  const pkg=await buildPackage(project,'0.5.2',git('rev-parse','HEAD'));
  const {get,calls}=remote(pkg.manifest,pkg.archive);
  const desktop=new UpdateCenter(root,get,{});
  await desktop.pulse();
  const initial=desktop.view();
  assert.equal(initial.phase,'current');
  assert.equal(initial.activeVersion,'0.5.0');
  assert.equal(initial.available,undefined);
  assert.equal(initial.sourcePackage?.version,'0.5.2');
  assert.match(initial.message!,/本地源码已包含.*0\.5\.2/);
  git('commit','--allow-empty','-m','new local work');
  await writeFile(join(root,'base.txt'),'uncommitted work');
  const cached=new UpdateCenter(root,get);
  await cached.check('auto');
  assert.equal(cached.view().cached,true);
  assert.equal(cached.view().phase,'current');
  assert.equal(await hint(root,get),'');
  assert.equal(calls.length,1,'no download or second lookup');
  const lines:string[]=[];
  t.mock.method(console,'log',(value:string)=>lines.push(value));
  assert.equal(await updateCommand(root,['--check','--json'],get),0);
  const result=JSON.parse(lines[0]!);
  assert.equal(result.state,'current');
  assert.equal(result.data.available,undefined);
  assert.equal(result.data.sourcePackage.version,'0.5.2');
  assert.equal(result.data.sourcePackage.token,undefined);
  if(!process.stdin.isTTY||!process.stdout.isTTY){
    assert.equal(await updateCommand(root,[],get),0);
    assert.match(lines.at(-1)!,/未更改/);
  }
  assert.equal(calls.some(url=>url.endsWith(asset)),false);
  await desktop.check();
  assert.equal(desktop.view().available,undefined);
  await assert.rejects(desktop.confirm(initial.sourcePackage!.token));
  await desktop.confirm(desktop.view().sourcePackage!.token);
  assert.equal(readState(root).active,'0.5.2');
  assert.equal(calls.filter(url=>url.endsWith(asset)).length,1);
  assert.equal(await readFile(join(root,'base.txt'),'utf8'),'uncommitted work');
  pkg.manifest.version='0.5.3';
  await desktop.check();
  assert.equal(desktop.view().available?.version,'0.5.3','package mode still uses its installed version');
});

test('matching source and release versions keep the manual download until the package is installed',async t=>{
  const root=await tempdir(t);
  const git=await makeRepo(root);
  git('switch','-c','biyi');
  await writeFile(join(root,'package.json'),'{"version":"0.5.2"}');
  const pkg=await buildPackage(project,'0.5.2',git('rev-parse','HEAD'));
  const {get,calls}=remote(pkg.manifest,pkg.archive);
  const center=new UpdateCenter(root,get,{});
  await center.pulse();
  assert.equal(center.view().phase,'current');
  assert.equal(center.view().available,undefined);
  assert.equal(center.view().sourcePackage?.version,'0.5.2');
  assert.equal(await hint(root,get),'');
  assert.equal(calls.length,1);
  await locked(root,async s=>{
    s.packages['0.5.2']={info:pkg.manifest,files:{'scripts/codex-pt.ts':'sha'}};
  });
  await center.check('auto');
  assert.equal(center.view().phase,'current');
  assert.equal(center.view().sourcePackage,undefined);
  assert.equal(center.view().alternate?.version,'0.5.2');
  assert.equal(calls.length,1);
});

test('check inclusion against the current worktree on cache hits, never an unrelated ref or missing commit',async t=>{
  const root=await tempdir(t), linked=join(root,'linked');
  const git=await makeRepo(root,linked);
  git('commit','--allow-empty','-m','new release');
  const pkg=await buildPackage(project,'0.5.2-beta.5',git('rev-parse','HEAD'));
  const {get,calls}=remote(pkg.manifest,pkg.archive);
  const center=new UpdateCenter(linked,get);
  await center.channel('dev');
  await center.check();
  assert.equal(center.view().available?.version,pkg.manifest.version);
  assert.match(await hint(linked,get),/测试版 v0\.5\.2-beta\.5/);
  gitAt(linked,'merge','--ff-only','main');
  const before=calls.length;
  await center.check('auto');
  assert.equal(center.view().cached,true);
  assert.equal(center.view().available,undefined);
  assert.equal(await hint(linked,get),'');
  assert.equal(calls.length,before);
  pkg.manifest.commit='f'.repeat(40);
  await center.check();
  assert.equal(center.view().phase,'ready');
  assert.equal(center.view().sourcePackage,undefined);
  assert.equal(calls.some(url=>url.endsWith(asset)),false);
});

test('stable ignores Beta and dev selects a newer stable fix over an older Beta',async ()=>{
  const {manifest}=await packet();
  const candidates=['0.5.2-beta.10','0.5.2-beta.9','0.5.1'];
  const transport:Transport=async url=>{
    if(url.includes('api.github.com'))return Buffer.from(JSON.stringify(candidates.map(release)));
    const version=url.includes('/latest/download/')?'0.5.1':candidates.find(v=>url.includes('/v'+v+'/'))!;
    return Buffer.from(JSON.stringify({...manifest,version,channel:version.includes('-')?'dev':'main'}));
  };
  assert.equal((await checkReleases('main',transport))?.version,'0.5.1');
  assert.equal((await checkReleases('dev',transport))?.version,'0.5.2-beta.10');
  candidates.push('0.5.2');
  assert.equal((await checkReleases('dev',transport))?.version,'0.5.2');
});

test('auto checks reuse only the matching channel, manual checks refresh, later only hides that release',async t=>{
  const root=await tempdir(t), pkg=await packet();
  const {get,calls}=remote(pkg.manifest,pkg.archive);
  const first=new UpdateCenter(root,get);
  await Promise.all([first.check('auto'),first.check('auto')]);
  assert.equal(calls.length,1);
  const cached=new UpdateCenter(root,get);
  await cached.check('auto');
  assert.equal(cached.view().cached,true);
  assert.equal(cached.view().checkedAt,first.view().checkedAt);
  assert.equal(calls.length,1);
  await cached.act('pt:later:9.9.9');
  assert.equal(cached.view().deferred,false);
  await cached.act('pt:later:0.5.1');
  await cached.act('pt:check');
  assert.equal(calls.length,2);
  assert.equal(cached.view().deferred,true);
  pkg.manifest.version='0.5.2';
  await cached.act('pt:check');
  assert.equal(cached.view().deferred,false);
  assert.equal(cached.view().available?.version,'0.5.2');
  await cached.channel('dev');
  await cached.check('auto');
  assert.equal(cached.view().cached,false);
  assert.equal(calls.length,5);
  const path=join(folder(root),'check-dev.json');
  const saved=JSON.parse(await readFile(path,'utf8'));
  assert.equal(JSON.stringify(saved).includes('token'),false);
  await writeFile(path,JSON.stringify({...saved,checkedAt:Date.now()-13*3600000}));
  await cached.check('auto');
  assert.equal(calls.length,7);
  await writeFile(path,'broken');
  await cached.check('auto');
  assert.equal(calls.length,9);
  assert(!calls.some(url=>url.endsWith('.zip')));
});

test('a deferral outlives an older check cache but permits a fresh manual confirmation',async t=>{
  const root=await tempdir(t), {manifest,archive}=await packet();
  const {get,calls}=remote(manifest,archive);
  const options={clientVersion:'26.1218.6710.0'};
  const center=new UpdateCenter(root,get,options);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await center.pulse();
  const old=center.view().available!.token;
  now+=60000;
  await center.act(`pt:later:${manifest.version}`);
  assert.equal(center.view().deferred,true);
  await assert.rejects(center.confirm(old),/重新确认/);
  now+=checkTtl-60000;
  const restarted=new UpdateCenter(root,get,options);
  await restarted.pulse();
  assert.equal(restarted.view().cached,false);
  assert.equal(restarted.view().deferred,true);
  assert.equal(calls.length,2);
  const previous=restarted.view().available!.token;
  await restarted.act('pt:check');
  assert.equal(restarted.view().deferred,true);
  await assert.rejects(restarted.confirm(previous),/重新确认/);
  assert.equal(calls.filter(url=>url.endsWith(asset)).length,0);
  await restarted.confirm(restarted.view().available!.token);
  assert.equal(calls.filter(url=>url.endsWith(asset)).length,1);
  assert.equal(readState(root).active,manifest.version);
});

test('a failed deferral write warns the user and a manual recheck cannot silently re-enable auto-install',async t=>{
  const root=await tempdir(t), {manifest,archive}=await packet();
  const {get}=remote(manifest,archive);
  const center=new UpdateCenter(root,get,{clientVersion:'26.1218.6710.0'});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await center.pulse();
  await mkdir(join(folder(root),'later-main.json'));
  await center.act(`pt:later:${manifest.version}`);
  assert.equal(center.view().deferred,true);
  assert.match(center.view().message!,/未能保存/);
  await center.act('pt:check');
  assert.equal(center.view().deferred,true);
  now+=checkTtl;
  assert.equal(center.view().deferred,false);
});

test('a rate limit survives new processes, uses the alternate source, and never disables a healthy stable channel',async t=>{
  const root=await tempdir(t), {manifest}=await packet();
  const retryAt=Date.now()+60000;
  let api=0,atom=0,fail=false;
  const get:Transport=async url=>{
    if(url.includes('api.github.com/')){api++;throw new RateLimitError(retryAt);}
    if(url.endsWith('.atom')){
      atom++;
      if(fail)throw new Error('private diagnostics');
      return Buffer.from('<feed><entry><link href="https://github.com/Libiyi0903/codex-powertools/releases/tag/v0.5.1"/></entry></feed>');
    }
    return Buffer.from(JSON.stringify(manifest));
  };
  const center=new UpdateCenter(root,get);
  await center.channel('dev');
  await center.check();
  assert.match(center.view().message!,/限流.*订阅/);
  assert.equal(center.view().available?.version,'0.5.1');
  fail=true;
  await center.check();
  assert.equal(center.view().phase,'error');
  assert.equal(center.view().retryAt,undefined);
  assert.ok(center.view().message?.includes(new Date(retryAt).toLocaleString('zh-CN',{hour12:false})));
  assert.match(center.view().message!,/限流.*手动重试/);
  const second=new UpdateCenter(root,get);
  await second.check('auto');
  assert.equal(second.view().cached,true);
  assert.deepEqual([api,atom],[1,2]);
  fail=false;
  await second.act('pt:check');
  assert.equal(second.view().phase,'ready');
  assert.deepEqual([api,atom],[1,3]);
  await second.channel('main');
  await second.check('auto');
  assert.equal(second.view().phase,'ready');
  assert.equal(second.view().retryAt,undefined);
  assert.equal(api,1);
});

test('web throttling pauses manual and automatic requests until the server reset time',async t=>{
  const root=await tempdir(t),{manifest}=await packet();
  let now=Date.now(),web=0;
  const until=now+60000;
  t.mock.method(Date,'now',()=>now);
  const get:Transport=async url=>{
    if(url.includes('api.github.com/'))throw new Error('unavailable');
    web++;
    if(now<until)throw new RateLimitError(until);
    return Buffer.from(JSON.stringify(manifest));
  };
  const center=new UpdateCenter(root,get);
  await center.check();
  assert.equal(center.view().retryAt,until);
  assert.match(center.view().message!,/上限.*重试/);
  await center.act('pt:check');
  await new UpdateCenter(root,get).check('auto');
  assert.equal(web,1);
  now=until+1;
  await center.act('pt:check');
  assert.equal(web,2);
  assert.equal(center.view().phase,'ready');
  assert.equal(center.view().retryAt,undefined);
});

test('retiring a compatible worker cancels an in-flight installation and drains its lock',async t=>{
  const root=await tempdir(t), {manifest}=await packet();
  const entered=Promise.withResolvers<void>();
  const get:Transport=async(url,_limit,_timeout,signal)=>{
    if(!url.endsWith(asset))return Buffer.from(JSON.stringify(manifest));
    assert.ok(signal);
    entered.resolve();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('cancelled'))));
  };
  const center=new UpdateCenter(root,get);
  await center.check();
  const action=center.act(`pt:confirm:${center.view().available!.token}`);
  await entered.promise;
  await center.close();
  assert(!existsSync(join(folder(root),'install.lock')));
  assert.equal(readState(root).active,'source');
  await action;
});

test('source uninstall preserves the checkout without requiring a version override',async t=>{
  const root=await tempdir(t);
  await mkdir(folder(root),{recursive:true});
  await mkdir(join(root,'.git'));
  await writeFile(join(root,'personal.txt'),'preserve');
  await writeFile(join(folder(root),'ownership.json'),JSON.stringify({managed:false}));
  assert.equal(await uninstall(root,true),0);
  assert(existsSync(join(root,'.git')));
  assert.equal(await readFile(join(root,'personal.txt'),'utf8'),'preserve');
});

test('desktop and CLI pin one update, never download without confirmation or overwrite source', async t=>{
  const root=await tempdir(t), pkg=await packet();
  const {calls,get}=remote(pkg.manifest,pkg.archive);
  const one=new UpdateCenter(root,get), two=new UpdateCenter(root,get);
  await Promise.all([one.check(),one.check(),two.check()]);
  assert.equal(one.view().phase,'ready');
  assert.equal(calls.length,2);
  assert.equal(calls.filter(x=>x.endsWith('.zip')).length,0);
  assert.equal(existsSync(join(root,'.runtime','ready')),false);
  const first=one.view().available!, second=two.view().available!;
  const result=await Promise.allSettled([one.confirm(first.token),two.confirm(second.token)]);
  assert.equal(result.filter(p=>p.status==='fulfilled').length,1);
  assert.equal(calls.filter(x=>x.endsWith('.zip')).length,1);
  const state=readState(root);
  assert.equal(state.active,'0.5.1');
  assert.equal(existsSync(join(root,'.runtime','ready')),false);
  const dir=await verifiedRoot(root,state);
  assert.equal(dir,directory(root,state.active));
  assert.ok(await releases(dir).initial(true));
  assert.equal(await watchControl(root).gate(),'wait');
  await writeFile(join(dir,'scripts','codex-pt.ts'),'changed');
  await assert.rejects(verifiedRoot(root,state));
});
test('recheck invalidates old confirmations, changing feed or package cannot replace running code',async t=>{
  const root=await tempdir(t), pkg=await packet();
  const copy={...pkg.manifest};
  const {get,calls}=remote(copy,pkg.archive);
  const center=new UpdateCenter(root,get);
  await center.check();
  const original=center.view().available!;
  await center.act('pt:channel:dev');
  assert.equal(center.view().channel,'dev');
  await assert.rejects(center.confirm(original.token));
  await center.check();
  const shown=center.view().available!;
  copy.notes='new terms';
  await assert.rejects(center.confirm(shown.token));
  assert(!calls.some(c=>c.endsWith('.zip')));
  await center.check();
  const current=center.view().available!;
  pkg.archive[0]=0;
  await assert.rejects(center.confirm(current.token));
  assert.equal(readState(root).active,'source');
});
test('desktop settings ignore retired terminal display actions from older clients',async t=>{
  const root=await tempdir(t);
  const center=new UpdateCenter(root);
  await center.act('pt:density:detail' as Parameters<UpdateCenter['act']>[0]);
  assert.ok(!('density' in center.view()));
  assert.equal(existsSync(join(root,'.runtime','cli-density')),false);
});
test('verified installer works without node_modules, keeps ownership boundaries and unrelated files',async t=>{
  const home=await tempdir(t), root=join(home,'with spaces'), pkg=await packet();
  const files=unpack(pkg.archive,pkg.manifest);
  assert.ok(files.has('scripts/statusline/index.ts'));
  assert.ok(files.has('scripts/cli/index.ts'));
  assert(![...files.keys()].some(f=>f.includes('.runtime')||f.includes('node_modules')));
  await installArchive(root,pkg.manifest,pkg.archive,['desktop','cli']);
  assert.ok((await desktopReady(root)).request);
  const cli=(...args:string[])=>execFileSync(process.execPath,[join(root,'scripts','codex-pt.ts'),...args],
    {cwd:home,encoding:'utf8',windowsHide:true,env:{...process.env,CODEX_HOME:join(home,'isolated')}}).trim();
  assert.equal(cli('--version'),'0.5.1');
  assert.equal(JSON.parse(cli('update','--status','--json')).data.activeVersion,'0.5.1');
  assert.equal(JSON.parse(cli('doctor','--json')).data.runtime,'verified');
  assert.equal(existsSync(join(root,'node_modules')),false);
  await writeFile(join(root,'personal.txt'),'stay');
  const cache=join(directory(root,pkg.manifest.version),'.runtime','public-radar.json');
  await writeFile(cache,'{}');
  await writeFile(join(root,'.runtime','cli-density'),'detail');
  await assert.rejects(installArchive(root,pkg.manifest,pkg.archive,['cli']));
  assert.equal(await uninstall(root,false),0);
  assert.equal(await uninstall(root,true),0);
  assert.equal(await readFile(join(root,'personal.txt'),'utf8'),'stay');
  assert(!existsSync(join(root,'scripts','codex-pt.ts')));
  assert(!existsSync(stateFile(root)));
  await writeFile(join(root,'install.ps1'),'personal');
  await assert.rejects(installArchive(root,pkg.manifest,pkg.archive,['cli']));
  assert.equal(await readFile(join(root,'install.ps1'),'utf8'),'personal');
  await unlink(join(root,'install.ps1'));
  await installArchive(root,pkg.manifest,pkg.archive,['cli']);
  assert.equal(cli('--version'),'0.5.1');
  assert.equal(await readFile(join(root,'.runtime','cli-density'),'utf8'),'detail');
  assert.equal(JSON.parse(cli('statusline','status','--json')).data.mode,'standard');
  assert.equal(await readFile(cache,'utf8'),'{}');
  assert.equal(await readFile(join(root,'personal.txt'),'utf8'),'stay');
  await assert.rejects(desktopReady(root));
});
test('Windows installer command plans, installs CLI only and uninstalls in an isolated directory',
    {skip:process.platform!=='win32'},async t=>{
  const work=await tempdir(t), target=join(work,'CLI install'), home=join(work,'config');
  const pkg=await packet();
  await writeFile(join(work,asset),pkg.archive);
  await writeFile(join(work,manifestName),JSON.stringify(pkg.manifest));
  const run=(base:string,...args:string[])=>execFileSync('powershell.exe',
    ['-NoProfile','-NonInteractive','-File',join(base,'install.ps1'),...args],
    {cwd:work,encoding:'utf8',windowsHide:true,timeout:20000,env:{...process.env,CODEX_HOME:home}});
  const flags=['-Cli','-NoStatusline','-Archive',join(work,asset),'-Target',target];
  run(project,'-Plan',...flags);
  assert(!existsSync(target));
  run(project,'-Apply',...flags);
  assert.deepEqual(readState(target).components,['cli']);
  assert.equal(readState(target).active,'0.5.1');
  assert(!existsSync(home));
  run(target,'-Uninstall','-Apply');
  assert(!existsSync(stateFile(target)));
  assert(!existsSync(home));
});
test('ambiguous ZIP paths and changed owned files abort before removal',async t=>{
  const pkg=await packet();
  const root=join(await tempdir(t),'owner');
  const bad=Buffer.from(pkg.archive);
  const old='scripts/codex-pt.ts';
  const replaced='../'+old.slice(3);
  for(let at=bad.indexOf(old);at>=0;at=bad.indexOf(old,at+old.length))bad.write(replaced,at,'ascii');
  assert.throws(()=>unpack(bad,{...pkg.manifest,sha256:sha256(bad)}));
  await installArchive(root,pkg.manifest,pkg.archive,['cli']);
  await writeFile(join(root,'install.ps1'),'user changed');
  await assert.rejects(uninstall(root,true));
  assert.equal(await readFile(join(root,'install.ps1'),'utf8'),'user changed');
  assert(existsSync(join(root,'scripts','codex-pt.ts')));
});
test('a staged automatic approval cannot outlive the recorded deadline or the original desktop host',async t=>{
  const root=await tempdir(t), run='connected-fixture';
  const status=join(root,'.runtime','desktop-host','state.json');
  await mkdir(join(status,'..'),{recursive:true});
  await writeFile(status,JSON.stringify({run,phase:'connected',heartbeat:Date.now()}));
  const {manifest}=await packet();
  await locked(root,async s=>{
    s.packages[manifest.version]={info:manifest,files:{'scripts/codex-pt.ts':'fixture'}};
    begin(root,s,manifest.version,run);
    s.pending!.automatic=true;
  });
  const pending=readState(root).pending!;
  const approve=async()=>{};
  await assert.rejects(finish(root,{...pending,until:pending.until+60_000},true,approve));
  await assert.rejects(finish(root,{...pending,automatic:undefined},true,approve));
  await assert.rejects(finish(root,pending,true,async()=>unlink(status)));
  assert.equal(readState(root).active,'source');
  assert.deepEqual(readState(root).pending,pending);
  await finish(root,pending,'cancelled');
  assert.equal(readState(root).pending,undefined);
  assert.equal(readState(root).failure,undefined);
});

test('cold recovery discards unfinished handovers and never moves a stale confirmation',async t=>{
  const root=await tempdir(t);
  const git=await makeRepo(root);
  git('switch','-c','biyi');
  await locked(root,async s=>{
    s.packages['0.5.1']={info:(await packet()).manifest,files:{'scripts/codex-pt.ts':'sha'}};
    begin(root,s,'0.5.1','old-run');
  });
  assert.equal(readState(root).active,'source');
  assert.equal(await watchControl(root).gate(),'wait');
  await recover(root,'new-run');
  assert.equal(readState(root).pending,undefined);
  assert.equal(readState(root).active,'source');
  assert.equal(await watchControl(root).gate(),'active');
});

test('isolated desktop worker accepts verified package and returns to biyi, retaining old worker on bad candidate',async t=>{
  const root=await tempdir(t);
  const git=await makeRepo(root);git('switch','-c','biyi');
  const module='src/bootstrap/desktop-plugin-worker.ts';
  const fixtures=async (dir:string,n:number)=>{
    await mkdir(join(dir,'src','bootstrap'),{recursive:true});
    await mkdir(join(dir,'scripts'),{recursive:true});
    await writeFile(join(dir,'package.json'),'{"type":"module"}');
    await writeFile(join(dir,'scripts','codex-pt.ts'),'// cli');
    await writeFile(join(dir,module),[
      "import {parentPort} from 'node:worker_threads';",
      'parentPort.on("message",({id})=>parentPort.postMessage({id,ok:true,summary:{windows:'+n+',counts:{bound:'+Number(n>0)+'}}}));'
    ].join('\n'));
    const store=releases(dir);
    const key=await store.publish(await store.fingerprint());
    return {key,files:{'scripts/codex-pt.ts':sha256('// cli'),[module]:sha256(await readFile(join(dir,module)))}};
  };
  const local=await fixtures(root,1);
  const center=new UpdateCenter(root);
  const app=await createAssistant({port:0,home:root,expectedPath:'/'},root,center);
  t.after(()=>app.stop());
  assert.equal((await app.start()).windows,1);
  const candidate=await fixtures(directory(root,'0.5.1'),2);
  const good=(await packet()).manifest;
  await locked(root,async s=>{
    s.packages['0.5.1']={info:good,files:candidate.files};
    begin(root,s,'0.5.1','test');
  });
  assert.equal(await app.update(),'updated');
  assert.equal((await app.tick()).windows,2);
  assert.equal(readState(root).active,'0.5.1');
  assert.equal(await readFile(join(root,'.runtime','accepted'),'utf8'),local.key);
  assert.equal(await app.update(),'unchanged');
  await locked(root,async s=>begin(root,s,'source','test'));
  assert.equal(await app.update(),'updated');
  assert.equal((await app.tick()).windows,1);
  assert.equal(readState(root).active,'source');
  const bad=await fixtures(directory(root,'0.5.2'),0);
  await locked(root,async s=>{
    s.packages['0.5.2']={info:{...good,version:'0.5.2'},files:bad.files};
    begin(root,s,'0.5.2','test');
  });
  assert.equal(await app.update(),'rolled-back');
  assert.equal(readState(root).active,'source');
  assert.equal((await app.tick()).windows,1);
});
