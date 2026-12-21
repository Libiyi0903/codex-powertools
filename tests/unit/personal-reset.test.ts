import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { readResetSummary } from '../../src/backend/quota/personal-reset.ts';
import { quotaProtocol } from '../../src/adapters/app-server/account-protocol.ts';
import { QuotaService } from '../../src/backend/quota/quota-controller.ts';
import type { QuotaRead, VerifiedAccount } from '../../src/backend/quota/quota-controller.ts';
import type { QuotaResult } from '../../src/contracts/quota.ts';

const now = Date.UTC(2026, 10, 20);
const credit = {
  id: 'private-card', status: 'available', resetType: 'codexRateLimits',
  grantedAt: now / 1000 - 120, expiresAt: now / 1000 + 100, title: 'private-title',
};
const summary = (availableCount: unknown, credits: unknown = null, ordinaryUsageAllowed: unknown = false) =>
  readResetSummary({ rateLimitResetCredits: { availableCount, credits }, ordinaryUsageAllowed }, now);

test('card count, details and ordinary permission are independent nullable readings', () => {
  assert.deepEqual(readResetSummary({}), {
    availableCount: null, credits: [], ordinaryUsageAllowed: null, details: 'missing',
  });
  for (const count of [null, -1, 0.5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(summary(count, [credit]).availableCount, null);
  }
  assert.deepEqual(summary(0, []), {
    availableCount: 0, credits: [], ordinaryUsageAllowed: false, details: 'complete',
  });
  assert.equal(summary(1, null, true).ordinaryUsageAllowed, true);
  assert.equal(summary(1, null, 1).ordinaryUsageAllowed, null);
  assert.equal(summary(1).details, 'missing');
  assert.equal(summary(1, []).details, 'partial');
  assert.equal(summary(2, [credit]).details, 'partial');
  assert.equal(summary(2, [credit, credit]).details, 'partial');
  assert.equal(summary(1, [credit, credit]).details, 'missing');
});

test('only valid available Codex details survive, sorted by expiry without IDs or descriptive text', () => {
  for (const patch of [{ status: 'redeemed' }, { resetType: 'unknown' }, { grantedAt: now }, { id: '' },
    { expiresAt: undefined }, { expiresAt: now }, { expiresAt: now / 1000 }]) {
    assert.deepEqual(summary(1, [{ ...credit, ...patch }]).credits, []);
  }
  const data = summary(2, [{ ...credit, id: 'another', expiresAt: null }, credit]);
  assert.deepEqual(data.credits, [
    { grantedAt: credit.grantedAt, expiresAt: credit.expiresAt },
    { grantedAt: credit.grantedAt, expiresAt: null },
  ]);
  assert.equal(data.details, 'complete');
  assert.doesNotMatch(JSON.stringify(data), /private|another/);
});

const home = process.cwd();
const account = { account: { type: 'chatgpt', accountId: 'A', workspaceName: 'private-name', planType: 'plus' } };
const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: null };
const raw = {
  accountId: 'A', rateLimits: { limitId: 'codex', primary }, ordinaryUsageAllowed: false,
  rateLimitResetCredits: { availableCount: 1, credits: [{ ...credit, grantedAt: 10, expiresAt: null }] },
};

function rpc() {
  const sent: object[] = [];
  const replies: { result: QuotaResult; verified?: VerifiedAccount }[] = [];
  const flow = quotaProtocol(home, message => sent.push(message), (result, _owner, verified) => {
    replies.push({ result, verified });
  }, {
    bindingSalt: 'test', desktop: () => ({
      binding: createHash('sha256').update('test:A').digest('hex'), primary: { ...primary, usedPercent: 0 },
    }),
  });
  const reply = (id: number, result: unknown) => flow.receive({ id, result });
  flow.begin(true);
  reply(1, { codexHome: home });
  reply(2, account);
  return { flow, sent, replies, reply };
}

test('detail requests bypass desktop startup, verify twice and stay read-only across warm connection mode changes', () => {
  const { flow, sent, replies, reply } = rpc();
  reply(3, raw);
  assert.equal(replies.length, 0);
  reply(4, account);
  assert.deepEqual(replies[0]?.result, { state: 'ready', windows: [{ minutes: 300, remaining: 0, resetsAt: null }] });
  assert.equal(replies[0]?.verified?.personal?.details, 'complete');
  assert.equal(replies[0]?.verified?.personal?.ordinaryUsageAllowed, false);
  for (const [id, detailed] of [[5, false], [8, true]] as const) {
    flow.repeat(detailed);
    reply(id, account);
    reply(id + 1, raw);
    reply(id + 2, account);
  }
  assert.deepEqual((sent as { method: string }[]).filter(m => m.method === 'account/rateLimits/read'),
    [3, 6, 9].map(id => ({ id, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: id === 6 } })));
  assert.deepEqual((sent as { method: string }[]).map(m => m.method), ['initialize', 'initialized',
    ...Array(3).fill(['account/read', 'account/rateLimits/read', 'account/read']).flat()]);
  assert.doesNotMatch(JSON.stringify([sent, replies]), /private|plus/);
});

