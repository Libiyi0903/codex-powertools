import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { project, releases } from '../../scripts/local-release-store.ts';
import { folder, readState } from '../../scripts/installer/state.ts';
import { asset, manifestName, repo } from '../../scripts/installer/feed.ts';
import { buildPackage } from '../../scripts/release/package.ts';
import type { MaintenanceView } from '../../src/contracts/maintenance.ts';
import { UpdateCenter, updaterVersion } from '../../src/backend/maintenance/center.ts';
import { workerMaintenance } from '../../src/backend/maintenance/bridge.ts';
import type { ActivitySnapshot } from '../../src/backend/maintenance/idle-update.ts';
import { gitAt } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const legacy: MaintenanceView = {
  source: 'source', activeVersion: '0.5.0', channel: 'main', local: true, eligible: true,
  watching: true, phase: 'error', message: 'old host', components: ['desktop', 'cli'],
};

for (const version of [3,4,5]) test(`a v${version} source host uses the worker diagnostic, retaining actions, offers and network ownership`, async t => {
  const root = await tempdir(t);
  await mkdir(join(root, '.git'));
  const entry = pathToFileURL(join(root, '.runtime', 'a'.repeat(64)+'-bbbbbbbb', 'bootstrap', 'desktop-plugin-worker.ts'));
  const host: MaintenanceView = {
    ...legacy, updaterVersion: version, phase: 'ready',
    activityCheck: version>=4 ? {state:'unknown',dot:'unknown',dotReason:'old observer'} : undefined,
    preferences: { enabled: true, autoCheckUpdates: true, autoInstallUpdates: false, revision: 0 },
    available: { version: '0.5.1', notes: 'host offer', token: 'only-host-can-confirm' },
  };
  const actions: string[] = [];
  let probes = 0, closed = 0;
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('No network')).mock;
  const result = Promise.withResolvers<ActivitySnapshot>();
  const bridge = workerMaintenance(entry.href, undefined, action => actions.push(action), () => {
    probes++;
    return { sample: () => result.promise, close() { closed++; } };
  });
  t.after(() => bridge.close());
  bridge.receive(host);
  bridge.synced(2);
  assert.deepEqual(bridge.view(), { ...host, activityCheck: { state: 'ready' } });
  assert.equal(probes, 0);
  bridge.dispatch('pt:activity:injected' as 'pt:activity');
  bridge.dispatch('pt:activity');
  bridge.dispatch('pt:activity');
  bridge.receive(host);
  assert.equal(bridge.view()?.activityCheck?.state, 'checking');
  assert.equal(probes, 1);
  result.resolve({ state: 'busy', dot: 'idle', generation: 1 });
  await new Promise(resolve => setImmediate(resolve));
  bridge.receive(host);
  assert.equal(bridge.view()?.activityCheck?.state, 'busy');
  assert.equal(bridge.view()?.activityCheck?.dot, 'idle');
  assert.equal(bridge.view()?.available, host.available);
  assert.equal(closed, 1);
  bridge.dispatch('pt:check');
  bridge.dispatch('pt:confirm:only-host-can-confirm');
  for (const next of [{...host, phase:'pending'}, {...host, phase:'checking'},
      {...host, preferences:{...host.preferences!, autoCheckUpdates:false}},
      {...host, preferences:{...host.preferences!, enabled:false}},
      {...host, preferences:{...host.preferences!, revision:1}},
      {...host, source:'package',activityCheck:undefined}] as const) {
    bridge.receive(next);
    bridge.dispatch('pt:activity');
    assert.equal(bridge.view()?.activityCheck, undefined);
  }
  if (version>=4) {
    for (const activityCheck of [undefined, {state:'checking' as const}]) {
      bridge.receive({...host,activityCheck});
      bridge.dispatch('pt:activity');
      assert.equal(bridge.view()?.activityCheck?.state,activityCheck?.state);
    }
  }
  const modern = { ...host, updaterVersion, activityCheck: { state:'ready' as const } };
  bridge.receive(modern);
  bridge.dispatch('pt:activity');
  assert.deepEqual(actions, ['pt:check','pt:confirm:only-host-can-confirm','pt:activity']);
  assert.equal(fetch.callCount(), 0);
  assert.equal(probes, 1);
  assert.equal(existsSync(folder(root)), false);
});

