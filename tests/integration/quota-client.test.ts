import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { quotaProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import type { DesktopQuota, QuotaResult } from '../../src/backend/quota/quota-controller.ts';

const home = process.cwd();
const alice = { type: 'chatgpt', email: 'only-for-test@example.invalid', workspaceName: 'private', planType: 'plus' };
const bob = { ...alice, email: 'unrelated@example.invalid' };
const other = { ...alice, workspaceName: 'elsewhere' };
const weekly = {
  limitId: 'codex', planType: 'plus', primary: { usedPercent: 37, windowDurationMins: 10080, resetsAt: null },
  credits: { id: 'never-print' },
};
const raw = { rateLimitsByLimitId: { codex: weekly }, accountId: 'local-account', rateLimitResetCredits: { id: 'secret' } };

function run(bindingSalt?: string, desktop?: () => DesktopQuota | undefined) {
  const sent: object[] = [], output: QuotaResult[] = [], bindings: (string | undefined)[] = [];
  let invalidations = 0;
  const flow = quotaProtocol(home, msg => sent.push(msg), (result, binding) => {
    output.push(result);
    bindings.push(binding);
  }, { bindingSalt, desktop, invalidated: () => invalidations++ });
  flow.begin();
  const receive = flow.receive;
  const reply = (id: number, result: unknown) => receive({ id, result });
  return { sent, output, receive, reply, repeat: flow.repeat, bindings, invalidations: () => invalidations };
}

test('only read-only RPCs, stable identity and normalized response reach the renderer', () => {
  const { sent, output, receive, reply } = run();
  receive({ method: 'account/updated', params: { authMode: 'chatgpt' } });
  reply(1, { codexHome: home });
  reply(999, { account: bob });
  reply(2, { account: alice });
  reply(3, raw);
  assert.equal(output.length, 0);
  reply(4, { account: { ...alice, email: alice.email.toUpperCase() } });
  reply(4, { account: bob });
  assert.deepEqual(output, [{ state: 'ready', windows: [{ minutes: 10080, remaining: 63, resetsAt: null }] }]);
  assert.deepEqual(sent.slice(1), [
    { method: 'initialized' },
    { id: 2, method: 'account/read', params: { refreshToken: false } },
    { id: 3, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } },
    { id: 4, method: 'account/read', params: { refreshToken: false } },
  ]);
  assert.doesNotMatch(JSON.stringify([sent, output]), /@|secret|never-print|local-account|private|plus/);
});

test('Plus orders both live Codex windows by duration and preserves an exhausted five-hour window', () => {
  const five = { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 600 };
  for (const [primary, secondary] of [[five, weekly.primary], [weekly.primary, five]]) {
    const { reply, output } = run();
    reply(1, { codexHome: home });
    reply(2, { account: alice });
    reply(3, { rateLimitsByLimitId: { codex: { ...weekly, primary, secondary } } });
    assert.equal(output.length, 0);
    reply(4, { account: alice });
    assert.deepEqual(output, [{ state: 'ready', windows: [
      { minutes: 300, remaining: 0, resetsAt: five.resetsAt },
      { minutes: 10080, remaining: 63, resetsAt: null },
    ] }]);
  }
});

test('same-tier identity and workspace changes, missing user, plan mismatch or wrong home never publish', () => {
  for (const account of [bob, other, null, { ...alice, planType: 'free' }, { type: 'chatgpt', planType: 'plus' }]) {
    const { output, reply } = run();
    reply(1, { codexHome: home });
    reply(2, { account: alice });
    reply(3, raw);
    reply(4, { account });
    assert.deepEqual(output, [{ state: account ? 'identity' : 'signed-out' }]);
  }
  for (const key of ['home', 'plan', 'accountId']) {
    const { output, reply } = run();
    reply(1, { codexHome: key === 'home' ? home + '-other' : home });
    reply(2, { account: key === 'accountId' ? { ...alice, accountId: 'someone-else' } : alice });
    reply(3, key === 'plan' ? { rateLimits: { ...weekly, planType: 'free' } } : raw);
    assert.deepEqual(output, [{ state: 'identity' }]);
  }
});

test('no login, unsupported authentication and ambiguous identity stop before quota lookup', () => {
  for (const [account, state] of [[null, 'signed-out'], [{ type: 'apiKey' }, 'unsupported'],
    [{ type: 'chatgpt' }, 'identity']] as const) {
    const { sent, output, reply } = run();
    reply(1, { codexHome: home });
    reply(2, { account });
    assert.deepEqual(output, [{ state }]);
    assert.equal(sent.length, 3);
  }
});