test('only unsupported detail parameters may retry light, old versions retain their windows without inventing cards', () => {
  const { sent, replies, reply, flow } = rpc();
  flow.receive({ id: 3, error: { code: -32602, message: 'invalid params' } });
  assert.deepEqual(sent.at(-1), { id: 4, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
  reply(4, { accountId: 'A', rateLimits: raw.rateLimits });
  reply(5, account);
  assert.equal(replies[0]?.result.state, 'ready');
  assert.equal(replies[0]?.verified?.personal?.availableCount, null);
  assert.equal(replies[0]?.verified?.personal?.ordinaryUsageAllowed, null);
  const second = rpc();
  second.flow.receive({ id: 3, error: { code: -32602, message: '401 unauthorized' } });
  assert.equal(second.sent.length, 4);
  assert.equal(second.replies[0]?.result.state, 'signed-out');
});

test('post-read workspace changes and wrong meters discard even a well-formed credit response', () => {
  for (const failure of ['switch', 'bucket', 'logout', 'plan', 'workspace']) {
    const { reply, replies } = rpc();
    reply(3, { ...raw, ...(failure === 'bucket' && { rateLimitsByLimitId: { other: raw.rateLimits } }),
      ...(failure === 'plan' && { rateLimits: { ...raw.rateLimits, planType: 'free' } }),
      ...(failure === 'workspace' && { accountId: 'B' }) });
    reply(4, failure === 'logout' ? { account: null } : failure === 'switch'
      ? { account: { ...account.account, workspaceName: 'changed' } } : account);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.verified, undefined);
    assert.notEqual(replies[0]?.result.state, 'ready');
  }
});

const ready = (count: number, remaining: number, subject = 'private-subject', seconds = 3600): QuotaRead => ({
  state: 'ready', windows: [{ minutes: 10080, remaining, resetsAt: now / 1000 + seconds }],
  verified: { subject, personal: summary(count, count === 1 ? [credit] : [], null) },
});

function fixture() {
  let clock = now, stamp = 'same', binding = 'A';
  const jobs: { done: (result: QuotaRead) => void; signal: AbortSignal; detailed: boolean; desktop: boolean }[] = [];
  const service = new QuotaService({
    stamp: () => stamp, binding: () => binding,
    read(signal, desktop, detailed = false) {
      return new Promise<QuotaRead>(done => jobs.push({ done, signal, detailed, desktop: !!desktop }));
    },
  }, () => clock);
  return { service, jobs, advance(ms: number) { clock += ms; }, setStamp(s: string) { stamp = s; },
    setBinding(s: string) { binding = s; } };
}

test('all opens and clicks queued during a normal read share one verified follow-up and one quota projection', async () => {
  const { jobs, service, advance } = fixture();
  service.sample();
  for (const action of ['open', 'manual', 'event'] as const) assert.equal(service.personal(action).state, 'loading');
  assert.equal(jobs.length, 1);
  jobs[0]!.done(ready(0, 9)); await flush();
  assert.deepEqual(jobs.map(j => [j.detailed, j.desktop]), [[false, true], [true, false]]);
  service.sample(true);
  service.personal('manual');
  jobs[1]!.done(ready(1, 96)); await flush();
  const { personal, quota } = service.tracker();
  assert.deepEqual(personal, {
    ...summary(1, [credit], null), state: 'ready', checkedAt: now, countChange: 1, recovered: [10080],
  });
  assert.deepEqual(quota, { state: 'ready', windows: [{ minutes: 10080, remaining: 96, resetsAt: now / 1000 + 3600 }],
    checkedAt: now });
  assert.doesNotMatch(JSON.stringify(quota), /personal|credit|availableCount|subject|verified/);
  assert.doesNotMatch(JSON.stringify(service.tracker()), /private/);
  advance(2499); service.personal('manual');
  assert.equal(jobs.length, 2);
  advance(1); service.personal('manual');
  assert.equal(jobs.length, 3);
  jobs[2]!.done({ state: 'network' }); await flush();
  assert.equal(service.personal().checkedAt, now);
  assert.equal(service.personal().state, 'network');
  service.clear();
});

test('60s reuse has no refresh timer, no extra polling during native following and no inferred card or window renewal', async () => {
  const { jobs, service, advance } = fixture();
  service.personal('open'); service.sample(); service.personal('open');
  assert.equal(jobs.length, 1);
  jobs[0]!.done(ready(1, 0)); await flush();
  advance(59_999); service.personal('open');
  assert.equal(jobs.length, 1);
  advance(1); service.personal('open');
  assert.equal(jobs.length, 2);
  jobs[1]!.done(ready(1, 0)); await flush();
  for (let i = 0; i < 30; i++) {
    advance(30_000);
    service.sample(false, true, true);
    service.tracker();
  }
  assert.equal(service.personal().state, 'expired');
  assert.equal(service.personal().availableCount, null);
  assert.equal(jobs.length, 2);
  advance(3600_000);
  assert.equal(service.current().state, 'expired');
  assert.equal(jobs.length, 2);
  service.personal('event');
  jobs[2]!.done(ready(0, 100, undefined, 7200)); await flush();
  assert.deepEqual(service.personal().recovered, []);
  service.clear();
});

test('opening the tracker during a long native follow holds valid mirrored windows during detail verification', async () => {
  const { jobs, service, advance } = fixture();
  service.sample();
  jobs[0]!.done(ready(1, 54)); await flush();
  advance(300_000);
  assert.equal(service.sample(false, false, true).state, 'ready');
  assert.equal(jobs.length, 1);
  service.personal('open', true);
  const { quota, personal } = service.tracker();
  assert.equal(personal.state, 'loading');
  assert.equal(quota.state, 'ready');
  assert.equal(quota.refreshing, true);
  assert.equal(quota.windows[0]?.remaining, 54);
  assert.equal(jobs.length, 2);
  service.clear();
});

test('switching A → B → A, changing files or shutting down revokes data, baseline and queued details', async () => {
  const { jobs, service, setStamp } = fixture();
  service.sample();
  service.personal('open');
  service.observe(true, undefined, { binding: 'B' });
  jobs[0]!.done(ready(2, 44)); await flush();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.signal.aborted, true);
  service.personal('manual');
  service.observe(true, undefined, { binding: 'A' });
  service.personal('open');
  jobs[2]!.done(ready(0, 40)); await flush();
  jobs[1]!.done(ready(3, 90)); await flush();
  assert.equal(service.personal().availableCount, 0);
  assert.equal(service.personal().countChange, null);
  assert.deepEqual(service.personal().recovered, []);
  setStamp('changed');
  assert.equal(service.tracker().personal.checkedAt, null);
  assert.equal(service.tracker().quota.state, 'loading');
  service.personal('open');
  service.clear();
  jobs[3]!.done(ready(1, 96)); await flush();
  assert.equal(service.personal().availableCount, null);
});

