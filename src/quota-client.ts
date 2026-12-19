import { createHash, createHmac, randomBytes } from 'node:crypto';
import { relative } from 'node:path';
import { codexBucket, readWindows, record } from './quota.ts';
import type { DesktopQuota, QuotaResult, QuotaStatus } from './quota.ts';

type Account = { key: string; plan?: string; id?: string; binding?: string };
type Send = (message: object) => void;
type Request = 'initialize' | 'before' | 'limits' | 'after';

function clean(value: unknown) {
  return typeof value === 'string' && value.trim() && value.length <= 512 ? value.trim() : undefined;
}

function failure(error: unknown): QuotaStatus {
  const message = String(record(error)?.message ?? '');
  if (/\b401\b|\b403\b|login|log in|not authenticated|unauthorized|requires .*auth/i.test(message)) return 'signed-out';
  if (/timeout|timed out/i.test(message)) return 'timeout';
  if (/network|connect|error sending request|dns|offline|unreachable/i.test(message)) return 'network';
  return 'failed';
}

// Only permit this fixed, read-only protocol. Raw account fields and server
// errors are consumed locally. The result passed to the UI has no identity.
export function quotaProtocol(home: string, send: Send, finish: (result: QuotaResult, binding?: string) => void,
    options: { invalidated?: () => void; bindingSalt?: string; desktop?: () => DesktopQuota | undefined } = {}) {
  const salt = randomBytes(32);
  const key = (data: string) => createHmac('sha256', salt).update(data).digest('hex');
  const bind = (id?: string) => id && options.bindingSalt
    ? createHash('sha256').update(options.bindingSalt + ':' + id).digest('hex') : undefined;
  // Keep only the first verified identity and a keyed limits account ID.
  // An absent ID must remain absent throughout the lifetime of the connection.
  let account: Account | undefined;
  let limitsId: string | null | undefined;
  let limits: QuotaResult | undefined;
  let binding: string | undefined;
  let sequence = 0;
  let phase: Request | 'idle' | 'closed' = 'initialize';
  let initialNotice = false;
  let refreshed = false;
  function complete(result: QuotaResult, changed = false) {
    const pending = phase !== 'idle';
    const verified = result.state === 'ready' ? binding : undefined;
    phase = result.state === 'ready' ? 'idle' : 'closed';
    if (phase === 'closed') account = undefined;
    limits = undefined;
    binding = undefined;
    if (changed) options.invalidated?.();
    if (pending) finish(result, verified);
  }
  function invalidate() {
    complete({ state: 'identity' }, true);
  }
  function request(next: Request) {
    phase = next;
    const id = ++sequence;
    if (next === 'initialize') send({ id, method: 'initialize', params: {
      clientInfo: { name: 'codex_powertools', version: '0.5.0' },
    } });
    else if (next === 'limits') send({ id, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
    else send({ id, method: 'account/read', params: { refreshToken: false } });
  }
  function identify(result: Record<string, unknown>): Account | undefined {
    const a = record(result.account);
    if (!a) { complete({ state: 'signed-out' }, !!account); return; }
    const type = clean(a.type);
    if (type !== 'chatgpt' && type !== 'chatgptAuthTokens') { complete({ state: 'unsupported' }, !!account); return; }
    const email = clean(a.email)?.toLowerCase();
    const routed = clean(record(result.workspaceRouting)?.chatgptAccountId);
    const direct = clean(a.chatgptAccountId) ?? clean(a.accountId);
    if (routed && direct && routed !== direct) { invalidate(); return; }
    const id = routed ?? direct;
    if (!id && !email) { complete({ state: 'identity' }, !!account); return; }
    const plan = clean(a.planType)?.toLowerCase();
    const identity = key(JSON.stringify([type, id, clean(result.userId), email, clean(a.workspaceName), plan]));
    return { plan, id: id && key(id), key: identity, binding: bind(id) };
  }
  function receive(value: unknown) {
    const message = record(value);
    if (!sequence || phase === 'closed' || !message) return;
    if (message.method) {
      // Only a new connection can receive a startup notice before its first
      // account reply. A repeat is already bound, even before its first reply.
      if (message.method === 'account/updated') {
        const mode = record(message.params)?.authMode;
        if (!initialNotice && !account && (mode === 'chatgpt' || mode === 'chatgptAuthTokens')) {
          initialNotice = true;
          return;
        }
        return invalidate();
      }
      if (message.method === 'account/login/completed' || message.method === 'account/logout/completed' ||
          message.method === 'account/chatgptAuthTokens/refresh') return invalidate();
      if (message.method === 'account/rateLimits/updated' && phase === 'after' &&
          codexBucket(message.params) && !refreshed) {
        refreshed = true;
        request('limits'); // Recheck instead of publishing an unpaired notification.
      }
      return;
    }
    if (phase === 'idle' || message.id !== sequence) return;
    if (message.error) return complete({ state: failure(message.error) });
    const result = record(message.result);
    if (!result) return complete({ state: 'failed' });
    switch (phase) {
      case 'initialize': {
        const actual = clean(result.codexHome);
        if (!actual || relative(home, actual.replace(/^\\\\\?\\/, '')) !== '') return complete({ state: 'identity' });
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
        const snapshot = before.binding && limitsId === undefined ? options.desktop?.() : undefined;
        if (snapshot && snapshot.binding === before.binding) {
          const value = readWindows({ rateLimits: snapshot });
          if (value.state === 'ready') {
            limits = value;
            limitsId = before.id;
            binding = before.binding;
            request('after');
            break;
          }
        }
        request('limits');
        break;
      }
      case 'limits': {
        const plan = clean(codexBucket(result)?.planType)?.toLowerCase();
        const id = clean(result.accountId);
        const nextId = id ? key(id) : null;
        limits = readWindows(result);
        if (!account || (plan && account.plan && plan !== account.plan) ||
            (account.id && nextId && account.id !== nextId) ||
            (limitsId !== undefined && limitsId !== nextId && (nextId || limits.state === 'ready'))) return invalidate();
        limitsId = nextId;
        binding = bind(id);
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
    begin() { if (!sequence) request('initialize'); },
    receive,
    repeat() {
      if (phase !== 'idle') return;
      refreshed = false;
      request('before');
    },
  };
}
