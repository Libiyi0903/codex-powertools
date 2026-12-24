import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { codexBucket, readWindows, record } from '../../backend/quota/quota-controller.ts';
import type { DesktopQuota, QuotaOwner, QuotaResult, QuotaStatus } from '../../contracts/quota.ts';
import type { VerifiedAccount } from '../../backend/quota/quota-controller.ts';
import { readResetSummary } from '../../backend/quota/personal-reset.ts';
import { readUsage } from '../../backend/overview/account-usage-model.ts';
import type { UsageView } from '../../contracts/account-usage.ts';

type Account = { key: string; plan?: string; id?: string; binding?: string; member?: string };
type Send = (message: object) => void;
type Request = 'initialize' | 'before' | 'limits' | 'after';
const clientInfo = { name: 'codex_powertools', version: '0.5.2' };

function clean(value: unknown) {
  return typeof value === 'string' && value.trim() && value.length <= 512 ? value.trim() : undefined;
}

function failure(error: unknown): QuotaStatus {
  const code = record(error)?.code;
  if (code === 401 || code === 403) return 'signed-out';
  const message = String(record(error)?.message ?? '');
  if (/\b401\b|\b403\b|login|log in|not authenticated|unauthorized|requires .*auth/i.test(message)) return 'signed-out';
  if (/timeout|timed out/i.test(message)) return 'timeout';
  if (/network|connect|error sending request|dns|offline|unreachable/i.test(message)) return 'network';
  return 'failed';
}

function matchesHome(home: string, result: Record<string, unknown>) {
  const actual = clean(result.codexHome);
  return !!actual && isAbsolute(actual) && relative(home, actual.replace(/^\\\\\?\\/, '')) === '';
}

function accountChecks(bindingSalt: string | undefined, reject: (state: QuotaStatus, conflict?: boolean) => void) {
  // Worker-local, stable across a fresh CLI connection in this process.
  const salt = bindingSalt ?? randomBytes(32);
  const key = (data: string) => createHmac('sha256', salt).update(data).digest('hex');
  const bind = (id?: string) => id && bindingSalt
    ? createHash('sha256').update(bindingSalt + ':' + id).digest('hex') : undefined;
  function identify(result: Record<string, unknown>): Account | undefined {
    const a = record(result.account);
    if (!a) { reject('signed-out'); return; }
    const type = clean(a.type);
    if (type !== 'chatgpt' && type !== 'chatgptAuthTokens') { reject('unsupported'); return; }
    const email = clean(a.email)?.toLowerCase();
    const routed = clean(record(result.workspaceRouting)?.chatgptAccountId);
    const direct = clean(a.chatgptAccountId) ?? clean(a.accountId);
    if (routed && direct && routed !== direct) { reject('identity', true); return; }
    const id = routed ?? direct;
    if (!id && !email) { reject('identity'); return; }
    const plan = clean(a.planType)?.toLowerCase();
    const user = clean(result.userId);
    const identity = key(JSON.stringify([type, id, user, email, clean(a.workspaceName), plan]));
    return { plan, id: id && key(id), key: identity, binding: bind(id),
      member: user && bind(JSON.stringify(['member', user])) };
  }
  let initialNotice = false;
  function invalidated(message: Record<string, unknown>, verified: boolean) {
    if (message.method === 'account/updated') {
      // Only a new connection can receive a startup notice before its first
      // account reply. A repeat is already bound, even before its first reply.
      const mode = record(message.params)?.authMode;
      if (!initialNotice && !verified && (mode === 'chatgpt' || mode === 'chatgptAuthTokens')) {
        initialNotice = true;
        return false;
      }
      return true;
    }
    return message.method === 'account/login/completed' || message.method === 'account/logout/completed' ||
      message.method === 'account/chatgptAuthTokens/refresh';
  }
  return { key, bind, identify, invalidated };
}

export type IdentityRead = { state: 'ready'; owner: Required<QuotaOwner> } | { state: QuotaStatus };

