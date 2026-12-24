import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { openDesktop, waitForDesktop } from '../../scripts/private-pipe-launcher.ts';
const [, , exe, dir] = process.argv;
assert.ok(exe && dir);
assert.match(relative(await realpath(tmpdir()),await realpath(dir)),/^codex-powertools-pipe-test-[a-f0-9]{32}$/);
const profile = join(dir, 'profile');
await mkdir(profile);
await mkdir(join(dir,'empty-home'));
// Only the temporary profile has this loopback-only provider. Keep its
// synthetic request pending until the test interrupts the hidden turn.
let received=false;
const server=createServer((req,res)=>{
  req.resume();
  if(req.method==='POST' && req.url==='/v1/responses') received=true;
  else res.writeHead(404).end();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
server.unref();
await writeFile(join(dir,'empty-home','config.toml'),
  'model_provider = "local_fixture"\nmodel = "fixture"\n[model_providers.local_fixture]\nname = "Offline"\n'+
  'base_url = "http://127.0.0.1:'+server.address().port+'/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n');
const { pipe, child } = await openDesktop(exe, dir);
try {
  await waitForDesktop(pipe, 17000);
  const identity = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    'tests/desktop/package-check.ps1', '-ClientId', String(child.pid), '-TestProfile', profile],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(JSON.parse(identity).appIdMatch, true);
  const targets = (await pipe.rpc('Target.getTargets')).targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app:'));
  assert.equal(targets.length, 1);
  const { sessionId } = await pipe.rpc('Target.attachToTarget', { targetId: targets[0].targetId, flatten: true });
  const evaluate = async (expression) => {
    const value = await pipe.rpc('Runtime.evaluate', { expression, returnByValue:true, awaitPromise:true }, sessionId);
    assert.ok(!value.exceptionDetails);
    return value.result.value;
  };
  const { desktopActivity } = await import('../../scripts/desktop-activity.ts');
  const monitor = desktopActivity(pipe);
  async function until(state) {
    const end=Date.now()+40000;
    while (Date.now()<end) {
      const value=await monitor.sample();
      if(value.state===state) return value;
      await wait(400);
    }
    // Distinguish a cold/routing screen from a failed native status query.
    console.log('Isolated startup flags',await evaluate('('+function health(){
      const queue=[window.__codexRoot?._internalRoot?.current];
      const flags={scope:false,ready:false,connected:false};
      for(let i=0; i<queue.length && i<128; i++){
        const node=queue[i];
        if(!node) continue;
        if(node.sibling) queue.push(node.sibling);
        if(node.tag===5) continue;
        if(node.child) queue.push(node.child);
        const chain=node.memoizedProps?.value;
        if(!(chain instanceof Map)) continue;
        for(const scope of chain.values()){
          if(scope?.token?.__scopeBrand!=='AppScope') continue;
          flags.scope=true;
          for(const [key,map] of scope.familyBindings){
            const signal=map.get('local')?.value;
            if(key.kind==='signal-family' && signal?.last?.status==='ready') flags.ready=true;
            if(signal?.state$?.last==='connected') flags.connected=true;
          }
        }
      }
      return flags;
    }.toString()+')()'));
    assert.fail('Did not observe ' + state);
  }
  const idle = await until('idle');
  console.log('Native observers ready', idle);
  assert.deepEqual(await monitor.sample(), idle);
  await evaluate('window.dispatchEvent(new Event("input"))');
  const afterInput=await until('idle');
  assert.notEqual(afterInput.generation,idle.generation);
  console.log('Input invalidated the previous snapshot.');
  // The offline app has no signed-in Dot. A composer alone must never
  // grant idle, and even a brief DOM visit should reset the prior interval.
  await evaluate('(()=>{const node=document.createElement("div");node.dataset.dotComposer="fixture";document.body.append(node);node.remove()})()');
  const visited=await until('idle');
  assert.notEqual(visited.generation,afterInput.generation);
  await evaluate('(()=>{const node=document.createElement("div");node.dataset.dotComposer="fixture";document.body.append(node)})()');
  const unverified=await monitor.sample();
  assert.equal(unverified.state,'unknown');
  assert.equal(unverified.dot,'unknown');
  // The isolated renderer has a real AppScope and QueryClient but no account.
  assert.equal(unverified.dotIssue,'account');
  await evaluate('document.querySelector("[data-dot-composer=fixture]").remove()');
  assert.notEqual((await until('idle')).generation,visited.generation);
  console.log('Unverified Dot blocked the switch and a brief Dot visit reset the quiet interval.');
  // Use the same app-server service as the native UI. The conversation stays
  // in the background. Neither its identifier nor request body leaves the page.
  const context=await pipe.rpc('Runtime.evaluate',{expression:'('+ (async function hidden(){
    const q=[window.__codexRoot._internalRoot.current];
    for(let i=0; i<q.length && i<128; i++){
      const n=q[i];
      if(n.sibling) q.push(n.sibling);
      if(n.tag===5) continue;
      if(n.child) q.push(n.child);
      const chain=n.memoizedProps?.value;
      if(!(chain instanceof Map)) continue;
      for(const scope of chain.values()){
        if(scope?.token?.__scopeBrand!=='AppScope') continue;
        for(const [key,map] of scope.familyBindings){
          if(key.kind!=='signal-family') continue;
          const current=map.get('local')?.value?.last;
          if(current?.status!=='ready'||current.client?.hostId!=='local') continue;
          const rpc=current.client.rpc;
          const {thread,modelProvider}=await rpc.sendRequest('thread/start',{
            model:'fixture',modelProvider:'local_fixture',ephemeral:false,approvalPolicy:'never',sandbox:'read-only',
          });
          if(modelProvider!=='local_fixture') return;
          const threadId=thread.id;
          const {turn}=await rpc.sendRequest('turn/start',{threadId,
            input:[{type:'text',text:'isolated offline fixture',text_elements:[]}]});
          return {async stop(){
            await rpc.sendRequest('turn/interrupt',{threadId,turnId:turn.id});
            return true;
          }};
        }
      }
    }
  }).toString()+')()',awaitPromise:true,silent:true},sessionId);
  assert.ok(context.result?.objectId && !context.exceptionDetails,'Failed to create the isolated turn');
  await until('busy');
  for(let n=0;n<35&&!received;n++) await wait(200);
  assert.ok(received,'Local fixture did not receive the request');
  assert.equal((await monitor.sample()).state,'busy');
  const objectId=context.result.objectId;
  const interrupt=async()=>{
    const stop=await pipe.rpc('Runtime.callFunctionOn',{objectId,functionDeclaration:'function(){return this.stop()}',
      awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(stop.result.value,true);
    await pipe.rpc('Runtime.releaseObject',{objectId},sessionId);
    const resumed=await until('idle');
    assert.notEqual(resumed.generation,afterInput.generation);
    console.log('Background turn blocked installation. Idle resumed after interrupt.');
  };
  const { handover } = await import('./activity-handover.mjs');
  await handover({pipe,dir,exe,monitor,evaluate,interrupt});
  monitor.close();
  await pipe.rpc('Target.detachFromTarget', { sessionId });
} finally {
  server.closeAllConnections();
  server.close();
  pipe.close();
  if (!child.signalCode && child.exitCode === null) child.kill();
}
