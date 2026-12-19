import type { DesktopQuota, QuotaView, QuotaWindow } from './quota.ts';

// Serialized into the isolated world. No requests, raw account fields or
// response objects cross the bridge. The worker must still verify the binding.
export function watchDesktopQuota(salt: string | undefined, reset: () => void, notify: () => void) {
  let epoch = 0, sequence = 0, accountFence = 0;
  let checking: Promise<void> | undefined;
  let pending: DesktopQuota | undefined;
  let owner: string | undefined, identity: string | undefined;
  let recentAccount: { binding: string; at: number } | undefined;
  let receivedAt = 0;
  let stopped = false;
  const connection = new Set(['codex-app-server-connection-changed', 'codex-app-server-initialized',
    'codex-app-server-fatal-error', 'chatgpt-auth-token-unavailable']);

  // The desktop usage button exposes rounded remaining percentages, not
  // account identity, reset times or a precise reading. Never export its data.
  type Mirror = { node: HTMLElement; checkedAt: number; windows: QuotaWindow[]; conflict: boolean };
  let mirror: Mirror | undefined;
  let revokedAt: number | undefined;
  let generation = 0, calibration = 0;
  // Remember even a temporarily hidden or detached button. The client can
  // reuse the same DOM node while two accounts have identical percentages.
  const calibrated = new WeakMap<HTMLElement, number>();
  const observer = new MutationObserver(() => { if (!stopped && mirror) notify(); });
  function revoke() {
    if (!mirror) return;
    revokedAt = mirror.checkedAt;
    mirror = undefined;
    observer.disconnect();
  }
  function retireCalibration() {
    calibration++;
    revoke();
    revokedAt = undefined;
  }

  function usageButton() {
    let button: HTMLElement | undefined;
    for (const el of document.querySelectorAll<HTMLElement>(
      'button[aria-label="用量"][aria-description],button[aria-label="Usage"][aria-description]')) {
      if (el.closest('[hidden],[aria-hidden="true"],[inert],[contenteditable],[role="textbox"],[data-codex-composer-root],' +
          'article,[role="log"],[data-message-author-role],[data-message-id],[data-turn-id],[data-testid^="conversation-turn-"]') ||
          !el.querySelector('span[data-transition-phase]')) continue;
      const box = el.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0 || box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth ||
          box.top >= innerHeight || getComputedStyle(el).visibility !== 'visible' || el.checkVisibility?.({ opacityProperty: true }) === false) continue;
      if (button) return;
      button = el;
    }
    if (!button || (calibrated.has(button) && calibrated.get(button) !== calibration)) return;
    const description = button.getAttribute('aria-description') ?? '';
    const match = button.getAttribute('aria-label') === '用量'
      ? /^(?:5 小时用量：剩余 (\d{1,3})%。每周用量：剩余 (\d{1,3})%。|每周用量：剩余 (\d{1,3})%)$/.exec(description)
      : /^(?:5-hour usage: (\d{1,3})% left\. )?Weekly usage: (\d{1,3})% left$/.exec(description);
    if (!match) return;
    const percentages = new Map([[10080, Number(match[2] ?? match[3])]]);
    if (match[1] !== undefined) percentages.set(300, Number(match[1]));
    if ([...percentages.values()].some(p => p > 100)) return;
    return { node: button, percentages };
  }

  function project(view: QuotaView): QuotaView {
    if (stopped || view.state !== 'ready' || view.windows.some(w => w.resetsAt !== null && w.resetsAt * 1000 <= Date.now())) {
      revoke();
      return view;
    }
    if (mirror && view.checkedAt !== mirror.checkedAt) revoke();
    if (!mirror && (view.refreshing || revokedAt === view.checkedAt)) return view;
    // Hold the actual on-screen numbers while checking, even if the sidebar
    // is redrawn. Keep only the still-valid periods allowed by the worker.
    if (mirror && view.refreshing) {
      const previous = mirror.windows;
      const windows = view.windows.map(w => previous.find(old =>
        old.minutes === w.minutes && old.resetsAt === w.resetsAt) ?? w);
      return { ...view, windows, mirrored: true };
    }
    const button = usageButton();
    if (!button || button.percentages.size !== view.windows.length ||
        view.windows.some(w => !button.percentages.has(w.minutes))) {
      revoke();
      return view;
    }
    const { node, percentages } = button;
    if (!mirror) {
      if (view.windows.some(w => Math.round(w.remaining) !== percentages.get(w.minutes))) return view;
      calibrated.set(node, calibration);
      mirror = { node, checkedAt: view.checkedAt, windows: view.windows, conflict: false };
      observer.observe(node, { attributeFilter: ['aria-description', 'aria-label', 'hidden', 'aria-hidden'] });
      return view;
    }
    const previous = mirror.windows;
    if (node !== mirror.node || previous.length !== view.windows.length ||
        previous.some((w, i) => w.minutes !== view.windows[i]?.minutes || w.resetsAt !== view.windows[i]?.resetsAt)) {
      revoke();
      return view;
    }
    // A delayed higher percentage must not undo a more recent decrease.
    // Freeze the last matching projection and let the worker resume polling.
    if (previous.some(w => percentages.get(w.minutes)! > Math.round(w.remaining))) mirror.conflict = true;
    if (!mirror.conflict && previous.some(w => percentages.get(w.minutes)! < Math.round(w.remaining))) {
      mirror.windows = previous.map(w => {
        const remaining = percentages.get(w.minutes)!;
        return remaining < Math.round(w.remaining) ? { ...w, remaining } : w;
      });
    }
    return mirror.windows.some((w, i) => w.remaining !== view.windows[i]?.remaining)
      ? { ...view, windows: mirror.windows, mirrored: true } : view;
  }

  function measurement(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const { windowDurationMins, usedPercent, resetsAt } = value as Record<string, unknown>;
    if (typeof windowDurationMins !== 'number' || !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0 ||
        typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
        (resetsAt != null && (typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) ||
          resetsAt <= 0 || resetsAt >= 100_000_000_000))) return;
    return { windowDurationMins, usedPercent, resetsAt: resetsAt ?? null };
  }
  function invalidate(keepChecks = false) {
    if (!keepChecks) {
      accountFence++;
      checking = undefined;
    }
    epoch++;
    retireCalibration();
    pending = owner = identity = undefined;
    recentAccount = undefined;
    reset();
    notify();
  }
  async function hash(value: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + value));
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  }
  async function account(id: string, user: string) {
    const fence = accountFence, at = Date.now();
    pending = recentAccount = undefined;
    sequence++;
    try {
      // Hash concurrently but apply account changes in arrival order. An
      // intermediate switch matters even when A -> B -> A ends on A again.
      const [workspace, current] = await Promise.all([hash(id), hash(JSON.stringify([id, user])), checking]);
      if (stopped || fence !== accountFence) return;
      if (identity && identity !== current) invalidate(true);
      identity = current;
      owner = workspace;
      recentAccount = { binding: workspace, at };
      notify();
    } catch {
      if (!stopped && fence === accountFence) invalidate();
    }
  }
  async function bind(id: string, primary: unknown, secondary: unknown) {
    const started = epoch, request = ++sequence;
    receivedAt = Date.now();
    pending = undefined;
    try {
      const [binding] = await Promise.all([hash(id), checking]);
      if (stopped || epoch !== started || request !== sequence) return;
      pending = { binding, primary, secondary };
      notify();
    } catch { /* Without Web Crypto only identity invalidation is available. */ }
  }
  function receive(event: MessageEvent) {
    if (stopped || event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (data?.hostId !== 'local') return;
    if (connection.has(data.type) || (data.type === 'mcp-notification' &&
        (data.method === 'account/updated' || data.method === 'account/login/completed' ||
          data.method === 'account/logout/completed' || data.method === 'account/chatgptAuthTokens/refresh'))) {
      return invalidate();
    }
    if (data.type !== 'mcp-response') return;
    const message = data.message;
    if (!message || message.error != null) return;
    const matches = (method: string) => [data.requestMethod, message.requestMethod]
      .every(m => m === undefined || m === method);
    const result = message.result;
    if (matches('account/read') && typeof result?.requiresOpenaiAuth === 'boolean' && 'account' in result) {
      if (result.account?.type !== 'chatgpt' && result.account?.type !== 'chatgptAuthTokens') return invalidate();
      if (!salt || !globalThis.crypto?.subtle) return;
      const workspace = result.workspaceRouting?.chatgptAccountId, user = result.userId;
      if (typeof workspace === 'string' && workspace.trim() && workspace.length <= 512 &&
          typeof user === 'string' && user.trim() && user.length <= 512) {
        const request = account(workspace.trim(), user);
        checking = request;
        void request.then(() => { if (checking === request) checking = undefined; });
      }
      return;
    }
    if (!salt || !globalThis.crypto?.subtle || !matches('account/rateLimits/read')) return;
    const id = result?.accountId;
    if (typeof id !== 'string' || !id.trim() || id.length > 512 ||
        !result.rateLimits || typeof result.rateLimits !== 'object' || Array.isArray(result.rateLimits)) return;
    const keyed = result.rateLimitsByLimitId;
    const bucket = keyed == null ? result.rateLimits : keyed.codex;
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return;
    if ((keyed == null || bucket.limitId != null) && bucket.limitId !== 'codex') return;
    const primary = measurement(bucket.primary), secondary = measurement(bucket.secondary);
    if ((bucket.primary != null && !primary) || (bucket.secondary != null && !secondary)) return;
    if (!primary && !secondary && !(bucket.primary === null && bucket.secondary === null)) return;
    void bind(id.trim(), primary, secondary);
  }
  addEventListener('message', receive);
  return {
    get epoch() { return epoch; },
    // The file watcher and other windows can detect a switch before this
    // page receives an account event. Never forward another event back.
    acceptGeneration(next: number) {
      if (next < generation) return false;
      if (next > generation) {
        generation = next;
        retireCalibration();
        sequence++;
        pending = recentAccount = undefined;
      }
      return true;
    },
    get mirrored() { return !!mirror && !mirror.conflict && mirror.node.isConnected; },
    project,
    takeOwner() {
      const binding = owner;
      owner = undefined;
      return binding;
    },
    take() {
      const snapshot = pending;
      pending = undefined;
      if (snapshot && recentAccount?.binding === snapshot.binding && recentAccount.at <= receivedAt) {
        snapshot.pairedAt = recentAccount.at;
      }
      return snapshot;
    },
    dispose() {
      stopped = true;
      revoke();
      recentAccount = undefined;
      pending = owner = identity = undefined;
      removeEventListener('message', receive);
    },
  };
}