// CLI-only local reads need the current member but not a network quota query.
// Reuse the same comparison scheme as the desktop. Do not expose raw identity.
export function identityProtocol(home: string, salt: string, send: Send, finish: (read: IdentityRead) => void) {
  let step: 0 | 1 | 2 | 3 = 0;
  const { identify, invalidated } = accountChecks(salt, state => complete({ state }));
  function complete(read: IdentityRead) {
    if (step === 3) return;
    step = 3;
    finish(read);
  }
  return {
    begin() {
      if (step) return;
      if (!salt) return complete({ state: 'identity' });
      step = 1;
      send({ id: 1, method: 'initialize', params: { clientInfo, capabilities: { experimentalApi: true } } });
    },
    receive(value: unknown) {
      const message = record(value);
      if (!message || !step || step === 3) return;
      if (message.method) {
        if (invalidated(message, false)) complete({ state: 'identity' });
        return;
      }
      if (message.id !== step) return;
      if (message.error) return complete({ state: failure(message.error) });
      const result = record(message.result);
      if (!result) return complete({ state: 'failed' });
      if (step === 1) {
        if (!matchesHome(home, result)) return complete({ state: 'identity' });
        step = 2;
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        return;
      }
      const account = identify(result);
      if (!account?.binding || !account.member) return complete({ state: 'identity' });
      complete({ state: 'ready', owner: { binding: account.binding, member: account.member } });
    },
  };
}

// Only permit this fixed, read-only protocol. Raw account fields and server
// errors are consumed locally. The result passed to the UI has no identity.
export function quotaProtocol(home: string, send: Send,
    finish: (result: QuotaResult, binding?: string, verified?: VerifiedAccount) => void,
    options: { invalidated?: () => void; bindingSalt?: string; desktop?: () => DesktopQuota | undefined } = {}) {
  const { key, bind, identify, invalidated } = accountChecks(options.bindingSalt,
    (state, conflict) => complete({ state }, conflict || !!account));
  // Keep only the first verified identity and a keyed limits account ID.
  // An absent ID must remain absent throughout the lifetime of the connection.
  let account: Account | undefined;
  let limitsId: string | null | undefined;
  let limits: QuotaResult | undefined;
  let binding: string | undefined;
  let details = false;
  let verified: VerifiedAccount | undefined;
  let sequence = 0;
  let phase: Request | 'idle' | 'closed' = 'initialize';
  let refreshed = false;
  function complete(result: QuotaResult, changed = false) {
    const pending = phase !== 'idle';
    const data = phase === 'after' && result === limits ? verified : undefined;
    const owner = data ? binding : undefined;
    phase = result.state === 'ready' ? 'idle' : 'closed';
    if (phase === 'closed') account = undefined;
    limits = undefined;
    verified = undefined;
    binding = undefined;
    if (changed) options.invalidated?.();
    if (pending) finish(result, owner, data);
  }
  function invalidate() {
    complete({ state: 'identity' }, true);
  }
  function request(next: Request) {
    phase = next;
    const id = ++sequence;
    if (next === 'initialize') send({ id, method: 'initialize', params: { clientInfo } });
    else if (next === 'limits') send({ id, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: !details } });
    else send({ id, method: 'account/read', params: { refreshToken: false } });
  }
  function receive(value: unknown) {
    const message = record(value);
    if (!sequence || phase === 'closed' || !message) return;
    if (message.method) {
      if (invalidated(message, !!account)) return invalidate();
      if (message.method === 'account/rateLimits/updated' && phase === 'after' &&
          codexBucket(message.params) && !refreshed) {
        refreshed = true;
        request('limits'); // Recheck instead of publishing an unpaired notification.
      }
      return;
    }
    if (phase === 'idle' || message.id !== sequence) return;
    if (message.error) {
      // Older servers may only accept the lightweight request. Never
      // downgrade authorization failures, timeouts or identity errors.
      if (phase === 'limits' && details && record(message.error)?.code === -32602 && failure(message.error) === 'failed') {
        details = false;
        return request('limits');
      }
      return complete({ state: failure(message.error) });
    }
    const result = record(message.result);
    if (!result) return complete({ state: 'failed' });
    switch (phase) {
      case 'initialize': {
        if (!matchesHome(home, result)) return complete({ state: 'identity' });
        send({ method: 'initialized' });
        request('before');
        break;
      }
      case 'before': {
        const before = identify(result);
        if (!before) return;
        if (account && before.key !== account.key) return invalidate();
        account = before;
        // A desktop reply may arrive while this server is still starting.
        // Only skip the network read when the active workspace independently
        // matches. The second identity check is still mandatory.
        const snapshot = !details && before.binding && limitsId === undefined ? options.desktop?.() : undefined;
        if (snapshot && snapshot.binding === before.binding) {
          if (snapshot.member && snapshot.member !== before.member) return invalidate();
          const value = readWindows({ rateLimits: snapshot });
          if (value.state === 'ready') {
            limits = value;
            limitsId = before.id;
            binding = before.binding;
            verified = { subject: key(JSON.stringify([before.key, limitsId, before.plan])), member: before.member };
            request('after');
            break;
          }
        }
        request('limits');
        break;
      }
      case 'limits': {
        const bucket = codexBucket(result);
        const plan = clean(bucket?.planType)?.toLowerCase();
        const id = clean(result.accountId);
        const nextId = id ? key(id) : null;
        limits = readWindows(result);
        const validMeter = bucket && (limits.state === 'ready' ||
          (bucket.primary === null && bucket.secondary === null));
        if (!account || (plan && account.plan && plan !== account.plan) ||
            (account.id && nextId && account.id !== nextId) ||
            (limitsId !== undefined && limitsId !== nextId && (nextId || validMeter))) return invalidate();
        limitsId = nextId;
        binding = bind(id);
        verified = validMeter ? {
          subject: key(JSON.stringify([account.key, limitsId, plan ?? account.plan])),
          member: account.member,
          personal: readResetSummary(result),
        } : undefined;
        request('after');
        break;
      }
      case 'after': {
        const verified = identify(result);
        if (!verified) return;
        if (!account || !limits || verified.key !== account.key) return invalidate();
        complete(limits);
        break;
      }
    }
  }
  return {
    begin(detailed = false) {
      if (sequence) return;
      details = detailed;
      request('initialize');
    },
    receive,
    repeat(detailed = false) {
      if (phase !== 'idle') return;
      refreshed = false;
      details = detailed;
      request('before');
    },
  };
}

