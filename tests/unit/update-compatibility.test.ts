import assert from 'node:assert/strict';
import { test } from 'node:test';
import { download, identify, validateManifest } from '../../src/backend/maintenance/feed.ts';
import { clientVersionFromPath, hotUpdateBlock, isClientVersion, manualUpdateBlock }
  from '../../src/backend/maintenance/compatibility.ts';
import { manifestFor } from '../../scripts/release/package.ts';

const compatibility = {
  codexMin: '1.2.9.0', codexMax: '1.2.11.3', hostProtocolMin: 2, hostProtocolMax: 3, hotUpdate: true,
};
const legacy = manifestFor(Buffer.from('fixture'), '0.5.1', 'a'.repeat(40), 'release');
const reviewed = validateManifest({ ...legacy, compatibility });

test('client identity uses only the registered Store package path and a canonical four-part version', () => {
  const exe = 'D:/WindowsApps/OpenAI.Codex_1.2.10.3_x64__2p2nqsd0c76g0/app/ChatGPT.exe';
  assert.equal(clientVersionFromPath(exe), '1.2.10.3');
  assert.equal(clientVersionFromPath(exe.replaceAll('/', '\\')), '1.2.10.3');
  for (const path of [exe.slice(3), exe + '.other', exe.replace('x64', 'arm64'),
    exe.replace('ChatGPT', 'Other'), exe.replace('2p2nqsd0c76g0', 'other')])
    assert.equal(clientVersionFromPath(path), undefined);
  for (const v of ['1.2.3', '1.2.3.4.5', 'v1.2.3.4', '1.2.03.4', '1.2.3.65536', '0.0.0.0', '1.2.3.4\n']) {
    assert.equal(isClientVersion(v), false);
    assert.equal(clientVersionFromPath(exe.replace('1.2.10.3', v)), undefined);
  }
});

test('missing evidence allows manual review but never unattended installation', () => {
  assert.equal(Object.hasOwn(legacy, 'compatibility'), false);
  assert.equal(manualUpdateBlock(legacy, '1.2.10.1', 2), undefined);
  assert.match(hotUpdateBlock(legacy, '1.2.10.1', 2)!, /未提供/);
  for (const v of [undefined, 'invalid', '1.2.9']) {
    assert.equal(manualUpdateBlock(reviewed, v, 2), undefined);
    assert.match(hotUpdateBlock(reviewed, v, 2)!, /版本/);
  }
  for (const p of [0, -1, NaN, 2.5, Infinity])
    assert.match(hotUpdateBlock(reviewed, '1.2.10.1', p)!, /协议/);
});

test('compatibility checks numeric inclusive ranges and rejects known conflicts even for manual hot swaps', () => {
  for (const v of ['1.2.9.0', '1.2.10.0', '1.2.11.3']) {
    for (const p of [2, 3]) assert.equal(hotUpdateBlock(reviewed, v, p), undefined);
  }
  for (const block of [manualUpdateBlock, hotUpdateBlock]) {
    for (const v of ['1.2.8.65535', '1.2.11.4', '1.3.0.0', '2.0.0.0'])
      assert.match(block(reviewed, v, 2)!, /Codex/);
    for (const p of [1, 4]) assert.match(block(reviewed, '1.2.10.1', p)!, /协议/);
    assert.match(block({ ...reviewed, compatibility: { ...compatibility, hotUpdate: false } }, '1.2.10.1', 2)!, /不支持热替换/);
  }
  assert.equal(manualUpdateBlock({ ...reviewed, compatibility: { ...compatibility, hotUpdate: false } },
    '1.2.10.1', 0), undefined);
});

test('a malformed declaration cannot silently lose its restrictions or qualify for automatic updates', () => {
  for (const value of [null, false, '', [], {}, { ...compatibility, codexMin: '1.2.12.0' },
    { ...compatibility, codexMax: 'invalid' }, { ...compatibility, hotUpdate: 'true' },
    { ...compatibility, hostProtocolMin: 0 }, { ...compatibility, hostProtocolMax: 1 },
    { ...compatibility, hostProtocolMax: 2.5 }, { ...compatibility, hotUpdate: undefined },
    { ...compatibility, requiresRestart: true }]) {
    assert.throws(() => validateManifest({ ...legacy, compatibility: value }), { kind: 'manifest' });
  }
});

test('the pin ignores JSON ordering but detects compatibility changes before the ZIP request', async () => {
  const reversed = Object.fromEntries(Object.entries(compatibility).reverse());
  assert.equal(identify(reviewed), identify(validateManifest({ ...legacy, compatibility: reversed })));
  for (const m of [legacy, { ...reviewed, compatibility: { ...compatibility, codexMax: '1.2.99.0' } },
    { ...reviewed, compatibility: { ...compatibility, hotUpdate: false } }]) {
    assert.notEqual(identify(m), identify(reviewed));
    const calls: string[] = [];
    await assert.rejects(download(reviewed, async url => {
      calls.push(url);
      return Buffer.from(JSON.stringify(m));
    }), { kind: 'manifest', message: /已变化/ });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /\.json$/);
  }
});