test('the original compatibility worker cancels its local diagnostic when replaced by a modern host', async t => {
  const root = await tempdir(t);
  // A marker in an isolated fixture is enough for watchBranch's read-only check.
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git/HEAD'), 'ref: refs/heads/biyi\n');
  const entry = pathToFileURL(join(root, '.runtime', 'c'.repeat(64)+'-dddddddd', 'bootstrap', 'desktop-plugin-worker.ts'));
  const reply = Promise.withResolvers<ActivitySnapshot>();
  let closed = 0;
  t.mock.method(UpdateCenter.prototype, 'check', async () => {});
  const bridge = workerMaintenance(entry.href, undefined, () => assert.fail('Unexpected forwarding'), () => ({
    sample: () => reply.promise, close() { closed++; },
  }));
  t.after(() => bridge.close());
  bridge.receive(legacy);
  assert.equal(bridge.view()?.activityCheck?.state, 'ready');
  bridge.dispatch('pt:activity');
  bridge.receive(legacy);
  assert.equal(bridge.view()?.activityCheck?.state, 'checking');
  const modern = { ...legacy, updaterVersion };
  bridge.receive(modern);
  reply.resolve({ state: 'idle', generation: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 1);
  assert.equal(bridge.view(), modern);
});

async function snapshot(t: TestContext) {
  const root = await tempdir(t);
  gitAt(root, 'init', '--initial-branch=biyi');
  await writeFile(join(root, 'package.json'), '{"type":"module","version":"0.5.0"}');
  await mkdir(join(root, 'src/bootstrap'), { recursive: true });
  const worker = 'src/bootstrap/desktop-plugin-worker.ts', modules = 'src/backend/maintenance';
  await copyFile(join(project, worker), join(root, worker));
  await cp(join(project, modules), join(root, modules), { recursive: true });
  const store = releases(root);
  const entry = await store.resolve(await store.publish(await store.fingerprint()));
  assert.ok(entry);
  // Import the published modules, with neither a scripts directory nor a live host.
  const { workerMaintenance } = await import(new URL('../backend/maintenance/bridge.ts', entry).href) as
    typeof import('../../src/backend/maintenance/bridge.ts');
  const { UpdateCenter } = await import(new URL('../backend/maintenance/center.ts', entry).href) as
    typeof import('../../src/backend/maintenance/center.ts');
  const checks = t.mock.method(UpdateCenter.prototype, 'check').mock;
  const actions = t.mock.method(UpdateCenter.prototype, 'act').mock;
  return { root, entry, workerMaintenance, checks, actions };
}

test('a legacy host keeps one live updater and accepts only its own offer after handover', async t => {
  const { root, entry, workerMaintenance, checks, actions } = await snapshot(t);
  const pkg = await buildPackage(project, '0.5.1', 'd'.repeat(40));
  const releasesUrl = 'https://github.com/' + repo + '/releases';
  const pinned = releasesUrl + '/download/v0.5.1/';
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.href === releasesUrl + '/latest/download/' + manifestName) return Response.redirect(pinned + manifestName);
    if (url.href === pinned + manifestName) return Response.json(pkg.manifest);
    assert.equal(url.href, pinned + asset);
    downloads++;
    return new Response(new Uint8Array(pkg.archive));
  });
  const bridge = workerMaintenance(entry.href, undefined, () => assert.fail('unexpected legacy action'));
  bridge.receive({ ...legacy, source: 'package', phase: 'pending' });
  bridge.receive({ ...legacy, phase: 'pending' });
  assert.equal(checks.callCount(), 0);
  bridge.receive(legacy);
  bridge.receive(legacy);
  assert.deepEqual(checks.calls[0]?.arguments, ['auto']);
  await checks.calls[0]!.result;
  bridge.receive(legacy);
  const offer = bridge.view()?.available;
  assert.equal(offer?.version, '0.5.1');
  assert.equal(checks.callCount(), 1);
  assert.equal(downloads, 0);
  await mkdir(join(root, '.runtime/desktop-host'));
  await writeFile(join(root, '.runtime/desktop-host/state.json'),
    JSON.stringify({ run: 'test', phase: 'connected', heartbeat: Date.now() }));
  bridge.dispatch(`pt:confirm:${offer.token}`);
  await actions.calls[0]!.result;
  assert.equal(downloads, 1);
  assert.equal(readState(root).active, 'source');
  assert.equal(readState(root).pending?.target, '0.5.1');
  await bridge.close();
  assert.equal(existsSync(join(folder(root), 'install.lock')), false);
});

test('new hosts, isolated homes, other branches and invalid worker paths stay on the host bridge', async t => {
  const { root, entry, workerMaintenance, checks } = await snapshot(t);
  const forwarded: string[] = [];
  const send = (action: string) => { forwarded.push(action); };
  t.mock.method(globalThis, 'fetch', () => assert.fail('network access'));
  const host = workerMaintenance(entry.href, undefined, send);
  for (const settings of [{ ...legacy, updaterVersion }, { ...legacy, local: false },
    { ...legacy, source: 'package' }, { ...legacy, eligible: false }] as const) {
    host.receive(settings);
    assert.equal(host.view(), settings);
    host.dispatch('pt:check');
  }
  workerMaintenance(entry.href, root, send).receive(legacy);
  workerMaintenance(new URL('../../../src/bootstrap/desktop-plugin-worker.ts', entry).href, undefined, send).receive(legacy);
  workerMaintenance(new URL('../../invalid/bootstrap/desktop-plugin-worker.ts', entry).href, undefined, send).receive(legacy);
  gitAt(root, 'switch', '-c', 'dev');
  host.receive(legacy);
  assert.equal(host.view(), legacy);
  assert.equal(checks.callCount(), 0);
  assert.deepEqual(forwarded, Array(4).fill('pt:check'));
  await host.close();
});
