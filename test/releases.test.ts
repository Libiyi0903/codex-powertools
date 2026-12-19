import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { releases } from '../scripts/releases.ts';
import { Supervisor } from '../scripts/supervisor.ts';
import type { Summary } from '../src/companion.ts';
import { tempdir } from './fixtures.ts';

test('only publishes the exact checked revision, never mixes old and new modules', async t => {
  const root = await tempdir(t);
  const src = join(root, 'src');
  await mkdir(src);
  await writeFile(join(src, 'worker.ts'), 'export {}');
  await writeFile(join(src, 'renderer.ts'), '// v1');
  const builds = releases(root);
  const hash = await builds.fingerprint();
  const first = await builds.publish(hash);
  assert.equal(await builds.request(), first);
  const original = await builds.resolve(first);
  assert.ok(original);
  await writeFile(join(src, 'renderer.ts'), '// v2');
  await assert.rejects(builds.publish(hash), /changed/);
  assert.equal(await builds.request(), first);
  const second = await builds.publish(await builds.fingerprint());
  assert.notEqual(first, second);
  assert.equal(await readFile(new URL('renderer.ts', original), 'utf8'), '// v1');
  assert.equal(await readFile(new URL('renderer.ts', (await builds.resolve(second))!), 'utf8'), '// v2');
});

test('rejects tampered snapshots and paths and remembers last good build after a rejection', async t => {
  const root = await tempdir(t);
  const src = join(root, 'src');
  await mkdir(src);
  const file = join(src, 'worker.ts');
  await writeFile(file, '// ok');
  const builds = releases(root);
  const first = await builds.publish(await builds.fingerprint());
  await builds.accept(first);
  await writeFile(file, '// failed');
  const candidate = await builds.publish(await builds.fingerprint());
  await builds.reject(candidate);
  assert.equal(await builds.request(), null);
  assert.equal((await releases(root).initial()).request, first);
  await writeFile(join(root, '.runtime', candidate, 'worker.ts'), 'changed later');
  assert.equal(await builds.resolve(candidate), null);
  assert.equal(await builds.resolve('../worker.ts'), null);
  await writeFile(join(root, '.runtime', 'ready'), '../../private');
  assert.equal(await builds.request(), null);
  const third = await builds.publish(await builds.fingerprint());
  assert.equal(await builds.request(), third);
});

const bound: Summary = { windows: 1, counts: { bound: 1 } };
const empty: Summary = { windows: 1, counts: { 'no-thread': 1 } };

function runtime(log: string[], name: string, replies: Summary[] = [], broken = false) {
  return {
    async prepare() { log.push(name + ':prepare'); if (broken) throw new Error('failed'); },
    async tick() { log.push(name + ':tick'); return replies.shift() ?? bound; },
    async pause() { log.push(name + ':pause'); },
    async close() { log.push(name + ':close'); },
  };
}

test('failed candidate initialization does not touch the original runtime', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b', [], true)), 'kept');
  assert.deepEqual(log, ['b:prepare', 'b:close']);
});

test('when the second health check loses the binding, restore the previous worker', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b', [bound, empty])), 'rolled-back');
  assert.deepEqual(log, ['b:prepare', 'a:tick', 'a:pause', 'b:tick', 'b:tick', 'b:close', 'a:tick']);
  await app.stop();
  assert.equal(log.at(-1), 'a:close');
});

test('healthy handover closes the old worker only after two good checks', async () => {
  const log: string[] = [];
  const app = new Supervisor(runtime(log, 'a'));
  assert.equal(await app.replace(runtime(log, 'b')), 'updated');
  assert.deepEqual(log, ['b:prepare', 'a:tick', 'a:pause', 'b:tick', 'b:tick', 'a:close']);
  await app.stop();
  assert.equal(log.at(-1), 'b:close');
});
