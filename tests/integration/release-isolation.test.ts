import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { releases, WatchInterrupted } from '../../scripts/local-release-store.ts';
import { makeRepo } from '../fixtures/git-fixtures.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const worker = 'bootstrap/desktop-plugin-worker.ts';
const client = 'adapters/desktop/worker-pipe-client.ts';
async function fixture(t: TestContext) {
  const root = await tempdir(t);
  const git = await makeRepo(root);
  git('switch', '-c', 'biyi');
  const runtime = (...paths: string[]) => join(root, '.runtime', ...paths);
  const source = (path: string) => join(root, 'src', path);
  for (const file of [worker, client, 'frontend/view.ts']) await mkdir(join(source(file), '..'), { recursive: true });
  await writeFile(source(client), 'export {}');
  const builds = releases(root);
  const read = (name: string) => readFile(runtime(name), 'utf8');
  async function publish(label: string) {
    await writeFile(source(worker), 'export const version = ' + JSON.stringify(label));
    return builds.publish(await builds.fingerprint(), async () => {});
  }
  async function accept(label: string) {
    const key = await publish(label);
    await builds.accept(key);
    return key;
  }
  // Simulate bytes accepted by an older publisher, including a correct digest.
  async function legacyTrial() {
    const files = [[client, 'export {}'], [worker, 'await control.rpc("Target.getTargets")']] as const;
    const digest = createHash('sha256');
    for (const [file, text] of files) digest.update(file + '\0' + Buffer.byteLength(text) + '\0' + text);
    const key = digest.digest('hex') + '-12345678';
    for (const [file, text] of files) {
      await mkdir(runtime(key, file, '..'), { recursive: true });
      await writeFile(runtime(key, file), text);
    }
    await writeFile(runtime('ready'), 'biyi:' + key);
    return key;
  }
  return { root, builds, read, source, runtime, publish, accept, legacyTrial };
}

test('trial hooks never reach regular or manually published snapshots, clean edits still publish', async t => {
  const { builds, read, source, runtime, accept } = await fixture(t);
  const stable = await accept('stable');
  const before = await readdir(runtime());
  for (const [file, code] of [
    [worker, 'await bridge.rpc<{ok:boolean}>("Target.getTargets")'],
    [worker, 'const { writeFile } = await import("node:fs/promises")'],
    [worker, 'await ui.openInNewWindow({path:"/"})'],
    ['frontend/view.ts', '/* @powertools-isolated-only */'],
    ['frontend/view.ts', '// BEGIN window automation on-device QA 1234'],
    ['frontend/view.ts', "import { action } from '../../tests/smoke.ts'"],
    ['frontend/view.ts', "const capture = 'Page.captureScreenshot'"],
    ['frontend/view.ts', 'window.close()'],
    ['frontend/visual.css', '/* @powertools-isolated-only */'],
  ] as const) {
    await writeFile(source(file), code);
    const hash = await builds.fingerprint();
    await assert.rejects(builds.publish(hash), /isolated/i);
    await assert.rejects(builds.publish(hash, async () => {}), /isolated/i);
    assert.equal(await read('accepted'), stable);
    assert.equal(await read('ready'), 'biyi:' + stable);
    assert.deepEqual(await readdir(runtime()), before);
    await writeFile(source(file), '');
  }
  assert.notEqual(await accept('uncommitted edit'), stable);
});

test('source fallback applies the same isolation rule without blocking ordinary worker reads', async t => {
  const { builds, source } = await fixture(t);
  await writeFile(source(worker), 'import { existsSync } from "node:fs";');
  assert.equal((await builds.initial()).request, null);
  await writeFile(source(worker), '// @powertools-isolated-only');
  await assert.rejects(builds.initial(), /isolated/i);
});

test('old, digest-valid trials and files changed after staging cannot be mounted or accepted', async t => {
  const { builds, read, runtime, accept, publish, legacyTrial } = await fixture(t);
  const first = await accept('first');
  const second = await accept('second');
  const changed = await publish('safe at first');
  const pending = builds.candidate()!;
  assert.ok(await builds.resolve(changed));
  await writeFile(runtime(changed, worker), 'window.close()');
  await assert.rejects(pending.accept(), WatchInterrupted);
  assert.equal(await read('accepted'), second);
  const trial = await legacyTrial();
  assert.equal(await builds.resolve(trial), null);
  await assert.rejects(builds.accept(trial), WatchInterrupted);
  assert.equal((await builds.initial(true)).request, second);
  await writeFile(runtime('accepted'), trial);
  assert.equal((await builds.initial(true)).request, first);
  await writeFile(runtime('rejected'), first);
  await assert.rejects(builds.initial(true));
});

