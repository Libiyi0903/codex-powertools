import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuotaSource, createUsageReader, linuxDesktopCli } from '../../src/adapters/app-server/account-source.ts';

const bundle = '/usr/lib/chatgpt/resources/codex';
const state = '/home/example/.local/state/codex-powertools-desktop';
const env = { POWERTOOLS_CODEX_CLI: bundle, POWERTOOLS_LINUX_STATE: state,
  POWERTOOLS_LINUX_CLI_STAMP: '8:100:123:1700000000000000001:1700000000000000002' };
function inspect(path: string) {
  return {
    uid: path === state ? 1000n : 0n, mode: path === state ? 0o700n : 0o755n,
    dev: 8n, ino: 100n, size: 123n, mtimeNs: 1700000000000000001n, ctimeNs: 1700000000000000002n,
    isFile: () => path === bundle, isDirectory: () => path !== bundle,
  };
}

test('Linux desktop uses only the launcher-verified package executable', () => {
  const paths: string[] = [];
  assert.equal(linuxDesktopCli(env, 1000, path => { paths.push(path); return inspect(path); }), bundle);
  assert.deepEqual(paths, [state, '/', '/usr', '/usr/lib', '/usr/lib/chatgpt', '/usr/lib/chatgpt/resources', bundle]);
  const unexpected = (path: string) => { paths.push(path); return inspect(path); };
  paths.length = 0;
  const denied = [
    { POWERTOOLS_CODEX_CLI: undefined }, { POWERTOOLS_CODEX_CLI: '/usr/local/bin/codex' },
    { POWERTOOLS_CODEX_CLI: 'codex' }, { POWERTOOLS_CODEX_CLI: bundle + '.exe' },
    { POWERTOOLS_LINUX_STATE: undefined }, { POWERTOOLS_LINUX_STATE: 'local' },
    { POWERTOOLS_LINUX_STATE: '/tmp/../state' }, { POWERTOOLS_LINUX_CLI_STAMP: undefined },
  ];
  for (const change of denied) {
    assert.equal(linuxDesktopCli({ ...env, ...change, PATH: '/usr/lib/chatgpt/resources' }, 1000, unexpected), undefined);
  }
  assert.equal(linuxDesktopCli(env, 0, inspect), undefined);
  assert.deepEqual(paths, []);
});

test('Linux desktop rejects symlinks, writable ancestry, unsafe state and replaced package files', () => {
  function change(at: string, replacement: Partial<ReturnType<typeof inspect>>) {
    const read = (p: string) => p === at ? { ...inspect(p), ...replacement } : inspect(p);
    assert.equal(linuxDesktopCli(env, 1000, read), undefined, at);
  }
  for (const dir of ['/', '/usr', '/usr/lib', '/usr/lib/chatgpt', '/usr/lib/chatgpt/resources']) {
    change(dir, { uid: 1000n });
    change(dir, { isDirectory: () => false });
    change(dir, { mode: 0o775n });
  }
  change(state, { uid: 1001n });
  change(state, { mode: 0o777n });
  change(state, { isDirectory: () => false });
  change(bundle, { uid: 1000n });
  change(bundle, { isFile: () => false });
  for (const mode of [0o775n, 0o757n, 0o644n, 0o4755n]) change(bundle, { mode });
  for (const k of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) {
    change(bundle, { [k]: inspect(bundle)[k] + 1n });
  }
  assert.equal(linuxDesktopCli(env, 1000, () => { throw new Error('missing'); }), undefined);
});

test('isolated or cancelled reads stay offline', async () => {
  for (const isolated of [false, true]) {
    const signal = isolated ? new AbortController().signal : AbortSignal.abort();
    const quota = createQuotaSource('unused', isolated);
    const usage = createUsageReader('unused', isolated, 'test');
    assert.deepEqual(await quota.read(signal), { state: 'unavailable' });
    assert.deepEqual(await usage({ binding: 'a', member: 'm' }, signal), { state: 'unavailable' });
  }
});