test('a new subject in the same workspace resets the baseline and invalidates scheduled reads', async () => {
  const { jobs, service, advance } = fixture();
  service.personal('open');
  jobs[0]!.done(ready(0, 9)); await flush();
  const generation = service.generation;
  advance(5000);
  service.sample(true);
  service.personal('manual');
  jobs[1]!.done(ready(1, 96, 'another-user')); await flush();
  assert.equal(jobs.length, 2);
  assert.ok(service.generation > generation);
  assert.equal(service.personal().countChange, null);
  assert.deepEqual(service.personal().recovered, []);
  service.clear();
});

test('a late desktop workspace invalidates an unbound legacy reply before any further reads', async () => {
  for (const owner of [true, false]) {
    const service = new QuotaService({ stamp: () => 'stable', async read() { return ready(1, 9); } }, () => now);
    service.personal('open'); await flush();
    assert.equal(service.personal().availableCount, null);
    assert.equal(service.personal().checkedAt, null);
    service.observe(false, owner ? undefined : { binding: 'B', primary }, owner ? { binding: 'B' } : undefined);
    assert.equal(service.tracker().personal.checkedAt, null);
    assert.equal(service.tracker().personal.availableCount, null);
    assert.equal(service.tracker().quota.state, 'loading');
    service.personal('open'); await flush();
    assert.equal(service.tracker().personal.state, 'identity');
    service.clear();
  }
});

test('a verified native decrease updates the comparison, a later conflicting increase cannot overwrite quota', async () => {
  const { jobs, service } = fixture();
  service.sample();
  jobs[0]!.done(ready(0, 98)); await flush();
  const feed = (usedPercent: number) => service.observe(false, { binding: 'A',
    primary: { usedPercent, windowDurationMins: 10080, resetsAt: now / 1000 + 3600 } });
  feed(91);
  feed(1);
  assert.equal(service.canMirror(), false);
  assert.deepEqual(service.personal().recovered, []);
  service.personal('open');
  assert.equal(jobs.length, 1); // reuse the recent light reading
  service.personal('manual');
  jobs[1]!.done(ready(1, 96)); await flush();
  assert.deepEqual(service.personal().recovered, [10080]);
  assert.equal(service.personal().countChange, 1);
  service.clear();
});