test('auth change in flight rejects old response, out-of-order messages and secret errors are suppressed', () => {
  const { output, receive, reply } = run();
  reply(1, { codexHome: home });
  reply(2, { account: alice });
  receive({ method: 'account/updated', params: { authMode: null } });
  reply(3, raw);
  reply(4, { account: alice });
  assert.deepEqual(output, [{ state: 'identity' }]);
  for (const [message, state] of [['401 unauthorized', 'signed-out'], ['timed out', 'timeout'],
    ['network connection failed', 'network'], ['other', 'failed']] as const) {
    const run2 = run();
    run2.reply(1, { codexHome: home });
    run2.reply(2, { account: alice });
    run2.receive({ id: 3, error: { message: message + ' secret' } });
    assert.deepEqual(run2.output, [{ state }]);
  }
});

test('a limits notification between reads gets rechecked instead of exposing the unverified payload', () => {
  const { sent, output, receive, reply } = run();
  reply(1, { codexHome: home });
  reply(2, { account: alice });
  reply(3, raw);
  receive({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'other' } } });
  assert.equal(sent.length, 5);
  receive({ method: 'account/rateLimits/updated', params: { rateLimits: { ...weekly, primary: null } } });
  reply(4, { account: alice });
  assert.equal(output.length, 0);
  assert.deepEqual(sent.at(-1), { id: 5, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
  reply(5, { rateLimitsByLimitId: {} });
  reply(6, { account: alice });
  assert.deepEqual(output, [{ state: 'no-limits' }]);
});

const initial = { method: 'account/updated', params: { authMode: 'chatgpt' } };
const logout = { method: 'account/updated', params: { authMode: null } };
const login = { method: 'account/login/completed', params: { success: true } };

test('a matching desktop reply during startup saves the quota RPC but still needs both account reads', () => {
  const binding = createHash('sha256').update('salt:' + raw.accountId).digest('hex');
  const routed = { account: alice, workspaceRouting: { chatgptAccountId: raw.accountId } };
  for (const matches of [true, false]) {
    const flow = run('salt', () => ({ binding, primary: weekly.primary }));
    flow.reply(1, { codexHome: home });
    flow.reply(2, routed);
    assert.equal(flow.output.length, 0);
    assert.deepEqual(flow.sent.at(-1), { id: 3, method: 'account/read', params: { refreshToken: false } });
    flow.reply(3, matches ? routed : { account: alice, workspaceRouting: { chatgptAccountId: 'changed' } });
    assert.equal(flow.output[0]?.state, matches ? 'ready' : 'identity');
    assert.equal(flow.bindings[0], matches ? binding : undefined);
  }
  for (const before of [{ account: alice }, { account: alice, workspaceRouting: { chatgptAccountId: 'other' } }]) {
    const flow = run('salt', () => ({ binding, primary: weekly.primary }));
    flow.reply(1, { codexHome: home });
    flow.reply(2, before);
    assert.equal((flow.sent.at(-1) as { method: string }).method, 'account/rateLimits/read');
    flow.reply(3, raw);
    if (before.workspaceRouting) assert.equal(flow.output[0]?.state, 'identity');
  }
});

test('a native startup pair is reused only by the confirmed workspace member, without a second limits request', () => {
  const hash = (value: string) => createHash('sha256').update('salt:' + value).digest('hex');
  const binding = hash(raw.accountId);
  const member = hash(JSON.stringify(['member', 'second']));
  for (const userId of ['first', undefined, 'second']) {
    const account = { account: alice, userId, workspaceRouting: { chatgptAccountId: raw.accountId } };
    const flow = run('salt', () => ({ binding, member, primary: weekly.primary }));
    flow.reply(1, { codexHome: home });
    flow.reply(2, account);
    flow.reply(3, account);
    assert.equal(flow.output[0]?.state, userId === 'second' ? 'ready' : 'identity');
    assert.doesNotMatch(JSON.stringify(flow.sent), /rateLimits/);
    assert.doesNotMatch(JSON.stringify(flow.output), /first|second|member|subject|binding/);
  }
});

function ready(salt?: string) {
  const flow = run(salt);
  flow.reply(1, { codexHome: home });
  flow.receive(initial);
  flow.reply(2, { account: alice });
  flow.reply(3, raw);
  flow.reply(4, { account: alice });
  assert.equal(flow.output[0]?.state, 'ready');
  return flow;
}

