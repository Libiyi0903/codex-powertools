import type { QuotaOwner } from '../../contracts/quota.ts';
import type { UsageReader, UsageView } from '../../contracts/account-usage.ts';

// One in-memory result per desktop login. No timer schedules reads. In
// particular a failed request needs an explicit refresh, even after reopen.
export class UsageSession {
  readonly #read: UsageReader;
  readonly #changed: () => void;
  #revision = 0;
  #generation?: number;
  #owner?: QuotaOwner;
  #controller?: AbortController;
  #view: UsageView = { state: 'idle' };
  #lastManual = -Infinity;

  constructor(read: UsageReader, changed: () => void) {
    this.#read = read;
    this.#changed = changed;
  }

  get active() { return this.#view.state === 'loading' || this.#view.state === 'ready'; }
  get refreshing() { return this.#controller !== undefined; }

  clear() {
    if (!this.#owner) return;
    this.#controller?.abort();
    this.#controller = this.#owner = undefined;
    this.#view = { state: 'idle' };
    this.#lastManual = -Infinity;
    this.#revision++;
  }

  observe(generation: number) {
    if (generation !== this.#generation) {
      this.clear();
      this.#generation = generation;
    } else if (this.#view.state === 'ready') {
      const age = Date.now() - this.#view.checkedAt;
      if (age < 0 || age >= 300_000) {
        this.#view = { state: 'expired' };
        this.#revision++;
      }
    }
  }

  // A hidden overview must drop an expired/replaced snapshot too. Never
  // transfer a new private payload just to keep a hidden graph up to date.
  withdrawal(known: number | undefined) {
    if (known !== undefined && known !== this.#revision) {
      return { usage: { state: this.#view.state === 'ready' ? 'loading' as const : this.#view.state } };
    }
  }

  // Called only after the worker has checked both desktop comparison keys.
  snapshot(owner: QuotaOwner, known: number | undefined, opening: boolean, manual: boolean) {
    if (this.#owner && (owner.binding !== this.#owner.binding || owner.member !== this.#owner.member)) this.clear();
    this.#owner = owner;
    const now = Date.now();
    if (!this.#controller && ((opening && (this.#view.state === 'idle' || this.#view.state === 'expired')) ||
        (manual && (now < this.#lastManual || now - this.#lastManual >= 2500)))) {
      if (manual) this.#lastManual = now;
      this.#view = { state: 'loading' };
      this.#revision++;
      this.#controller = new AbortController();
      void this.#load(owner, this.#controller);
    }
    return known === this.#revision ? {} : { usage: this.#view, usageRevision: this.#revision };
  }

  async #load(owner: QuotaOwner, controller: AbortController) {
    let result: UsageView;
    try { result = await this.#read(owner, controller.signal); }
    catch { result = { state: 'failed' }; }
    if (controller !== this.#controller) return;
    this.#controller = undefined;
    this.#view = result;
    this.#revision++;
    this.#changed();
  }
}
