import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { usageProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import { createUsageReader } from '../../src/adapters/app-server/account-source.ts';
import { readUsage } from '../../src/backend/overview/account-usage-model.ts';
import type { UsageView } from '../../src/contracts/account-usage.ts';
import type { QuotaOwner } from '../../src/backend/quota/quota-controller.ts';

const home = process.cwd();
const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const account = { type: 'chatgpt', email: 'test@example.invalid', workspaceName: 'private', planType: 'plus' };
const identity = { account, userId: 'alice', workspaceRouting: { chatgptAccountId: 'space' } };
const hash = (value: string) => createHash('sha256').update('salt:' + value).digest('hex');
const owner = { binding: hash('space'), member: hash(JSON.stringify(['member', 'alice'])) };
const dailyUsageBuckets = [{ startDate: '2024-02-29', tokens: 5 }];
const workspaceUsage = { summary: { privateField: 100 }, dailyUsageBuckets };

function start(desktop: QuotaOwner = owner) {
  const sent: object[] = [], output: UsageView[] = [];
  const flow = usageProtocol(home, 'salt', desktop, message => sent.push(message), result => output.push(result));
  const reply = (id: number, result: unknown) => flow.receive({ id, result });
  flow.begin();
  return { ...flow, reply, sent, output };
}

test('usage checks the desktop member around one parameter-free read and forwards only daily usage', () => {
  const { begin, sent, output, reply, receive } = start();
  begin();
  reply(1, { codexHome: home });
  receive({ method: 'account/updated', params: { authMode: 'chatgpt' } });
  reply(2, identity);
  reply(2, identity);
  reply(4, identity);
  reply(3, { ...workspaceUsage, secret: 'private' });
  receive({ method: 'account/rateLimits/updated' });
  assert.equal(output.length, 0);
  reply(4, identity);
  reply(4, identity);
  begin();
  assert.deepEqual(sent, [
    { id: 1, method: 'initialize', params: {
      clientInfo: { name: 'codex_powertools', version: packageVersion }, capabilities: { experimentalApi: true },
    } },
    { method: 'initialized' },
    { id: 2, method: 'account/read', params: { refreshToken: false } },
    { id: 3, method: 'account/usage/read' },
    { id: 4, method: 'account/read', params: { refreshToken: false } },
  ]);
  const result = output[0];
  assert.ok(result?.state === 'ready' && Number.isSafeInteger(result.checkedAt));
  assert.deepEqual(output, [{ state: 'ready', checkedAt: result.checkedAt, days: dailyUsageBuckets }]);
});

test('wrong home, missing desktop member or unsupported login never trigger usage', async () => {
  const missing = start({ binding: owner.binding });
  assert.deepEqual(missing.sent, []);
  assert.deepEqual(missing.output, [{ state: 'identity' }]);
  for (const codexHome of [home + '-other', '.', null]) {
    const other = start();
    other.reply(1, { codexHome });
    assert.equal(other.sent.length, 1);
    assert.deepEqual(other.output, [{ state: 'identity' }]);
  }
  for (const [account, state] of [[null, 'signed-out'], [{ type: 'apiKey' }, 'unsupported'],
    [{ type: 'amazonBedrock' }, 'unsupported']] as const) {
    const { sent, reply, output } = start();
    reply(1, { codexHome: home });
    reply(2, { ...identity, account });
    assert.equal(sent.length, 3);
    assert.deepEqual(output, [{ state }]);
  }
  const signal = new AbortController().signal;
  assert.deepEqual(await createUsageReader(home, true, 'salt')(owner, signal), { state: 'unavailable' });
  assert.deepEqual(await createUsageReader(home, false, 'salt')(owner, AbortSignal.abort()), { state: 'unavailable' });
});

test('missing or conflicting member and routing before or after the read cannot expose workspace usage', () => {
  for (const invalid of [
    { ...identity, workspaceRouting: null, account: { ...account, accountId: 'space' } },
    { ...identity, workspaceRouting: { chatgptAccountId: 'elsewhere' } },
    { ...identity, account: { ...account, accountId: 'elsewhere' } },
    { ...identity, userId: null },
    { ...identity, userId: 'bob' },
  ]) {
    for (const before of [true, false]) {
      const { sent, reply, output } = start();
      reply(1, { codexHome: home });
      reply(2, before ? invalid : identity);
      reply(3, workspaceUsage);
      reply(4, before ? identity : invalid);
      assert.deepEqual(output, [{ state: 'identity' }]);
      assert.equal(sent.length, before ? 3 : 5);
    }
  }
  const { reply, output } = start();
  reply(1, { codexHome: home });
  reply(2, identity);
  reply(3, workspaceUsage);
  reply(4, { ...identity, account: { ...account, email: 'other@example.invalid' } });
  assert.deepEqual(output, [{ state: 'identity' }]);
});

test('auth changes in flight invalidate the pending result even if the same account returns', () => {
  for (const method of ['account/updated', 'account/login/completed', 'account/logout/completed',
    'account/chatgptAuthTokens/refresh']) {
    const { reply, receive, output } = start();
    reply(1, { codexHome: home });
    reply(2, identity);
    reply(3, workspaceUsage);
    receive({ method, params: { authMode: 'chatgpt' } });
    reply(4, identity);
    assert.deepEqual(output, [{ state: 'identity' }]);
  }
});

test('usage auth and service errors are sanitized and terminal, without retries', () => {
  for (const [code, message, state] of [[401, 'denied', 'signed-out'], [403, 'forbidden', 'signed-out'],
    [-32602, 'HTTP 401', 'signed-out'], [-32601, 'unknown method', 'unsupported'],
    [-1, 'network', 'network'], [-1, 'timeout', 'timeout'], [-1, 'error', 'failed']] as const) {
    const { begin, sent, output, receive, reply } = start();
    reply(1, { codexHome: home });
    reply(2, identity);
    receive({ id: 3, error: { code, message: message + ' private details' } });
    begin();
    reply(3, workspaceUsage);
    reply(4, identity);
    assert.deepEqual(output, [{ state }]);
    assert.equal(sent.length, 4);
  }
});

test('usage preserves real zeros, rejects thread data and marks malformed or duplicate days unknown', () => {
  const result = readUsage({
    summary: {},
    dailyUsageBuckets: [
      { startDate: '2026-03-04', tokens: -1 },
      { startDate: '2026-03-01', tokens: 9 },
      { startDate: '2026-03-01', tokens: 9 },
      { startDate: '2026-03-03', tokens: 0, secret: 'private' },
      { startDate: '2026-02-29', tokens: 3 },
      { startDate: '2026-03-03T00:00:00Z', tokens: 1 }, null,
    ],
  });
  assert.ok(result.state === 'ready');
  assert.deepEqual(result.days, [
    { startDate: '2026-03-01', tokens: null },
    { startDate: '2026-03-03', tokens: 0 },
    { startDate: '2026-03-04', tokens: null },
  ]);
  assert.deepEqual(readUsage({ ...workspaceUsage, threadUsage: {} }), { state: 'failed' });
  assert.deepEqual(readUsage({ dailyUsageBuckets }), { state: 'failed' });
  for (const summary of [null, [], 'invalid']) {
    assert.deepEqual(readUsage({ summary, dailyUsageBuckets }), { state: 'failed' });
  }
  const noDays = readUsage({ summary: {}, dailyUsageBuckets: null });
  assert.ok(noDays.state === 'ready');
  assert.deepEqual(noDays.days, []);
});
