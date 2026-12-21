import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { radarCache } from '../../src/adapters/reset-radar/radar-cache.ts';
import type { RadarSnapshot } from '../../src/adapters/reset-radar/radar-cache.ts';
import type { ResetEvent } from '../../src/backend/reset-radar/radar-controller.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const now = Date.UTC(2026, 11, 20);
const latest: ResetEvent = {
  id: '42', at: now - 1000, source: 'primary', kind: 'banked', text: '公开公告',
  observed: false, url: 'https://x.com/thsottiaux/status/42',
};
const primary = { checked: now, data: {
  latest, total: 1, validUntil: Infinity,
  scheduled: { ...latest, deadline: now + 60_000, conflict: false },
  watch: { text: 'another post', expiresAt: now + 120_000, url: null, chance: 0 },
} };
const history = { checked: now - 100, rows: [latest] };

test('a new worker restores only the public fields and original timestamps, even after a long shutdown', async t => {
  const dir = await tempdir(t), file = join(dir, 'public.json');
  const cache = radarCache(pathToFileURL(file));
  assert.equal(cache.read(now), undefined);
  const privateFields = { account: 'private', details: ['private'], toJSON: () => 'private' };
  const input = {
    ...privateFields,
    primary: { ...primary, ...privateFields, data: { ...primary.data, ...privateFields,
      latest: { ...latest, ...privateFields }, scheduled: { ...primary.data.scheduled, ...privateFields },
      watch: { ...primary.data.watch, ...privateFields } } },
    history: { ...history, ...privateFields, rows: [{ ...latest, ...privateFields }] },
  };
  assert.ok(cache.write(input));
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|account|details/);
  assert.deepEqual(radarCache(file).read(now + 86_400_000), { primary, history });
  assert.equal(cache.read(now - 1), undefined);
  for (const value of [{ primary }, { history }, { history: { checked: now, rows: [] } }]) {
    assert.ok(cache.write(value));
    assert.deepEqual(cache.read(now), value);
  }
  assert.deepEqual(await readdir(dir), ['public.json']);
  assert.ok(cache.clear());
  assert.ok(cache.clear());
  assert.equal(cache.read(now), undefined);
});

test('reject corrupt, oversized, non-primary or unsafe snapshots without overwriting a good cache', async t => {
  const file = join(await tempdir(t), 'public.json'), cache = radarCache(file);
  const invalid: RadarSnapshot[] = [
    {}, { history: { ...history, rows: [{ ...latest, source: 'backup' }] } },
    { history: { ...history, rows: [primary.data.scheduled] } },
    { history: { ...history, rows: [latest, latest] } },
    { history: { ...history, rows: [{ ...latest, url: 'https://x.com/thsottiaux/status/999' }] } },
    { history: { ...history, rows: [{ ...latest, at: now + 70_000 }] } },
    { primary: { ...primary, data: { ...primary.data, watch: { ...primary.data.watch, url: 'javascript:alert(1)' } } } },
    { primary: { ...primary, data: { ...primary.data, scheduled: { ...primary.data.scheduled, deadline: -1 } } } },
    { history: { ...history, rows: Array.from({ length: 500 }, (_, i) =>
      ({ ...latest, url: null, id: String(i), text: 'a'.repeat(2400) })) } },
  ];
  for (const value of invalid) {
    assert.ok(cache.write({ history }));
    assert.equal(cache.write(value), false);
    assert.deepEqual(cache.read(now), { history });
    await writeFile(file, JSON.stringify({ version: 1, ...value }));
    assert.equal(cache.read(now), undefined);
  }
  for (const json of ['{', 'null', JSON.stringify({ version: 2, history })]) {
    await writeFile(file, json);
    assert.equal(cache.read(now), undefined);
  }
});

test('unavailable destination does not throw or leave staged files', async t => {
  const dir = await tempdir(t), path = join(dir, 'cache.json');
  await mkdir(path);
  const cache = radarCache(path);
  assert.equal(cache.write({ history }), false);
  assert.equal(cache.read(now), undefined);
  assert.deepEqual(await readdir(dir), ['cache.json']);
});
