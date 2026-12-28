import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { tempdir } from '../fixtures/metrics-fixtures.ts';
import { project, releases } from '../../src/backend/maintenance/local-release-store.ts';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';

test('the allowlisted desktop payload alone can build the same complete install script',async t=>{
  const root = await tempdir(t);
  // No .runtime, release pointers, test fixtures or source tree fallbacks.
  const fingerprint = await releases().fingerprint();
  for (const name of ['adapters','backend','bootstrap','contracts','frontend']) {
    await cp(join(project,'src',name),join(root,'src',name),{recursive:true,errorOnExist:true,force:false});
  }
  assert.equal(await releases(root).fingerprint(),fingerprint);
  const load = (file:string)=>import(pathToFileURL(join(root,'src',file)).href);
  const packaged = await load('adapters/desktop/desktop-page-bridge.ts');
  for (const mode of [false,true]) {
    const source = packaged.bridgeScript(8000,undefined,undefined,mode);
    assert.equal(source,bridgeScript(8000,undefined,undefined,mode));
    for (const entry of ['mountSessionHandoff','mountChatPort']) {
      assert.ok(source.includes('function '+entry+'('),entry);
    }
    assert.doesNotMatch(source,/mountCacheAnalysis|缓存异常检测|缓存异常主动提醒|缓存连续异常|缓存持续低位/);
    assert.doesNotMatch(source,/mountTaskCenter|focusTask|任务分析|长时间等待提醒|侧栏异常提示/);
    assert.match(source,/累计缓存命中率/);
    assert.doesNotThrow(()=>new Script(source));
  }
  assert.equal(typeof (await load('backend/session/session-binding-controller.ts')).Companion,'function');
  assert.equal(typeof (await load('backend/enhancements/chat.ts')).ChatRead,'function');
  assert.equal(typeof (await load('backend/overview/local-usage-controller.ts')).localSource,'function');
});