// One workspace usage read on an independent connection. Usage carries no owner, so
// both account replies must match the desktop's workspace AND member.
export function usageProtocol(home: string, bindingSalt: string, { binding, member }: QuotaOwner,
    send: Send, finish: (view: UsageView) => void) {
  let step: 'new' | 'init' | 'before' | 'usage' | 'after' | 'closed' = 'new';
  let sequence = 0;
  let before: string | undefined;
  let pending: UsageView | undefined;
  const { identify, invalidated } = accountChecks(bindingSalt, state => complete({ state }));
  function complete(view: UsageView) {
    step = 'closed';
    pending = undefined;
    finish(view);
  }
  function check(next: 'before' | 'after') {
    step = next;
    send({ id: ++sequence, method: 'account/read', params: { refreshToken: false } });
  }
  function receive(value: unknown) {
    const message = record(value);
    if (!message || step === 'new' || step === 'closed') return;
    if (message.method) {
      if (invalidated(message, !!before)) complete({ state: 'identity' });
      return;
    }
    if (message.id !== sequence) return;
    if (message.error) {
      const state = failure(message.error);
      return complete({ state: state === 'failed' && record(message.error)?.code === -32601 ? 'unsupported' : state });
    }
    const result = record(message.result);
    if (!result) return complete({ state: 'failed' });
    if (step === 'init') {
      if (!matchesHome(home, result)) return complete({ state: 'identity' });
      send({ method: 'initialized' });
      return check('before');
    }
    if (step === 'usage') {
      pending = readUsage(result);
      return check('after');
    }
    const current = identify(result);
    if (!current) return;
    if (!clean(record(result.workspaceRouting)?.chatgptAccountId) ||
        current.binding !== binding || current.member !== member) return complete({ state: 'identity' });
    if (step === 'before') {
      before = current.key;
      step = 'usage';
      send({ id: ++sequence, method: 'account/usage/read' });
    } else complete(pending && before === current.key ? pending : { state: 'identity' });
  }
  return {
    begin() {
      if (step !== 'new') return;
      if (!bindingSalt || !binding || !member) return complete({ state: 'identity' });
      step = 'init';
      send({ id: ++sequence, method: 'initialize', params: { clientInfo, capabilities: { experimentalApi: true } } });
    },
    receive,
  };
}
