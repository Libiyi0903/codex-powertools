import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import fsp, { link, mkdir, readFile, readdir, rename, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { linuxInbox } from '../../scripts/launchers/linux-inbox.ts';
import { pairedUpdates } from '../../scripts/launchers/linux-updates.ts';
import { snapshot } from '../../src/backend/maintenance/local-release-store.ts';
import { workerRuntime } from '../../scripts/worker-supervisor.ts';
import { publisher } from '../../scripts/ubuntu-feed.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const host = 'a'.repeat(64), worker = 'bootstrap/desktop-plugin-worker.ts';
const client = 'adapters/desktop/worker-pipe-client.ts';
type File = [string, string];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const encoded = (s: string) => Buffer.from(s).toString('base64');
const sample = (version: string): File[] => [
  [client, encoded('export {};')], [worker, encoded('export default ' + JSON.stringify(version))],
  ['frontend/view.css', encoded('/* example */')], ['frontend/view.html', encoded('<div></div>')],
];
function source(files: File[]) {
  const hash = createHash('sha256');
  for (const [name, value] of files) {
    const bytes = Buffer.from(value, 'base64');
    hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  }
  return hash.digest('hex');
}

test('a standalone Ubuntu snapshot never starts the paired updater even with a developer feed nearby', async t => {
  const base = await tempdir(t);
  const root = join(base, host), state = join(base, 'state'), share = join(base, 'share');
  await mkdir(root);
  await mkdir(share);
  await writeFile(join(share, 'feed.json'), 'untrusted');
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  assert.equal(pairedUpdates(root, state, share), undefined);
  assert.deepEqual(await readdir(share), ['feed.json']);
  assert.equal(fs.existsSync(state), false);
});

async function fixture(t: TestContext) {
  const base = await tempdir(t);
  const share = join(base, 'share'), state = join(base, 'state'), path = join(share, 'feed.json');
  await mkdir(share);
  await mkdir(state, { mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const inbox = (id = host, pk = key) => linuxInbox(state, share, pk, id);
  async function point(generation: number, source = '', payload = '', issuedAt = Date.now(), branch = 'biyi') {
    const message = Buffer.from(JSON.stringify([1, branch, generation, issuedAt, source, payload]));
    const signature = sign(null, message, privateKey).toString('base64');
    const text = JSON.stringify({ schema: 1, branch, generation, issuedAt, source, payload, signature });
    await writeFile(path, text);
    return text;
  }
  async function publish(generation: number, files: File[], digest = source(files), text = JSON.stringify({ files })) {
    const payload = sha(text);
    const file = join(share, 'payload-' + payload + '.json');
    await writeFile(file, text);
    const feed = await point(generation, digest, payload);
    return { file, feed, digest, payload };
  }
  return { share, path, point, publish, inbox, state };
}

test('only accepted local bytes for this host can start offline; candidates do not overwrite them', async t => {
  const { inbox, share, publish } = await fixture(t);
  const reader = inbox();
  assert.equal(await reader.accepted(), undefined);
  const first = await publish(1, sample('first'));
  const pending = await reader.candidate('base');
  assert.ok(pending && pending.valid());
  assert.equal(await inbox().accepted(), undefined);
  assert(!fileURLToPath(pending.entry).startsWith(share));
  assert.equal(await readFile(pending.entry, 'utf8'), 'export default "first"');
  await pending.accept();
  assert.equal((await inbox().accepted())?.hash, first.digest);
  assert.equal(await inbox('b'.repeat(64)).accepted(), undefined);
  assert.equal(await inbox(host, 'invalid key').accepted(), undefined);
  const bad = await publish(2, sample('bad'));
  const candidate = await reader.candidate(first.digest);
  await candidate!.reject();
  assert.equal(reader.status(), 'rejected');
  await rename(share, share + '-offline');
  assert.equal(await reader.candidate(bad.digest), undefined);
  assert.equal(reader.status(), 'offline');
  assert.equal((await inbox().accepted())?.hash, first.digest);
});

test('invalid signatures, wrong branch, duplicate JSON keys, invalid leases and unsigned data fail closed', async t => {
  const { inbox, publish, path, point } = await fixture(t);
  const reader = inbox();
  const { feed, digest, payload } = await publish(1, sample('one'));
  for (const text of [feed.replace('"generation":1', '"generation":2'), feed + '\n', '',
    feed.replace('{"schema"', '{"schema":1,"schema"'), 'x'.repeat(4097)]) {
    await writeFile(path, text);
    assert.equal(await reader.candidate(''), undefined);
    assert.equal(reader.status(), 'invalid');
  }
  await point(1, digest, payload, Date.now(), 'dev');
  assert.equal(await reader.candidate(''), undefined);
  await point(1, digest, payload, Date.now() + 12_000);
  assert.equal(await reader.candidate(''), undefined);
  await point(1, digest, payload, Date.now() - 16_000);
  assert.equal(await reader.candidate(''), undefined);
  assert.equal(reader.status(), 'offline');
  await point(2);
  assert.equal(await reader.candidate(''), undefined);
  assert.equal(reader.status(), 'paused');
});

test('renewal keeps the same generation valid, a branch switch invalidates it and replay cannot undo a pause', async t => {
  const { inbox, point, publish, path } = await fixture(t);
  const reader = inbox();
  const { digest, payload, feed } = await publish(4, sample('stable'));
  const candidate = await reader.candidate('');
  assert.ok(candidate);
  await point(4, digest, payload, Date.now() + 100);
  assert.ok(candidate.valid());
  await point(5);
  assert.equal(candidate.valid(), false);
  await assert.rejects(candidate.accept());
  // No additional poll before the replay. valid() already observed the pause.
  await writeFile(path, feed);
  assert.equal(await inbox().candidate(''), undefined);
  await publish(5, sample('forged generation'));
  assert.equal(await inbox().candidate(''), undefined);
  assert.equal(await reader.accepted(), undefined);
});

// Put a real atomic publication between lstat and open, only for the chosen
// fixture file. Restore the built-ins before any subsequent test runs.
async function replaceOnOpen(t: TestContext, path: string, asyncRows: string[], syncRows: string[],
    check: () => Promise<void>) {
  function swap(file: fs.PathLike, rows: string[]) {
    if (file !== path || !rows.length) return;
    fs.writeFileSync(path + '.new', rows[0]!, { flag: 'wx', mode: 0o600 });
    fs.renameSync(path + '.new', path);
    rows.shift();
  }
  const open = fsp.open, openSync = fs.openSync;
  const a = t.mock.method(fsp, 'open', (...args: Parameters<typeof open>) => {
    swap(args[0], asyncRows);
    return open(...args);
  });
  const b = t.mock.method(fs, 'openSync', (...args: Parameters<typeof openSync>) => {
    swap(args[0], syncRows);
    return openSync(...args);
  });
  try {
    syncBuiltinESMExports();
    await check();
    assert.equal(asyncRows.length + syncRows.length, 0);
  } finally {
    a.mock.restore();
    b.mock.restore();
    syncBuiltinESMExports();
  }
}

test('restoring a previous release tolerates a concurrent pause-to-ready switch and lease renewal', async t => {
  const { inbox, publish, point, path } = await fixture(t);
  const reader = inbox();
  const a = await publish(1, sample('original'));
  await (await reader.candidate(''))!.accept();
  const b = await publish(2, sample('temporary'));
  await (await reader.candidate(a.digest))!.accept();
  const restored = await point(4, a.digest, a.payload);
  const renewed = await point(4, a.digest, a.payload, Date.now() + 100);
  await point(3);
  await replaceOnOpen(t, path, [restored], [renewed], async () => {
    const next = await reader.candidate(b.digest);
    assert.equal(reader.status(), 'watching');
    assert.equal(next?.hash, a.digest);
    await next!.accept();
  });
  assert.equal((await reader.accepted())?.hash, a.digest);
});

test('pointer retries are bounded and never skip verification or retry a payload or private ledger', async t => {
  const { inbox, publish, path, state } = await fixture(t);
  const reader = inbox();
  const { feed, file } = await publish(1, sample('original'));
  const forged = feed.replace('"generation":1', '"generation":2');
  for (const [reads, checks] of [[[feed, feed], []], [[], [feed, feed]], [[forged], []], [[], [forged]]] as const) {
    await writeFile(path, feed);
    await replaceOnOpen(t, path, [...reads], [...checks], async () => {
      assert.equal(await reader.candidate(''), undefined);
      assert.equal(reader.status(), 'invalid');
    });
  }
  await writeFile(path, feed);
  const fresh = inbox();
  await replaceOnOpen(t, file, [await readFile(file, 'utf8')], [], async () => {
    assert.equal(await fresh.candidate(''), undefined);
    assert.equal(fresh.status(), 'invalid');
  });
  await (await reader.candidate(''))!.accept();
  const ledger = join(state, 'hot', host, 'ledger.json');
  await replaceOnOpen(t, ledger, [], [await readFile(ledger, 'utf8')], async () => {
    assert.equal(await reader.accepted(), undefined);
    assert.equal(reader.status(), 'invalid');
  });
});

test('busy polls reuse private bytes, still checking the live lease and every staged file', async t => {
  const { inbox, point, publish } = await fixture(t);
  const reader = inbox();
  const { file, digest, payload } = await publish(1, sample('one'));
  const pending = await reader.candidate('');
  assert.ok(pending);
  await unlink(file);
  await point(1, digest, payload);
  assert.equal((await reader.candidate(''))?.entry.href, pending.entry.href);
  await writeFile(new URL('../frontend/view.css', pending.entry), 'edited');
  assert.equal(pending.valid(), false);
  assert.equal(await reader.candidate(''), undefined);
  await assert.rejects(pending.accept());
  assert.equal(await reader.accepted(), undefined);
});

test('rejected source stays rejected across pause and reconnect until a different source appears', async t => {
  const { inbox, point, publish } = await fixture(t);
  const first = await publish(1, sample('one'));
  await (await inbox().candidate(''))!.reject();
  await point(2);
  await inbox().candidate('');
  await point(3, first.digest, first.payload);
  const reader = inbox();
  assert.equal(await reader.candidate(''), undefined);
  assert.equal(reader.status(), 'rejected');
  await publish(4, sample('two'));
  assert.ok(await reader.candidate(''));
  await point(5, first.digest, first.payload);
  assert.ok(await reader.candidate(''));
});

test('signed but invalid names, ordering, duplicate entries, test hooks, encoding, or digest never reach a worker', async t => {
  const { inbox, publish, state } = await fixture(t);
  const reader = inbox();
  const files = sample('valid');
  const invalid: File[][] = [
    files.slice(1), [...files].reverse(), [files[0]!, ...files],
    [['adapters/desktop/WORKER-pipe-client.ts', encoded('')], ...files],
    [...files, ['scripts/trick.ts', encoded('')]], [...files, ['frontend/x.json', encoded('')]],
    [...files, ['frontend/x.ts', 'not base64']], [...files, ['frontend/x.ts', encoded('// @powertools-isolated-only')]],
    [...files, ['frontend/x.ts', encoded("import 'node:test'")]],
    [...files, ['frontend/x.html', encoded('<!-- @powertools-isolated-only -->')]],
    [files[0]!, [worker, encoded('await bridge.rpc("Target.getTargets")')]],
  ];
  for (const path of ['../outside', '/tmp/foo', 'folder\\foo', '..', 'a//b', 'nested/./file', 'a.b', 'a:b'])
    invalid.push([...files, ['frontend/z/' + path + '.ts', encoded('')]]);
  let generation = 0;
  for (const contents of invalid) {
    await publish(++generation, contents);
    assert.equal(await reader.candidate(''), undefined);
    assert.equal(reader.status(), 'invalid');
  }
  await publish(++generation, files, 'a'.repeat(64));
  assert.equal(await reader.candidate(''), undefined);
  await publish(++generation, files, source(files), JSON.stringify({ files, extra: true }));
  assert.equal(await reader.candidate(''), undefined);
  assert.deepEqual(await readdir(join(state, 'hot', host)), ['ledger.json']);
});

test('mismatched, truncated or oversized package, then a local change before or after acceptance', async t => {
  const { inbox, publish } = await fixture(t);
  const reader = inbox();
  const files = sample('one');
  const { file } = await publish(1, files);
  await writeFile(file, JSON.stringify({ files: sample('other') }));
  assert.equal(await reader.candidate(''), undefined);
  await truncate(file, 16 * 1024 * 1024 + 1);
  assert.equal(await reader.candidate(''), undefined);
  await publish(1, files);
  const initial = await reader.candidate('');
  assert.ok(initial);
  await writeFile(initial.entry, 'changed');
  await assert.rejects(initial.accept());
  assert.equal(await reader.accepted(), undefined);
  await publish(2, sample('two'));
  const next = await reader.candidate('');
  assert.ok(next);
  await next.accept();
  await unlink(next.entry);
  assert.equal(await inbox().accepted(), undefined);
});

test('a linked state subtree is never used as a release destination', async t => {
  const { state, share, inbox, publish } = await fixture(t);
  await publish(1, sample('ok'));
  await symlink(share, join(state, 'hot'), 'junction');
  const before = await readdir(share);
  assert.equal(await inbox().candidate(''), undefined);
  assert.deepEqual(await readdir(share), before);
});

test('hard links at the feed, payload or accepted file boundary cannot be read or activated', async t => {
  const { path, state, inbox, publish } = await fixture(t);
  const reader = inbox();
  const { file } = await publish(1, sample('one'));
  const alias = join(state, 'alias');
  for (const item of [path, file]) {
    await link(item, alias);
    assert.equal(await reader.candidate(''), undefined);
    await unlink(alias);
  }
  const pending = await reader.candidate('');
  assert.ok(pending);
  await pending.accept();
  await link(pending.entry, alias);
  assert.equal(await inbox().accepted(), undefined);
});

test('complete production snapshot loads local Worker with TypeScript dependencies, CSS and HTML', async t => {
  const { state, share } = await fixture(t);
  const data = await snapshot(fileURLToPath(new URL('../../src/', import.meta.url)));
  const local = join(dirname(state), 'workspace/.runtime/ubuntu-dev');
  await mkdir(local, { recursive: true });
  const sender = await publisher(local, share);
  await sender.publish(data, () => true);
  const receiver = linuxInbox(state, share, sender.publicKey, host);
  const next = await receiver.candidate('');
  assert.ok(next && next.hash === data.hash);
  assert.equal(dirname(dirname(fileURLToPath(next.entry))), join(state, 'hot', host, data.hash));
  const worker = workerRuntime(next.entry, { home: state, pipe: {
    signal: new AbortController().signal, close() {},
    async rpc<T>(method: string) {
      assert.equal(method, 'Target.getTargets');
      return { targetInfos: [] } as T;
    },
  } });
  try { await worker.prepare(); }
  finally { await worker.close(); }
  await next.accept();
  assert.equal((await receiver.accepted())?.hash, data.hash);
  assert.equal(await receiver.candidate(data.hash), undefined);
  assert.equal(receiver.status(), 'watching');
  await sender.publish(null, () => false);
  assert.equal(await receiver.candidate(data.hash), undefined);
  assert.equal(receiver.status(), 'paused');
});
