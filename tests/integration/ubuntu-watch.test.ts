import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pairedUpdates } from '../../scripts/launchers/linux-updates.ts';
import { releases } from '../../scripts/local-release-store.ts';
import { publisher } from '../../scripts/ubuntu-feed.ts';
import { guestStatus, ubuntuChannel } from '../../scripts/ubuntu-watch.ts';
import { watchControl } from '../../scripts/watch-local-updates.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

async function fixture(t: TestContext) {
  const root = await tempdir(t), host = join(root, '1'.repeat(64));
  const repo = join(root, 'project'), local = join(repo, '.runtime/ubuntu-dev');
  const state = join(root, 'state'), share = join(root, 'exchange');
  for (const folder of [state, share, local, host, ...['.git', 'scripts', 'tests', 'src/bootstrap',
    'src/adapters/desktop', 'src/frontend'].map(dir => join(repo, dir))])
    await mkdir(folder, { recursive: true, mode: 0o700 });
  const branch = (name: string) => writeFile(join(repo, '.git/HEAD'), 'ref: refs/heads/' + name + '\n');
  await branch('biyi');
  const worker = join(repo, 'src/bootstrap/desktop-plugin-worker.ts');
  for (const name of ['package.json', 'tsconfig.json']) await writeFile(join(repo, name), '{}');
  await writeFile(join(repo, 'src/adapters/desktop/worker-pipe-client.ts'), 'export {};');
  await writeFile(worker, 'export default 123');
  const sink = await publisher(local, share);
  const initial = 'a'.repeat(64);
  await writeFile(join(host, 'package.json'), JSON.stringify({
    powertoolsUbuntu: { schema: 1, publicKey: sink.publicKey, source: initial },
  }));
  const receiver = () => pairedUpdates(host, state, share)!;
  const builds = releases(repo);
  const phases: string[] = [];
  const begin = (check: () => Promise<boolean>) =>
    ubuntuChannel(repo, sink, () => true, phase => phases.push(phase), check);
  return { repo, branch, receiver, share, state, initial, builds, worker, phases, begin, sink };
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    try { if (await check()) return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await wait(20);
  }
  assert.fail('Missing asynchronous diagnostic snapshot');
}

// The local log and shared receipt have independent atomic writers. Reading
// either previous file during rename can make Windows reject the replacement
// with EPERM. Observe the new file IDs before opening either snapshot.
function snapshots(...files: string[]) {
  const previous = new Map<string, bigint>();
  return async () => {
    for (const file of files) {
      await until(async () => {
        const { ino } = await stat(file, { bigint: true });
        if (previous.get(file) === ino) return false;
        previous.set(file, ino);
        return true;
      });
    }
  };
}