test('a reusable connection rechecks identity on both sides and keeps the binding private', () => {
  const { sent, repeat, receive, reply, output, bindings, invalidations } = ready('test-salt');
  receive({ method: 'account/rateLimits/updated', params: { rateLimits: weekly } });
  repeat();
  repeat();
  reply(4, { account: bob });
  reply(5, { account: alice });
  reply(6, { ...raw, rateLimitsByLimitId: { codex: { ...weekly, primary: { ...weekly.primary, usedPercent: 58 } } } });
  assert.equal(output.length, 1);
  reply(7, { account: alice });
  assert.deepEqual(output[1], { state: 'ready', windows: [{ minutes: 10080, remaining: 42, resetsAt: null }] });
  assert.deepEqual(sent.slice(5), [
    { id: 5, method: 'account/read', params: { refreshToken: false } },
    { id: 6, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } },
    { id: 7, method: 'account/read', params: { refreshToken: false } },
  ]);
  const digest = createHash('sha256').update('test-salt:' + raw.accountId).digest('hex');
  assert.deepEqual(bindings, [digest, digest]);
  assert.equal(invalidations(), 0);
  assert.doesNotMatch(JSON.stringify([sent, output]), /@|local-account|test-salt|[a-f0-9]{64}/);
  assert.deepEqual(ready().bindings, [undefined]);
  const noId = run('test-salt');
  noId.reply(1, { codexHome: home });
  noId.reply(2, { account: alice });
  noId.reply(3, { rateLimits: weekly });
  noId.reply(4, { account: alice });
  assert.deepEqual(noId.bindings, [undefined]);
});

test('a different user, workspace or limits account cannot replace the previous binding', () => {
  for (const change of ['user', 'workspace', 'limits', 'missing', 'after']) {
    const { sent, repeat, reply, output, bindings, invalidations } = ready('test-salt');
    repeat();
    reply(5, { account: change === 'user' ? bob : change === 'workspace' ? other : alice });
    reply(6, { ...raw, accountId: change === 'limits' ? 'different' : change === 'missing' ? null : raw.accountId });
    reply(7, { account: change === 'after' ? bob : alice });
    assert.deepEqual(output.slice(1), [{ state: 'identity' }]);
    assert.equal(bindings[1], undefined);
    assert.equal(invalidations(), 1);
    const count = sent.length;
    repeat();
    assert.equal(sent.length, count);
  }
});

test('only one non-logout notice before the first identity reply may be ignored', () => {
  for (const authMode of ['chatgpt', 'chatgptAuthTokens']) {
    const { output, reply, receive, invalidations } = run();
    reply(1, { codexHome: home });
    receive({ method: 'account/updated', params: { authMode, reason: 'workspaceRoutingReady' } });
    reply(2, { account: alice });
    reply(3, raw);
    reply(4, { account: alice });
    assert.equal(output[0]?.state, 'ready');
    assert.equal(invalidations(), 0);
  }
  for (const notifications of [[logout], [login], [initial, initial]]) {
    const { output, reply, receive, invalidations } = run();
    reply(1, { codexHome: home });
    for (const notice of notifications) receive(notice);
    reply(2, { account: alice });
    assert.deepEqual(output, [{ state: 'identity' }]);
    assert.equal(invalidations(), 1);
  }
});

test('initial sign-out or failure never schedules a repeat or an immediate invalidation loop', () => {
  for (const error of [null, '401 unauthorized', 'network connection failed']) {
    const { output, reply, receive, repeat, sent, invalidations } = run();
    reply(1, { codexHome: home });
    if (error) receive({ id: 2, error: { message: error } });
    else reply(2, { account: null });
    repeat();
    assert.equal(sent.length, 3);
    assert.equal(output.length, 1);
    assert.equal(invalidations(), 0);
  }
});

test('auth notifications retire idle and active connections exactly once', () => {
  for (const notice of [initial, login, logout, { method: 'account/chatgptAuthTokens/refresh' }]) {
    for (const active of [false, true]) {
      const { sent, output, reply, receive, repeat, invalidations } = ready();
      if (active) repeat();
      receive(notice);
      receive(notice);
      repeat();
      reply(5, { account: alice });
      reply(6, raw);
      reply(7, { account: alice });
      assert.equal(invalidations(), 1);
      assert.equal(sent.length, active ? 6 : 5);
      assert.deepEqual(output.slice(1), active ? [{ state: 'identity' }] : []);
    }
  }
});
