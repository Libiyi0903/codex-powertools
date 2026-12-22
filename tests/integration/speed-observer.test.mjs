import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { compareDelivery, installSpeedProbe } from '../../scripts/diagnostics/speed-observer.mjs';

function fixture(hidden=false) {
  const eventMap = new Map();
  const turn = 'aaaa0000-1111-7222-8333-000000000000';
  const node = {isConnected:true,querySelector:()=>({getAttribute:()=>turn}),querySelectorAll:()=>[]};
  const root = {isConnected:true,querySelector:()=>true,querySelectorAll:()=>[node]};
  const win = {addEventListener:(k,cb)=>eventMap.set(k,cb),removeEventListener:k=>eventMap.delete(k)};
  const scope = {window:win,document:{...win,hidden,querySelector:()=>({closest:()=>root})},location:{origin:'app://test'},
    MutationObserver: class { observe() {} disconnect() {} },performance,setTimeout,clearTimeout};
  const probe = runInNewContext('('+installSpeedProbe.toString()+')("bound",Date.now()+1500,"test")',scope);
  assert.equal(probe.state,'observing');
  const send = (method, p, extra={})=> eventMap.get('message')?.({origin:scope.location.origin,source:win,
    data:{type:'mcp-notification',hostId:'local',method,params:{threadId:'bound',turnId:turn,...p}},...extra});
  const item = {id:'one',type:'agentMessage',startedAtMs:12};
  return {read:()=>scope.test?.read(),stop:()=>scope.test?.stop(),send,item,eventMap};
}

test('only the bound turn, local host and matching window contribute to the counters',()=>{
  const f=fixture();
  const d={delta:'private marker',itemId:'one'};
  const m='item/agentMessage/delta';
  f.send(m,d,{origin:'other'});
  f.send(m,d,{source:null});
  f.send(m,{...d,threadId:'other'});
  f.send(m,{...d,turnId:'other'});
  f.send(m,d,{data:{hostId:'remote'}});
  assert.equal(f.read().stats.chunks,0);
  f.send('item/started',{item:f.item});
  f.send(m,d);
  f.send(m,d);
  f.send('item/completed',{item:{...f.item,text:d.delta.repeat(2)},completedAtMs:234,contentTokenCount:4});
  const r=f.read();
  assert.equal(r.events[0].tokens,4);
  assert.equal(r.events[0].units,r.events[0].length);
  assert.equal(r.events[0].chunks,2);
  assert.equal(JSON.stringify(r).includes('private marker'),false);
  f.send(m,d);
  assert.equal(f.read().events[0].invalid,true);
  f.stop();
  assert.equal(f.eventMap.size,0);
});
test('account and turn changes detach, missing counts stay null',()=>{
  for(const method of ['turn/started','account/updated','thread/closed']){
    const f=fixture();
    f.send('item/completed',{item:f.item,completedAtMs:100});
    assert.equal(f.read().events[0].tokens,null);
    f.send(method,{});
    assert.equal(f.read(),undefined);
    assert.equal(f.eventMap.size,0);
  }
});

test('hidden and partially observed messages do not qualify',()=>{
  for(const hidden of [false,true]){
    const f=fixture(hidden);
    if(hidden) f.send('item/started',{item:f.item});
    f.send('item/agentMessage/delta',{itemId:'one',delta:'x'});
    assert.equal(f.read().events[0].invalid,true);
    f.stop();
  }
});
test('native timing, notification timing and receipt timing remain distinct',()=>{
  const message={count:60,start:1000,end:2000};
  const event={opened:1000,wall:1004,nativeStart:1000,nativeEnd:2000,begin:10,first:110,last:910,done:1010,
    units:60,length:60,prefix:0,initial:6,chunks:10,tokens:60};
  const disk={seen:2001,stamp:2000};
  const inputs={...message,event,disk};
  const summary=compareDelivery(inputs);
  assert.equal(summary.raw,60);
  assert.equal(summary.msObserved,997);
  assert.equal(summary.observedTps,60.2);
  assert.equal(summary.arrivalTps,66.7);
  assert.equal(summary.streamComplete,true);
  assert.equal(compareDelivery({...inputs,start:null}),null);
  assert.equal(compareDelivery({...inputs,count:0}),null);
  assert.equal(compareDelivery({...inputs,disk:null}).observedTps,null);
  for(const changes of [{chunks:1},{tokens:null},{invalid:true},{initial:55},{units:59},{begin:null},
      {opened:999},{nativeEnd:1999},{first:590},{prefix:1}]){
    const s=compareDelivery({...inputs,event:{...event,...changes}});
    assert.equal(s.arrivalTps,null);
  }
  const noStream=compareDelivery({...inputs,event:{opened:1000,wall:1004}});
  assert.equal(noStream.observedTps,60.2);
  assert.equal(noStream.arrivalTps,null);
  assert.equal(noStream.nativeMatch,false);
});
