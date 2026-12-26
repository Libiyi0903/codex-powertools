import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExtensionPreferences } from '../../src/backend/enhancements/preferences.ts';
import { WaitStatistics, retention } from '../../src/backend/enhancements/wait-statistics.ts';
import { folder } from '../../src/backend/maintenance/state.ts';
import { readPreferences } from '../../src/backend/maintenance/preferences.ts';

test('five defaults, independent revocation, stale siblings and unsupported keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pt-pref-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const ext = new ExtensionPreferences(root);
  assert.deepEqual(ext.state.flags, {tasks:true, waiting:true, sidebar:true, exportChat:true, handoff:true});
  assert.equal(await ext.change('pt:ext:tasks:0:0:0', 0), true);
  for (const command of ['pt:ext:waiting:0:1:0', 'pt:ext:sidebar:0:1:0', 'pt:ext:handoff:0:0:0',
    'pt:ext:enabled:1:1:0', 'pt:ext:constructor:0:1:0', 'pt:ext:exportChat:0:1:1']) {
    assert.equal(await ext.change(command, 0), false);
  }
  const other = new ExtensionPreferences(root);
  assert.equal(other.state.flags.tasks, false);
  assert.equal(other.state.flags.waiting, true);
  const updates = await Promise.all([ext.change('pt:ext:handoff:0:1:0', 0), other.change('pt:ext:exportChat:0:1:0', 0)]);
  assert.equal(updates.filter(Boolean).length, 1);
  assert.equal(readPreferences(root).value.revision, 0);
  writeFileSync(join(folder(root),'extension-preferences.json'), '{}');
  const invalid = new ExtensionPreferences(root);
  assert.equal(invalid.state.revision, -1);
  assert.ok(!Object.values(invalid.state.flags).some(Boolean));
  assert.ok(invalid.state.error);
});

test('legacy preferences keep the remaining choices and revision, dropping retired flags only on save', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pt-pref-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  mkdirSync(folder(root), {recursive:true});
  const file = join(folder(root), 'extension-preferences.json');
  const flags = {tasks:false, waiting:true, sidebar:false, exportChat:false, handoff:true};
  const legacy = JSON.stringify({version:1, revision:17, flags:{...flags, cache:true, alerts:false}});
  writeFileSync(file, legacy);
  const ext = new ExtensionPreferences(root);
  assert.deepEqual(ext.state, {revision:17, flags});
  assert.equal(await ext.change('pt:ext:cache:0:17:0', 0), false);
  assert.equal(await ext.change('pt:ext:alerts:1:17:0', 0), false);
  assert.equal(readFileSync(file, 'utf8'), legacy);
  assert.equal(await ext.change('pt:ext:exportChat:1:17:0', 0), true);
  const saved = {revision:18, flags:{...flags, exportChat:true}};
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {version:1, ...saved});
  assert.deepEqual(new ExtensionPreferences(root).state, saved);

  for (const invalid of [{cache:true}, {cache:'off',alerts:false}, {tasks:null}, {handoff:1}]) {
    writeFileSync(file, JSON.stringify({version:1, revision:17, flags:{...flags, ...invalid}}));
    const current = new ExtensionPreferences(root);
    assert.equal(current.state.revision, -1);
    assert.equal(Object.values(current.state.flags).some(Boolean), false);
    assert.equal(await current.change('pt:ext:tasks:1:17:0', 0), false);
  }
});

test('wait summaries isolate owners, omit extra fields and expire on the original 30 day boundary', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pt-stats-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const stats = new WaitStatistics(root), now = Date.now();
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  assert.equal(stats.key()?.length, 32);
  assert.deepEqual(new WaitStatistics(root).key(), stats.key());
  const sample = { category: 'input' as const, durationMs: 17, ended: now, privateText: 'forbidden' };
  await stats.append(a,[sample], now);
  await stats.append(b,[{...sample, durationMs: 77, ended: now+1}], now+1);
  const file = join(folder(root),'wait-statistics',a+'.json');
  assert.ok(!readFileSync(file,'utf8').includes('forbidden'));
  assert.throws(() => stats.summary('../other'));
  assert.deepEqual(stats.summary(a, now + retention - 1), {count:1,durationMs:17,expires:now+retention});
  assert.equal(stats.summary(a, now + retention).count, 0);
  await stats.prune(now + retention);
  assert.equal(existsSync(file),false);
  assert.deepEqual(stats.summary(b, now + retention),{count:1,durationMs:77,expires:now+retention+1});
});
