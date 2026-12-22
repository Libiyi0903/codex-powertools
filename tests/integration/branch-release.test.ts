import assert from 'node:assert/strict';
import fs, { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { releases, WatchInterrupted } from '../../scripts/local-release-store.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function fixture(t: TestContext) {
  const root = await tempdir(t);
  const git = await makeRepo(root);
  git('branch', 'dev');
  git('switch', '-c', 'biyi');
  for (const path of ['bootstrap/desktop-plugin-worker.ts', 'adapters/desktop/worker-pipe-client.ts']) {
    await mkdir(join(root, 'src', path, '..'), { recursive: true });
    await writeFile(join(root, 'src', path), 'export {}');
  }
  const builds = releases(root);
  const hash = await builds.fingerprint();
  const file = (name: string) => join(root, '.runtime', name);
  const read = (name: string) => readFile(file(name), 'utf8');
  const automatic = () => builds.publish(hash, async () => {});
  const manual = () => builds.publish(hash);
  return { root, git, builds, file, read, automatic, manual };
}

test('only a proven manual request crosses branches, accepted snapshots survive and legacy requests fail closed', async t => {
  const { root, git, builds, file, read, automatic, manual } = await fixture(t);
  const auto = await automatic();
  assert.equal(await read('ready'), 'biyi:' + auto);
  assert.equal((await builds.initial(true)).request, auto);
  for (const target of ['dev', 'main', '--detach', 'missing']) {
    if (target === 'missing') await rename(join(root, '.git'), join(root, '.hidden'));
    else git('switch', target);
    assert.equal(await builds.request(), null);
    await assert.rejects(builds.initial(true));
    await assert.rejects(builds.initial());
    await assert.rejects(builds.accept(auto), WatchInterrupted);
    await assert.rejects(automatic(), WatchInterrupted);
    assert.equal(await read('ready'), 'biyi:' + auto);
    const key = await manual();
    assert.equal(await read('ready'), key);
    assert.equal((await builds.initial(true)).request, key);
    // Simulate a pre-migration release with a plain ID and no proof of origin.
    await unlink(file(key + '.manual'));
    assert.equal(await builds.request(), null);
    await assert.rejects(builds.initial(true));
    await writeFile(file('ready'), 'biyi:' + auto);
    if (target === 'missing') await rename(join(root, '.hidden'), join(root, '.git'));
  }
  git('switch', 'biyi');
  await builds.accept(auto);
  const other = await automatic();
  await writeFile(file('ready'), other);
  assert.equal(await builds.request(), other);
  git('switch', 'dev');
  assert.equal(await builds.request(), null);
  assert.equal((await builds.initial(true)).request, auto);
});

// Force the original time-of-check race *inside* the real filesystem call.
// This test process owns its temporary repo and the patched Node binding.
test('a checkout inside ready or accepted rename rolls back before any reader can use it', async t => {
  const { git, builds, file, read, automatic, manual } = await fixture(t);
  const old = await manual();
  await builds.accept(old);
  const before = await readdir(file(''));
  let interrupt = 'ready', roundTrip = false, switches = 0;
  const original = fs.rename;
  t.after(() => { fs.rename = original; syncBuiltinESMExports(); });
  fs.rename = async (src, dst) => {
    const trigger = interrupt && dst === file(interrupt);
    if (trigger) {
      interrupt = '';
      switches++;
      git('switch', 'dev');
      if (roundTrip) git('switch', 'biyi');
    }
    await original(src, dst);
    if (trigger) assert.equal(await builds.request(), null);
  };
  syncBuiltinESMExports();
  await assert.rejects(automatic(), WatchInterrupted);
  assert.equal(await read('ready'), old);
  assert.deepEqual(await readdir(file('')), before);
  git('switch', 'biyi');
  roundTrip = true;
  interrupt = 'ready';
  await assert.rejects(automatic(), WatchInterrupted);
  assert.equal(await read('ready'), old);
  const next = await automatic();
  roundTrip = false;
  interrupt = 'accepted';
  await assert.rejects(builds.accept(next), WatchInterrupted);
  assert.equal(switches, 3);
  assert.equal(await read('accepted'), old);
  assert.equal((await builds.initial(true)).request, old);
  git('switch', 'biyi');
  await builds.accept(next);
  assert.equal(await read('accepted'), next);
});

test('a competing manual publication survives rollback and supersedes in-flight automatic acceptance', async t => {
  const { git, builds, read, automatic, manual } = await fixture(t);
  const old = await manual();
  await builds.accept(old);
  const next = await automatic();
  const pending = builds.candidate()!;
  assert.equal(pending.key, next);
  const key = await manual();
  assert.equal(pending.valid(), false);
  await assert.rejects(pending.accept(), WatchInterrupted);
  assert.equal(await read('ready'), key);
  assert.equal(await read('accepted'), old);
  git('switch', 'dev');
  await builds.accept(key);
  assert.equal(await read('accepted'), key);
});
