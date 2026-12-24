import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { project, releases } from '../../scripts/local-release-store.ts';
import { folder, readState } from '../../scripts/installer/state.ts';
import { asset, manifestName, repo } from '../../scripts/installer/feed.ts';
import { buildPackage } from '../../scripts/release/package.ts';
import type { MaintenanceView } from '../../src/contracts/maintenance.ts';
import { gitAt } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const legacy: MaintenanceView = {
  source: 'source', activeVersion: '0.5.0', channel: 'main', local: true, eligible: true,
  watching: true, phase: 'error', message: 'old host', density: 'standard', components: ['desktop', 'cli'],
};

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
  for (const settings of [{ ...legacy, updaterVersion: 2 }, { ...legacy, local: false },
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
