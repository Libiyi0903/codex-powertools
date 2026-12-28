import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs, { existsSync, readFileSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { IsolatedSource, snapshot, WatchInterrupted } from '../../scripts/local-release-store.ts';
import { publisher } from '../../scripts/ubuntu-feed.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const worker = 'bootstrap/desktop-plugin-worker.ts';
const active = () => true;
function source(files: Map<string, Buffer>) {
  const hash = createHash('sha256');
  for (const [name, bytes] of files) hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  return { hash: hash.digest('hex'), files };
}
async function fixture(t: TestContext) {
  const root = await tempdir(t);
  const repo = join(root, 'work tree');
  const local = join(repo, '.runtime', 'ubuntu-dev');
  const src = join(repo, 'src');
  const share = join(root, 'synthetic share');
  for (const dir of [local, share, join(src, 'bootstrap'), join(src, 'frontend')]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(src, 'frontend', 'shell.html'), '视图');
  const release = async (revision: string) => {
    await writeFile(join(src, worker), revision);
    return snapshot(src);
  };
  const feed = join(share, 'feed.json');
  const signer = join(local, 'signer.json');
  const payload = (hash: string) => join(share, 'payload-' + hash + '.json');
  async function check(publicKey: string) {
    const text = await readFile(feed, 'utf8');
    const row = JSON.parse(text);
    const { schema, branch, generation, issuedAt, source, payload, signature } = row;
    assert.equal(text, JSON.stringify({ schema, branch, generation, issuedAt, source, payload, signature }));
    assert.equal(schema, 1);
    assert.equal(branch, 'biyi');
    assert.ok(Number.isSafeInteger(generation) && generation > 0);
    assert.ok(Number.isSafeInteger(issuedAt) && issuedAt > 0);
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    assert.equal(key.asymmetricKeyType, 'ed25519');
    const bytes = Buffer.from(JSON.stringify([1, 'biyi', generation, issuedAt, source, payload]));
    assert.ok(verify(null, bytes, key, Buffer.from(signature, 'base64')));
    return { generation: Number(generation), issuedAt: Number(issuedAt), source: String(source), payload: String(payload) };
  }
  return { root, repo, local, share, signer, release, feed, payload, check };
}

test('Biyi feed signs the exact ordered snapshot, keeps signing state local and only renews the pointer', async t => {
  const f = await fixture(t);
  const build = await f.release('export const x = 1;');
  const p = await publisher(f.local, f.share);
  assert.deepEqual(await readdir(f.share), []);
  const time = Date.now();
  const now = t.mock.method(Date, 'now', () => time);
  await p.publish(build, active);
  const row = await f.check(p.publicKey);
  assert.equal(row.issuedAt, time);
  assert.equal(row.source, build.hash);
  const body = Buffer.from(JSON.stringify({ files: [...build.files].map(([name, bytes]) => [name, bytes.toString('base64')]) }));
  assert.equal(row.payload, createHash('sha256').update(body).digest('hex'));
  const file = f.payload(row.payload);
  assert.deepEqual(await readFile(file), body);
  const stamp = await stat(file, { bigint: true });
  now.mock.mockImplementation(() => time + 3000);
  await p.publish(build, active);
  assert.deepEqual(await f.check(p.publicKey), { ...row, issuedAt: time + 3000 });
  const after = await stat(file, { bigint: true });
  assert.equal(after.ino, stamp.ino);
  assert.equal(after.mtimeNs, stamp.mtimeNs);
  assert.deepEqual((await readdir(f.share)).sort(), ['feed.json', 'payload-' + row.payload + '.json']);
  assert.deepEqual(await readdir(f.local), ['signer.json']);
  if (process.platform !== 'win32') assert.equal((await stat(f.signer)).mode & 0o077, 0);
});

test('restarts and paused renewals preserve the public key and never reuse an earlier generation', async t => {
  const f = await fixture(t);
  const one = await f.release('one'), two = await f.release('two');
  const p = await publisher(f.local, f.share);
  await p.publish(one, active);
  const initial = await f.check(p.publicKey);
  const next = await publisher(f.local, f.share);
  assert.equal(next.publicKey, p.publicKey);
  await next.publish(one, active);
  assert.equal((await f.check(p.publicKey)).generation, initial.generation);
  await next.publish(null, () => false);
  const paused = await f.check(p.publicKey);
  assert.ok(paused.generation > initial.generation);
  assert.equal(paused.source, '');
  assert.equal(paused.payload, '');
  await p.publish(null, active);
  assert.equal((await f.check(p.publicKey)).generation, paused.generation);
  await p.publish(one, active);
  const resumed = await f.check(p.publicKey);
  assert.ok(resumed.generation > paused.generation);
  await next.publish(two, active);
  const changed = await f.check(p.publicKey);
  assert.ok(changed.generation > resumed.generation);
  assert.equal(changed.source, two.hash);
});

test('branch invalidation before or immediately after pointer exchange leaves a signed pause', async t => {
  const f = await fixture(t);
  const p = await publisher(f.local, f.share);
  const one = await f.release('one'), two = await f.release('two');
  await p.publish(one, active);
  await assert.rejects(p.publish(two, () => false), WatchInterrupted);
  assert.equal((await f.check(p.publicKey)).source, '');
  assert.equal((await readdir(f.share)).length, 2);
  await p.publish(one, active);
  const old = await f.check(p.publicKey);
  await assert.rejects(p.publish(two, () => JSON.parse(readFileSync(f.feed, 'utf8')).source === one.hash), WatchInterrupted);
  const result = await f.check(p.publicKey);
  assert.ok(result.generation > old.generation + 1);
  assert.equal(result.source, '');
  assert.equal(result.payload, '');
  assert.ok(!(await readdir(f.share)).some(name => name.endsWith('.tmp')));
});

test('refuses non-runtime content, unsafe paths, bad order, wrong hashes or oversized JSON', async t => {
  const f = await fixture(t);
  const p = await publisher(f.local, f.share);
  const build = await f.release('ok');
  const files = new Map(build.files);
  files.set(worker, Buffer.from('// @powertools-isolated-only'));
  await assert.rejects(p.publish(source(files), active), IsolatedSource);
  const large = Buffer.alloc(12 * 1024 * 1024);
  for (const bad of [
    new Map([['.runtime/ubuntu-dev/signer.json', Buffer.from('secret')], ...build.files]),
    new Map([...build.files, ['frontend/../outside.ts', Buffer.from('not allowed')]]),
    new Map([...build.files].reverse()), new Map([[worker, large]]), new Map<string, Buffer>(),
  ]) await assert.rejects(p.publish(source(bad), active));
  await assert.rejects(p.publish({ ...build, hash: 'a'.repeat(64) }, active));
  assert.deepEqual(await readdir(f.share), ['feed.json']);
  assert.equal((await f.check(p.publicKey)).source, '');
});

test('renewal repairs a changed package but refuses a stale source digest', async t => {
  const f = await fixture(t);
  const p = await publisher(f.local, f.share);
  const build = await f.release('approved');
  await p.publish(build, active);
  const row = await f.check(p.publicKey);
  const file = f.payload(row.payload);
  const original = await readFile(file);
  await writeFile(file, 'not the original');
  await p.publish(build, active);
  assert.deepEqual(await readFile(file), original);
  build.files.set(worker, Buffer.from('changed'));
  await assert.rejects(p.publish(build, active));
  assert.equal((await f.check(p.publicKey)).source, '');
});

test('neither corrupt local state nor a missing signer silently rotates an existing feed', async t => {
  const f = await fixture(t);
  const p = await publisher(f.local, f.share);
  await p.publish(null, active);
  const before = await readFile(f.feed);
  await writeFile(f.signer, 'private-canary');
  await assert.rejects(publisher(f.local, f.share), (e: Error) => !String(e).includes('private-canary'));
  await unlink(f.signer);
  await assert.rejects(publisher(f.local, f.share));
  assert.deepEqual(await readFile(f.feed), before);
  assert.equal(existsSync(f.signer), false);
});

test('rejects overlapping roots, directory replacement and non-local signing directories', async t => {
  const f = await fixture(t);
  for (const shared of [f.root, f.repo, f.local]) await assert.rejects(publisher(f.local, shared));
  await assert.rejects(publisher(f.share, f.local));
  const p = await publisher(f.local, f.share);
  await rename(f.share, join(f.root, 'old-share'));
  await mkdir(f.share);
  await assert.rejects(p.publish(null, active));
  assert.deepEqual(await readdir(f.share), []);
});

test('denies directory junctions and hard-linked signers or shared pointers', async t => {
  const f = await fixture(t);
  const alias = join(f.root, 'alias');
  const p = await publisher(f.local, f.share);
  const outside = join(f.root, 'another-file');
  await writeFile(outside, 'intact');
  async function check(path: string, create: () => Promise<void>, run: () => Promise<unknown>) {
    try {
      await create();
      await assert.rejects(run);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    // A restricted Windows token cannot create all links. Model just the
    // rejected object's metadata and run the same checks on real test files.
    t.diagnostic('Windows denied link creation; checking synthetic link metadata');
    if (path === alias) await mkdir(alias);
    if (path === f.feed) await writeFile(f.feed, 'intact');
    const lstat = fs.lstatSync;
    const probe = t.mock.method(fs, 'lstatSync', ((item: string, options?: { bigint?: boolean }) => {
      const result = lstat(item, options);
      if (item !== path) return result;
      return item === alias ? { ...result, isDirectory: () => false, isSymbolicLink: () => true } :
        { ...result, isFile: () => true, nlink: 2n };
    }) as typeof fs.lstatSync);
    try {
      syncBuiltinESMExports();
      await assert.rejects(run);
    } finally {
      probe.mock.restore();
      syncBuiltinESMExports();
    }
  }
  await check(alias, () => symlink(f.share, alias, 'junction'), () => publisher(f.local, alias));
  await check(f.feed, () => link(outside, f.feed), () => p.publish(null, active));
  assert.equal(await readFile(outside, 'utf8'), 'intact');
  assert.equal(await readFile(f.feed, 'utf8'), 'intact');
  await unlink(f.feed);
  await check(f.signer, () => link(f.signer, join(f.local, 'duplicate')), () => publisher(f.local, f.share));
});
