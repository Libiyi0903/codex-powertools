import assert from 'node:assert/strict';
import test from 'node:test';
import { asset, checkReleases, github, manifestName, RateLimitError, repo, UpdateError } from '../../scripts/installer/feed.ts';

const releases = 'https://github.com/' + repo + '/releases';
const api = 'https://api.github.com/repos/' + repo + '/releases?per_page=100&page=1';
const latest = releases + '/latest/download/' + manifestName;
const pinned = (v:string) => releases + '/download/v' + v + '/' + manifestName;
const manifest = (version:string) => JSON.stringify({
  schemaVersion:1, platform:'win32', arch:'x64', version, channel:version.includes('-')?'dev':'main',
  commit:'a'.repeat(40), sha256:'b'.repeat(64), size:123, asset, components:['desktop','cli'], notes:'',
});
const redirect = (location:string) => new Response(null, {status:302, headers:{location}});

test('stable follows the same repo tag to the asset CDN without API or ZIP requests', async t=>{
  const calls:string[] = [];
  const cdn = 'https://release-assets.githubusercontent.com/test';
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    calls.push(url.href);
    if(url.href===latest)return redirect(pinned('1.0.0'));
    if(url.href===pinned('1.0.0'))return redirect(cdn);
    return new Response(manifest('1.0.0'));
  });
  assert.equal((await checkReleases('main'))?.version,'1.0.0');
  assert.deepEqual(calls,[latest,pinned('1.0.0'),cdn]);
});

test('a forged redirect, mismatched tag or corrupt manifest never falls back to an older offer', async t=>{
  let first = '', data = '';
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch',async (url:URL)=>{
    calls.push(url.href);
    return url.href===latest ? redirect(first) : new Response(data);
  });
  for (first of [pinned('1.0.0').replace(repo,'other/repo'),pinned('1.0.0-beta.1'),pinned('1.0.0')+'?x',
    'https://evil.example','https://github.com/'+repo+'/releases/download/v1.0.0/'+asset]) {
    await assert.rejects(checkReleases('main'),{kind:'source'});
  }
  first=pinned('1.0.0');
  for(data of [manifest('1.0.1'),manifest('1.0.0-beta.1'),'{}','<html>']) {
    await assert.rejects(checkReleases('main'),{kind:'manifest'});
  }
  assert.ok(calls.every(url=>url===latest||url===first));
});

test('stable can discover a pinned release through the API if the latest link is unavailable',async ()=>{
  const calls:string[]=[];
  const found=await checkReleases('main',async url=>{
    calls.push(url);
    if(url===latest)throw new UpdateError('http','HTTP 404');
    if(url===api)return Buffer.from(JSON.stringify([{tag_name:'v1.0.1',draft:false,prerelease:false,
      assets:[{name:asset},{name:manifestName}]}]));
    return Buffer.from(manifest('1.0.1'));
  });
  assert.equal(found?.version,'1.0.1');
  assert.deepEqual(calls,[latest,api,pinned('1.0.1')]);
});

test('an incomplete newer release cannot make an older version look current', async ()=>{
  const items = ['1.0.1','1.0.0'].map((version,i)=>({tag_name:'v'+version, draft:false, prerelease:false,
    assets:i?[{name:asset},{name:manifestName}]:[{name:asset}]}));
  await assert.rejects(checkReleases('dev', async ()=>Buffer.from(JSON.stringify(items))),{kind:'manifest'});
});

test('worker shutdown aborts fetch without a retry through the other endpoint', async t=>{
  const controller = new AbortController();
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch',async (url:URL, init:RequestInit)=>{
    calls.push(url.href);
    controller.abort();
    init.signal!.throwIfAborted();
  });
  await assert.rejects(checkReleases('main',(url,limit,timeout)=>github(url,limit,timeout,controller.signal)),{kind:'cancelled'});
  assert.deepEqual(calls,[latest]);
});

test('rate limit headers and network errors produce actionable, sanitized errors', async t=>{
  const now = 1798110000000;
  t.mock.method(Date,'now',()=>now);
  let response:Response | Error;
  t.mock.method(globalThis,'fetch',async ()=>{
    if(response instanceof Error)throw response;
    return response;
  });
  response = new Response(null,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1798116425'}});
  await assert.rejects(github(api,1024,4500),{kind:'rate-limit',retryAt:1798116425000});
  for(const after of ['90',new Date(now+90000).toUTCString()]){
    response = new Response(null,{status:429,headers:{'retry-after':after}});
    await assert.rejects(github(api,1024,4500),{kind:'rate-limit',retryAt:now+90000});
  }
  response = new Response(null,{status:403});
  await assert.rejects(github(api,1024,4500),{kind:'http',message:/403/});
  response = new DOMException('timeout','TimeoutError');
  await assert.rejects(github(api,1024,4500),{kind:'timeout'});
  response = new TypeError('private information');
  await assert.rejects(github(api,1024,4500),{kind:'network',message:/^无法连接 GitHub/});
});

test('beta uses trusted Atom versions during API outages and retains the rate limit if fallback fails',async ()=>{
  const limited=new RateLimitError(Date.now()+60000);
  const entry=(version:string)=>'<entry><link rel="alternate" href="'+releases+'/tag/v'+version+'"/></entry>';
  const traps='<!--'+entry('9.8.0')+'--><![CDATA['+entry('9.9.0')+']]>'+entry('9.7.0').replace(repo,'other/repo')
    +entry('9.6.0?x')+entry('9.5.0').replace('https://','http://');
  for(const unavailable of [limited,new TypeError('offline')]){
    const calls:string[]=[];
    let xml=traps+entry('1.2.0-beta.9')+entry('1.2.0-beta.10')+entry('1.1.9');
    const get=async (url:string)=>{
      calls.push(url);
      if(url===api)throw unavailable;
      if(url===releases+'.atom')return Buffer.from('<feed>'+xml+'</feed>');
      return Buffer.from(manifest(xml.includes('v1.2.0"')?'1.2.0':'1.2.0-beta.10'));
    };
    assert.equal((await checkReleases('dev',get))?.version,'1.2.0-beta.10');
    assert.deepEqual(calls,[api,releases+'.atom',pinned('1.2.0-beta.10')]);
    xml+=entry('1.2.0');
    assert.equal((await checkReleases('dev',get))?.version,'1.2.0');
    xml=traps;
    await assert.rejects(checkReleases('dev',get),unavailable===limited?limited:{kind:'manifest'});
  }
  await assert.rejects(checkReleases('dev',async url=>{
    if(url===api)throw limited;
    if(url===releases+'.atom')return Buffer.from('<feed>'+entry('1.2.0')+'</feed>');
    throw new UpdateError('http','HTTP 404');
  }),limited);
});