test('Ubuntu groups busy reasons, records transitions locally and clears the Windows cause after handover', async t => {
  const { receiver, share, state, initial } = await fixture(t);
  const guest = receiver(), target = 'b'.repeat(64);
  const file = join(state, 'hot-updates.jsonl');
  const receipt = join(share, 'ubuntu.json');
  const nextSnapshot = snapshots(receipt, file);
  const rows = async () => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const since = Date.now();
  let now = since;
  t.mock.method(Date, 'now', () => now);
  const detail = { stage: 'initial', reason: 'draft', target, extra: 'private-string' } as const;
  guest.report(initial, 'busy', 1, 1, detail);
  await nextSnapshot();
  assert.equal(guestStatus(share)?.diagnostic?.attempts, 1);
  now += 1000;
  guest.report(initial, 'busy', 1, 1, detail);
  now += 3000;
  guest.report(initial, 'busy', 1, 1, detail);
  await nextSnapshot();
  const diagnostic = { stage: 'initial', reason: 'draft', target: target.slice(0, 10), since, attempts: 3 };
  assert.deepEqual(guestStatus(share)?.diagnostic, diagnostic);
  const raw = await readFile(receipt, 'utf8');
  assert.deepEqual(JSON.parse(raw).diagnostic, diagnostic);
  assert(!raw.includes('private-string') && !raw.includes(target));

  now += 100;
  guest.report(initial, 'busy', 1, 1, { ...detail, stage: 'preflight', reason: 'thread-status' });
  await nextSnapshot();
  assert.deepEqual(guestStatus(share)?.diagnostic, { ...diagnostic, stage: 'preflight', reason: 'thread-status',
    since: now, attempts: 1 });
  guest.report(initial, 'busy', 1, 1, { ...detail, stage: 'preflight', reason: 'thread-status' });
  guest.report(target, 'mounted', 1, 1, detail);
  await nextSnapshot();
  assert.equal(guestStatus(share)?.phase, 'mounted');
  assert.equal(guestStatus(share)?.diagnostic, undefined);
  const history = await rows();
  assert.equal(history.at(-1).phase, 'mounted');
  assert.deepEqual(history.map(r => [r.reason, r.attempts]), [['draft', 3], ['thread-status', 2], [undefined, 1]]);
  assert.equal(history[0].target, target);
  assert.equal(history[0].since, since);
  assert(!JSON.stringify(history).includes('private-string'));
  if (process.platform === 'linux') assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('Ubuntu reports draft and popup blockers separately without exposing page content', async t => {
  const { receiver, share, initial } = await fixture(t);
  const guest = receiver(), target = 'b'.repeat(64);
  const nextSnapshot = snapshots(join(share, 'ubuntu.json'));
  for (const reason of ['draft', 'draft-inactive', 'draft-preview', 'draft-node',
    'popup', 'popup-menu', 'popup-dialog', 'popup-popover', 'popup-preview',
    'popup-native', 'popup-preview-unanchored'] as const) {
    const detail = { stage: 'initial', reason, target, content: 'private draft' } as const;
    guest.report(initial, 'busy', 1, 1, detail);
    await nextSnapshot();
    assert.equal(guestStatus(share)?.diagnostic?.reason, reason);
    assert.equal(guestStatus(share)?.diagnostic?.attempts, 1);
    assert(!(await readFile(join(share, 'ubuntu.json'), 'utf8')).includes(detail.content));
  }
});

test('Ubuntu bounds local diagnostics and will not serialize unknown reasons or raw page data', async t => {
  const { receiver, share, state, initial } = await fixture(t);
  const guest = receiver();
  const detail = { stage: 'commit', reason: 'input', target: 'b'.repeat(64) } as const;
  for (let i = 0; i < 70; i++) guest.report(initial, 'busy', 1, 1, { ...detail, reason: i % 2 ? 'draft' : 'input' });
  guest.report(initial, 'failed', 1, 0, { ...detail, reason: 'sensitive text' as never });
  const file = join(state, 'hot-updates.jsonl');
  await until(async () => guestStatus(share)?.phase === 'failed' && (await readFile(file, 'utf8')).includes('"phase":"failed"'));
  const local = await readFile(file, 'utf8');
  assert.equal(local.trim().split('\n').length, 64);
  assert(!local.includes('sensitive text'));
  assert(!(await readFile(join(share, 'ubuntu.json'), 'utf8')).includes('sensitive text'));
  assert.equal(guestStatus(share)?.diagnostic, undefined);
});

test('a local log failure does not prevent receipts or updates', async t => {
  const { receiver, share, state, initial, begin } = await fixture(t);
  const guest = receiver();
  const nextSnapshot = snapshots(join(share, 'ubuntu.json'));
  await mkdir(join(state, 'hot-updates.jsonl'));
  await begin(async () => true)();
  const next = await guest.candidate(initial);
  assert(next);
  guest.report(initial, 'busy', 1, 1, { stage: 'initial', reason: 'registry', target: next.hash });
  await nextSnapshot();
  assert.equal(guestStatus(share)?.diagnostic?.reason, 'registry');
  await next.accept();
  guest.report(next.hash, 'updated', 1, 1);
  await nextSnapshot();
  assert.equal(guestStatus(share)?.phase, 'updated');
  assert.equal((await receiver().initial()).hash, next.hash);
});

test('Windows displays only strict diagnostic fields, preserving legacy receipts', async t => {
  const dir = await tempdir(t);
  const heartbeat = Date.now();
  const raw = { session: '00000000-0000-0000-0000-000000000000', source: 'a'.repeat(64),
    phase: 'busy', windows: 1, mounted: 1, feed: 'watching', heartbeat, untrusted: 'sensitive text' };
  const row = { session: '00000000', source: 'aaaaaaaaaa', phase: 'busy', windows: 1, mounted: 1, feed: 'watching' };
  const diagnostic = { stage: 'preflight', reason: 'cloud-timeout', target: 'bc'.repeat(5), since: heartbeat, attempts: 1 };
  async function read(diagnostic?: unknown) {
    await writeFile(join(dir, 'ubuntu.json'), JSON.stringify({ ...raw, diagnostic }));
    return guestStatus(dir, heartbeat);
  }
  assert.deepEqual(await read(), row);
  assert.deepEqual(await read(diagnostic), { ...row, diagnostic });
  for (const value of [null, 'sensitive text', [diagnostic], { ...diagnostic, stage: '__proto__' },
    { ...diagnostic, reason: 'unknown-issue' }, { ...diagnostic, target: raw.source },
    { ...diagnostic, target: '../secret/' }, { ...diagnostic, since: heartbeat + 1 },
    { ...diagnostic, since: -1 }, { ...diagnostic, attempts: 0 }, { ...diagnostic, attempts: 1.5 },
    { ...diagnostic, attempts: '7' }, { ...diagnostic, attempts: 2 ** 32 },
    { ...diagnostic, extra: 'sensitive text' }]) assert.deepEqual(await read(value), row);
  raw.phase = 'mounted';
  assert.deepEqual(await read(diagnostic), { ...row, phase: 'mounted' });
});

test('Windows ready payload to pinned Ubuntu worker, branch pause, resume, and last local version', async t => {
  const { repo, branch, receiver, share, initial, builds, phases, begin } = await fixture(t);
  const hash = await builds.fingerprint();
  const key = await builds.publish(hash, async () => {});
  let checks = 0;
  const tick = begin(async () => { checks++; return true; });
  const guest = receiver();
  assert.equal((await guest.initial()).hash, initial);
  await tick();
  assert.equal(phases.at(-1), 'watching');
  assert.equal(checks, 0);
  const next = await guest.candidate(initial);
  assert.equal(next?.hash, hash);
  await branch('dev');
  await tick();
  assert.equal(phases.at(-1), 'branch-paused');
  assert.equal(next!.valid(), false);
  await branch('main');
  await tick();
  assert.equal(await guest.candidate(initial), undefined);
  await branch('biyi');
  await tick();
  const resumed = await guest.candidate(initial);
  assert.ok(resumed && resumed.valid());
  await resumed.accept();
  guest.report(hash, 'updated', 1, 1);
  for (let i = 0; i < 50 && !guestStatus(share); i++) await wait(20);
  const row = guestStatus(share)!;
  assert.equal(row.source, hash.slice(0, 10));
  assert.equal(row.phase, 'updated');
  assert.equal(guestStatus(share, Date.now() + 20000), undefined);
  assert.equal(await builds.request(), key);
  await watchControl(repo).disable();
  await tick();
  assert.equal(phases.at(-1), 'paused');
  assert.equal((await receiver().initial()).hash, hash);
});

test('a ready Windows build replaces a due pause directly, including a return to a cached version', async t => {
  const { repo, receiver, initial, builds, worker, sink } = await fixture(t);
  const host = join(repo, '.runtime/desktop-host');
  const control = watchControl(repo);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await mkdir(host);
  await writeFile(join(host, 'state.json'), JSON.stringify({
    run: 'test', phase: 'connected', heartbeat: now, summary: { windows: 1 },
  }));
  assert.ok(await control.report('test', 'test', 'checking'));
  const writes: (string | null)[] = [];
  const tick = ubuntuChannel(repo, {
    async publish(data, valid) {
      await sink.publish(data, valid);
      writes.push(data?.hash ?? null);
    },
  }, () => true, () => {}, async () => assert.fail('Windows owns the checks'));
  const guest = receiver();
  let current = initial;
  for (const version of [123, 456, 123]) {
    await writeFile(worker, 'export default ' + version);
    const hash = await builds.fingerprint();
    await tick();
    assert.deepEqual(writes.splice(0), [null]);
    assert.equal(await guest.candidate(current), undefined);
    now += 3500;
    await builds.publish(hash, async () => {});
    await tick();
    assert.deepEqual(writes.splice(0), [hash]);
    const next = await guest.candidate(current);
    assert.ok(next && next.hash === hash && next.valid());
    await next.accept();
    current = hash;
  }
  assert.equal((await guest.initial()).hash, current);
});

test('Windows checks keep only the accepted live build available until a direct handover or a failure', async t => {
  const { repo, receiver, initial, builds, worker, share, phases, begin } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const host = join(repo, '.runtime/desktop-host');
  await mkdir(host);
  const control = watchControl(repo);
  const tick = begin(async () => assert.fail('Windows owns the checks'));
  const guest = receiver();
  const feed = async () => JSON.parse(await readFile(join(share, 'feed.json'), 'utf8'));
  async function connected(hash: string) {
    await writeFile(join(host, 'state.json'), JSON.stringify({ run: 'test', phase: 'connected', heartbeat: now,
      release: hash.slice(0, 10), summary: { windows: 1, counts: { bound: 1 } } }));
    assert.ok(await control.report('test', 'test', 'watching'));
  }
  const first = await builds.fingerprint();
  await builds.accept(await builds.publish(first, async () => {}));
  await connected(first);
  await tick();
  await (await guest.candidate(initial))!.accept();
  const original = await feed();
  await writeFile(worker, 'export default 456');
  await tick();
  assert.equal(phases.at(-1), 'waiting-windows');
  assert.deepEqual(await feed(), original);
  assert.ok(await control.report('test', 'test', 'checking'));
  now += 4000;
  await tick();
  assert.equal((await feed()).issuedAt, now);
  assert.equal((await feed()).generation, original.generation);
  assert.equal(await guest.candidate(first), undefined);
  assert.equal(guestStatus(share), undefined); // No guest receipt grants publication.
  const second = await builds.fingerprint();
  const key = await builds.publish(second, async () => {});
  // Windows is accepting the new key during the first candidate read.
  // The next read sees the complete mailbox. A signed pause in between
  // would consume an extra generation, even if no reader saw that pause.
  const lock = join(repo, '.runtime/release.lock');
  await mkdir(lock);
  const lstat = fs.lstatSync;
  let exchanged = false;
  const probe = t.mock.method(fs, 'lstatSync', ((path: string, options: fs.StatOptions) => {
    const result = lstat(path, options);
    if (path === lock && !exchanged) {
      fs.rmdirSync(lock);
      exchanged = true;
    }
    return result;
  }) as typeof fs.lstatSync);
  try {
    syncBuiltinESMExports();
    await tick();
    assert.ok(exchanged);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await feed()).generation, original.generation + 1);
  const next = await guest.candidate(first);
  assert.equal(next?.hash, second);
  await next!.accept();
  await connected(second);
  await writeFile(worker, 'export default 789');
  await tick();
  assert.equal((await feed()).source, ''); // Short release alone, not accepted.
  await builds.accept(key);
  await writeFile(worker, 'export default 456');
  await tick();
  assert.equal((await feed()).source, second);
  await writeFile(worker, 'export default 789');
  assert.ok(await control.report('test', 'test', 'check-failed'));
  await tick();
  assert.equal((await feed()).source, '');
  assert.equal(phases.at(-1), 'check-failed');
});

test('without a Windows client, only stable checked saves publish and a failed check stays paused', async t => {
  const { repo, branch, receiver, initial, builds, worker, phases, begin } = await fixture(t);
  let checks = 0;
  const tick = begin(async () => {
    if (++checks === 1) { await branch('dev'); await branch('biyi'); }
    return checks !== 3;
  });
  const guest = receiver();
  await tick();
  assert.equal(checks, 1);
  assert.equal(await guest.candidate(initial), undefined);
  await tick();
  assert.equal(phases.at(-1), 'check-failed');
  await tick();
  assert.equal(checks, 3);
  await writeFile(join(repo, 'tests/new.test.ts'), 'export {}');
  await tick();
  assert.equal(checks, 5);
  const next = await guest.candidate(initial);
  assert.equal(next?.hash, await builds.fingerprint());
  assert.equal(await builds.request(), null);
  const css = 'body { color: red }';
  await writeFile(join(repo, 'src/frontend/shell.css'), css);
  await tick();
  assert.equal(next!.valid(), false);
  const saved = await guest.candidate(initial);
  assert.equal(await readFile(new URL('../frontend/shell.css', saved!.entry), 'utf8'), css);
  await writeFile(worker, '// @powertools-isolated-only');
  await tick();
  assert.equal(phases.at(-1), 'isolated-source');
  assert.equal(saved!.valid(), false);
});