test('rollback is conditional on the failed acceptance, isolates identical watched bytes and permits manual retry', async t => {
  const { root, builds, read, accept } = await fixture(t);
  const old = await accept('old'), next = await accept('new');
  const hash = await builds.fingerprint();
  assert.equal(await releases(root).rollback(next), true);
  assert.equal(await read('accepted'), old);
  assert.equal(await read('rejected'), next);
  assert.equal((await builds.initial(true)).request, old);
  assert.equal(await builds.request(), null);
  assert.equal(await builds.rollback(next), false);
  await assert.rejects(builds.publish(hash, async () => {}), WatchInterrupted);
  const retry = await builds.publish(hash);
  await builds.accept(retry);
  assert.equal((await builds.initial(true)).request, retry);
  assert.equal(await builds.rollback(next), false);
});

test('new candidate can replace a failed first acceptance, and rollback preserves concurrent publication', async t => {
  const { builds, read, accept, publish } = await fixture(t);
  const old = await accept('old');
  assert.equal(await builds.rollback(old), false);
  assert.equal((await builds.initial(true, old)).request, old);
  const next = await publish('next');
  assert.equal((await builds.initial(true, old)).request, next);
  assert.equal((await builds.initial(true, 'stale')).request, old);
  await builds.accept(next);
  const fresh = await publish('fresh');
  assert.equal(await builds.rollback(next), true);
  assert.equal(await read('ready'), 'biyi:' + fresh);
  assert.equal(await builds.request(), fresh);
  assert.equal(await read('accepted'), old);
  await builds.accept(fresh);
  assert.equal(await builds.rollback(next), false);
  assert.equal(await read('accepted'), fresh);
});

test('a repair candidate never saves the failed build as its fallback', async t => {
  const { builds, read, accept, publish } = await fixture(t);
  const bad = await accept('bad');
  const next = await publish('repair');
  const chosen = await builds.initial(true, bad);
  assert.equal(chosen.request, next);
  await chosen.pending!.accept();
  assert.equal(await read('accepted'), next);
  assert.equal(await read('rejected'), bad);
  await assert.rejects(read('previous'), { code: 'ENOENT' });
  assert.equal(await builds.rollback(next), false);
  await assert.rejects(publish('bad'), WatchInterrupted);
});

test('repair keeps a different verified fallback and cannot supersede a concurrent rollback', async t => {
  const { builds, read, accept, publish } = await fixture(t);
  const stable = await accept('stable');
  const bad = await accept('bad');
  const next = await publish('repair');
  await (await builds.initial(true, bad)).pending!.accept();
  assert.equal(await read('previous'), stable);
  await publish('newer');
  const pending = (await builds.initial(true, next)).pending!;
  assert.equal(await builds.rollback(next), true);
  await assert.rejects(pending.accept(), WatchInterrupted);
  assert.equal(await read('accepted'), stable);
});

test('rollback refuses a rejected or corrupt previous snapshot', async t => {
  const { builds, read, runtime, accept } = await fixture(t);
  const old = await accept('old'), failed = await accept('failed');
  await writeFile(runtime('rejected'), old);
  assert.equal(await builds.rollback(failed), false);
  await writeFile(runtime('rejected'), '');
  await writeFile(runtime(old, worker), 'changed');
  assert.equal(await builds.rollback(failed), false);
  assert.equal(await read('accepted'), failed);
});

test('a port-only previous snapshot cannot restore a private desktop', async t => {
  const { source, read, builds, accept, runtime } = await fixture(t);
  await fs.unlink(source(client));
  const portOnly = await accept('old');
  await writeFile(source(client), 'export {}');
  const failed = await accept('failed');
  await writeFile(runtime('previous'), portOnly);
  assert.equal(await builds.rollback(failed), false);
  assert.equal(await read('accepted'), failed);
});