test('an independently verified account may expose card information even without a rolling quota window', async () => {
  const { jobs, service, setBinding } = fixture();
  const { replies, reply } = rpc();
  reply(3, { ...raw, rateLimits: { limitId: 'codex', primary: null, secondary: null } });
  reply(4, account);
  const result = { ...replies[0]!.result, verified: replies[0]!.verified };
  service.observe(false, undefined, { binding: 'A' });
  service.personal('open');
  jobs[0]!.done(result); await flush();
  assert.equal(service.tracker().quota.state, 'no-limits');
  assert.equal(service.personal().availableCount, 1);
  assert.equal(service.personal().ordinaryUsageAllowed, false);
  setBinding('B');
  service.personal('event');
  jobs[1]!.done(result); await flush();
  assert.equal(service.personal().state, 'identity');
  assert.equal(service.personal().availableCount, null);
  assert.equal(service.personal().checkedAt, null);
  service.clear();
});

test('native startup needs one direct light check, regular reads renew the ten-minute deadline', async () => {
  const { service, jobs, advance } = fixture();
  service.sample();
  jobs[0]!.done({ ...ready(1, 44), verified: { subject: 'private-subject' } });
  await flush();
  service.background(false, true);
  service.background(false, true);
  assert.deepEqual(jobs.map(j => [j.detailed, j.desktop]), [[false, true], [false, false]]);
  jobs[1]!.done(ready(0, 44));
  await flush();
  advance(30_000);
  service.sample(true);
  jobs[2]!.done(ready(0, 41));
  await flush();
  advance(599_999);
  service.background(false, true);
  assert.equal(jobs.length, 3);
  advance(1);
  service.background(false, true);
  assert.equal(jobs[3]?.detailed, false);
  service.personal('manual', true);
  jobs[3]!.done(ready(0, 41));
  await flush();
  assert.equal(jobs[4]?.detailed, true);
  assert.equal(service.personal().availableCount, 0);
  service.clear();
});

test('known expiry prompts one light check even after an intervening light read', async () => {
  const { jobs, service, advance } = fixture();
  service.personal('manual');
  jobs[0]!.done(ready(1, 43)); await flush();
  advance(50_000);
  service.background(true, true);
  jobs[1]!.done({ ...ready(1, 43), verified: { subject: 'private-subject', personal: summary(1) } });
  await flush();
  advance(49_999);
  service.background(false, true);
  assert.equal(jobs.length, 2);
  advance(1);
  service.background(false, true);
  service.background(false, true);
  assert.equal(jobs.length, 3);
  assert.equal(jobs[2]?.detailed, false);
  assert.equal(service.personal().availableCount, null);
  jobs[2]!.done(ready(0, 43)); await flush();
  assert.equal(service.personal().availableCount, 0);
  service.clear();
});

test('personal failures retain valid quota, back off, expire and revoke immediately on identity conflict', async () => {
  const { service, jobs, advance, setBinding } = fixture();
  service.observe(false, undefined, { binding: 'A' });
  service.sample();
  jobs[0]!.done(ready(2, 67)); await flush();
  advance(600_000);
  service.background(false, true);
  jobs[1]!.done({ state: 'network' }); await flush();
  assert.equal(service.current().state, 'ready');
  assert.equal(service.personal().state, 'network');
  assert.equal(service.personal().availableCount, 2);
  advance(29_999);
  service.background(true, true);
  service.personal('open', true);
  assert.equal(jobs.length, 2);
  advance(1);
  service.background(false, true);
  jobs[2]!.done({ state: 'timeout' }); await flush();
  advance(59_999);
  service.background(false, true);
  assert.equal(jobs.length, 3);
  service.personal('manual', true);
  assert.equal(jobs[3]?.detailed, true);
  jobs[3]!.done({ state: 'network' }); await flush();
  assert.equal(service.current().state, 'ready');
  assert.equal(service.personal().availableCount, 2);
  advance(210_001);
  assert.equal(service.personal().state, 'expired');
  assert.equal(service.personal().availableCount, null);
  service.background(false, true);
  setBinding('B');
  jobs[4]!.done(ready(3, 70)); await flush();
  assert.equal(service.current().state, 'identity');
  assert.equal(service.personal().checkedAt, null);
  service.clear();
});
