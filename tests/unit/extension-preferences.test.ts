import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExtensionPreferences } from '../../src/backend/enhancements/preferences.ts';
import { folder } from '../../src/backend/maintenance/state.ts';
import { readPreferences } from '../../src/backend/maintenance/preferences.ts';

test('chat defaults, independent revocation, stale siblings and unsupported keys', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pt-pref-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const ext = new ExtensionPreferences(root);
  assert.deepEqual(ext.state.flags, {exportChat:true, handoff:true});
  assert.equal(await ext.change('pt:ext:exportChat:0:0:0', 0), true);
  for (const command of ['pt:ext:tasks:1:1:0', 'pt:ext:waiting:0:1:0', 'pt:ext:sidebar:0:1:0', 'pt:ext:handoff:0:0:0',
    'pt:ext:enabled:1:1:0', 'pt:ext:constructor:0:1:0', 'pt:ext:exportChat:0:1:1']) {
    assert.equal(await ext.change(command, 0), false);
  }
  const other = new ExtensionPreferences(root);
  assert.deepEqual(other.state.flags, {exportChat:false, handoff:true});
  const updates = await Promise.all([ext.change('pt:ext:handoff:0:1:0', 0), other.change('pt:ext:exportChat:1:1:0', 0)]);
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
  const flags = {exportChat:false, handoff:true};
  const old = {...flags, tasks:false, waiting:true, sidebar:false};
  writeFileSync(file, JSON.stringify({version:1, revision:17, flags:old}));
  assert.deepEqual(new ExtensionPreferences(root).state, {revision:17, flags});
  const legacy = JSON.stringify({version:1, revision:17, flags:{...old, cache:true, alerts:false}});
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
    assert.equal(await current.change('pt:ext:exportChat:1:17:0', 0), false);
  }
});