test('a competing ready exchange interrupts rollback without leaving either provisional pointer', async t => {
  const { builds, runtime, read, accept } = await fixture(t);
  const old = await accept('old'), failed = await accept('failed');
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; syncBuiltinESMExports(); });
  let interrupted = false;
  fs.rename = async (src, dest) => {
    await rename(src, dest);
    if (interrupted || dest !== runtime('accepted')) return;
    interrupted = true;
    assert.equal(await builds.request(), null);
    await writeFile(runtime('ready'), 'biyi:' + old);
  };
  syncBuiltinESMExports();
  assert.equal(await builds.rollback(failed), false);
  assert.equal(interrupted, true);
  assert.equal(await read('accepted'), failed);
  assert.equal(await read('previous'), old);
  assert.equal(await read('ready'), 'biyi:' + old);
  await assert.rejects(read('rejected'), { code: 'ENOENT' });
  assert.equal(builds.isQuarantined(failed.slice(0, 64)), false);
  assert.equal(await builds.request(), old);
});

test('recovery refuses an inconsistent pair and accepts either matching legacy receipt', async t => {
  const { builds, read, runtime, accept } = await fixture(t);
  const old = await accept('old'), failed = await accept('failed');
  const pair = await read('rollback-pair');
  assert.equal(pair, failed + '\n' + old);
  await writeFile(runtime('rollback-pair'), old + '\n' + failed);
  assert.equal(await builds.restorePrevious(failed, () => true), false);
  assert.equal(await builds.rollback(failed), false);
  assert.equal(await read('accepted'), failed);
  await writeFile(runtime('rollback-pair'), pair);
  await fs.unlink(runtime('previous'));
  assert.equal(await builds.restorePrevious(failed, () => false), false);
  assert.equal(await builds.restorePrevious(failed, () => true), true);
  const newer = await accept('another');
  await fs.unlink(runtime('rollback-pair'));
  assert.equal(await builds.rollback(newer), true);
  assert.equal(await read('accepted'), old);
});

test('legacy receipt upgrade refuses a busy store, changed installation, or redirected previous key', async t => {
  const { builds, read, runtime, accept } = await fixture(t);
  const old = await accept('old'), failed = await accept('failed');
  await fs.unlink(runtime('rollback-pair'));
  await mkdir(runtime('release.lock'));
  assert.equal(await builds.rollback(failed), false);
  await fs.rmdir(runtime('release.lock'));
  let checks = 0;
  assert.equal(await builds.restorePrevious(failed, () => ++checks === 1), false);
  await assert.rejects(read('rollback-pair'), { code: 'ENOENT' });
  await writeFile(runtime('previous'), '../outside');
  assert.equal(await builds.rollback(failed), false);
  assert.equal(await read('accepted'), failed);
  await assert.rejects(read('rollback-pair'), { code: 'ENOENT' });
  await writeFile(runtime('previous'), old);
  assert.equal(await builds.rollback(failed), true);
  assert.equal(await read('accepted'), old);
  assert.equal(await read('rollback-pair'), failed + '\n' + old);
});

test('a repaired worker quarantines its predecessor across a later rejection and watcher restart', async t => {
  const { root, builds, accept, publish, read } = await fixture(t);
  const bad = await accept('bad');
  const hash = bad.slice(0, 64);
  const repair = await publish('repair');
  await (await builds.initial(true, bad)).pending!.accept();
  await builds.reject(await publish('bad handover'));
  const fresh = releases(root);
  assert.equal(await read('accepted'), repair);
  assert.equal(fresh.isQuarantined(hash), true);
  assert.equal(fresh.rejectedSource(hash), true);
  assert.equal(await fresh.skipAutomaticPublish(hash), true);
  await assert.rejects(publish('bad'), WatchInterrupted);
  const manual = await fresh.publish(hash);
  await fresh.accept(manual);
  assert.equal((await fresh.initial(true)).request, manual);
  assert.equal(await read('rollback-pair'), manual + '\n' + repair);
});

test('rejecting a duplicate handover does not invalidate the live accepted build', async t => {
  const { builds, accept } = await fixture(t);
  const live = await accept('stable');
  const retry = await builds.publish(await builds.fingerprint());
  await builds.reject(retry);
  assert.equal(await builds.request(), null);
  assert.equal((await builds.initial(true)).request, live);
  assert.equal(builds.isQuarantined(live.slice(0, 64)), false);
});
