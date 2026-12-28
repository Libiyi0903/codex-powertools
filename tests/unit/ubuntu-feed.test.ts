import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { asset, checkReleases, download, github, identify, manifestName, releaseFiles, repo, sha256, UpdateError,
  validateManifest, type Platform } from '../../src/backend/maintenance/feed.ts';
import { lookup } from '../../src/backend/maintenance/check-cache.ts';
import { folder } from '../../src/backend/maintenance/state.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const files = releaseFiles('linux');
const api = 'https://api.github.com/repos/' + repo + '/releases?per_page=100&page=1';
const releases = 'https://github.com/' + repo + '/releases';
const latest = releases + '/latest/download/' + files.manifestName;
const pinned = (v:string) => releases + '/download/v' + v + '/' + files.manifestName;
const bytes = Buffer.from('offline release fixture');
const json = (data:unknown) => Buffer.from(JSON.stringify(data));
function manifest(version:string, platform:Platform='linux') {
  return validateManifest({
    schemaVersion:1, platform, arch:'x64', version, channel:version.includes('-')?'dev':'main',
    commit:'a'.repeat(40), sha256:sha256(bytes), size:bytes.length,
    asset:releaseFiles(platform).asset, components:['desktop','cli'], notes:'',
  }, platform);
}
const release = (v:string, assets = [files.asset, files.manifestName]) => ({
  tag_name:'v'+v, draft:false, prerelease:v.includes('-'), assets:assets.map(name=>({name})),
});

test('Windows and Ubuntu manifests bind distinct target names, platforms and identities',()=>{
  assert.deepEqual(files, {asset:'powertools-linux-x64.zip',manifestName:'powertools-linux-x64.json'});
  const linux=manifest('1.0.1'), windows=manifest('1.0.1','win32');
  assert.notEqual(identify(linux),identify(windows));
  assert.throws(()=>validateManifest(linux),{kind:'manifest'});
  for (const bad of [windows,{...linux,asset},{...linux,platform:'win32'},{...linux,arch:'arm64'},
    {...linux,components:['desktop']},{...linux,asset:'../'+files.asset}])
    assert.throws(()=>validateManifest(bad,'linux'),{kind:'manifest'});
});

test('Ubuntu stable links cannot redirect to a different platform, tag or manifest', async t=>{
  const calls:string[]=[];
  let redirect=pinned('1.0.1'), platform:Platform='linux';
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    calls.push(url.href);
    return url.href===latest ? new Response(null,{status:302,headers:{location:redirect}}) :
      Response.json(manifest('1.0.1',platform));
  });
  const check=()=>checkReleases('main',undefined,'linux');
  assert.equal((await check())?.platform,'linux');
  assert.deepEqual(calls,[latest,redirect]);
  redirect=pinned('1.0.1').replace(files.manifestName,manifestName);
  await assert.rejects(check(),{kind:'source'});
  assert.equal(calls.length,3);
  redirect=pinned('1.0.2');
  await assert.rejects(check(),{kind:'manifest'});
  redirect=pinned('1.0.1');
  platform='win32';
  await assert.rejects(check(),{kind:'manifest'});
});

test('stable and beta checks explain missing Ubuntu assets without offering an older or Windows package',async()=>{
  for (const channel of ['main','dev'] as const) {
    const version=channel==='main'?'1.0.2':'1.0.2-beta.1';
    for(const {names,kind} of [
      {names:[asset,manifestName],kind:'unpublished'},
      {names:[files.asset,manifestName],kind:'unpublished'},
      {names:[files.manifestName,files.asset,files.asset],kind:'manifest'},
    ]){
      await assert.rejects(checkReleases(channel,async url=>{
        if(url===latest)throw new UpdateError('http','HTTP 404');
        assert.equal(url,api);
        return json([release('1.0.1'),release(version,names)]);
      },'linux'),{kind,message:/Ubuntu/});
    }
  }
});

test('a missing pinned Linux release is distinguished from an unavailable CDN or general 404',async t=>{
  const url=pinned('1.0.1');
  let cdn=false;
  t.mock.method(globalThis,'fetch',async (u:URL)=>{
    if(u.href===latest)return new Response(null,{status:302,headers:{location:url}});
    if(cdn && u.href===url)return new Response(null,{status:302,headers:{location:'https://release-assets.githubusercontent.com/demo'}});
    return new Response(null,{status:404});
  });
  await assert.rejects(github(url,1024,4500),{kind:'unpublished',message:/1\.0\.1/});
  await assert.rejects(github(latest,1024,4500),{kind:'unpublished'});
  await assert.rejects(github(url.replace(files.manifestName,manifestName),1024,4500),{kind:'http'});
  cdn=true;
  await assert.rejects(github(url,1024,4500),{kind:'http'});
  await assert.rejects(github(latest,1024,4500),{kind:'http'});
});

test('beta discovery via API and Atom uses only pinned Ubuntu assets, then revalidates before downloading',async()=>{
  const v='1.0.2-beta.1';
  for (const fallback of [true,false]){
    const calls:string[]=[];
    const offer=await checkReleases('dev',async url=>{
      calls.push(url);
      if (url===api) {
        if(fallback)throw new TypeError('offline');
        return json([release('1.0.1'),release(v)]);
      }
      if(url===releases+'.atom')return Buffer.from('<feed><entry><link href="'+releases+'/tag/v'+v+'"/></entry></feed>');
      return json(manifest(v));
    },'linux');
    assert.ok(offer);
    assert.deepEqual(calls,fallback?[api,releases+'.atom',pinned(v)]:[api,pinned(v)]);
    await assert.rejects(download(offer,async url=>{
      assert.equal(url,pinned(v));
      return json(manifest(v,'win32'));
    }),{kind:'manifest'});
    const requests:string[]=[];
    assert.deepEqual(await download(offer,async url=>{
      requests.push(url);
      return url===pinned(v)?json(offer):bytes;
    }),bytes);
    assert.deepEqual(requests,[pinned(v),releases+'/download/v'+v+'/'+files.asset]);
    await assert.rejects(download(offer,async url=>url===pinned(v)?json(offer):Buffer.alloc(bytes.length)),
      {kind:'manifest',message:/SHA-256/});
  }
});

test('Ubuntu automatic checks neither reuse nor overwrite Windows cache entries',async t=>{
  const root=await tempdir(t);
  let requests=0;
  const check=(platform:Platform)=>lookup(root,'main',async ()=>{
    requests++;
    return json(manifest('1.0.1',platform));
  },'auto',undefined,undefined,platform);
  assert.equal((await check('win32')).manifest?.platform,'win32');
  assert.equal((await check('linux')).manifest?.platform,'linux');
  assert.equal((await check('win32')).cached,true);
  assert.equal((await check('linux')).cached,true);
  assert.equal(requests,2);
  await copyFile(join(folder(root),'check-main.json'),join(folder(root),'check-linux-main.json'));
  assert.equal((await check('linux')).manifest?.platform,'linux');
  assert.equal(requests,3);
});
