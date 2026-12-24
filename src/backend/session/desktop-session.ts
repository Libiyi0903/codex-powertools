import type { Desktop, Page, SettingsReceipt } from '../../contracts/desktop-bridge.ts';
import type { MaintenanceAction, MaintenanceBridge, MaintenanceView } from '../../contracts/maintenance.ts';
import type { Companion, Summary } from './session-binding-controller.ts';

// The host serializes poll and stop. Only the full companion schedules extra
// work on document changes. While disabled a host poll only renews the shell,
// forwards settings and receives a small acknowledgement from each document.
export class DesktopSession {
  readonly #desktop: Desktop;
  readonly #maintenance: MaintenanceBridge;
  readonly #start: () => Companion;
  readonly #shells = new Map<string, Page>();
  #live?: Companion;
  #disabled = false;

  constructor(desktop: Desktop, maintenance: MaintenanceBridge, start: () => Companion) {
    this.#desktop = desktop;
    this.#maintenance = maintenance;
    this.#start = start;
  }

  requestTick() { this.#live?.requestTick(); }

  async poll(): Promise<Summary> {
    const view = this.#maintenance.view();
    // A lost maintenance response cannot undo a previously acknowledged pause.
    if (view?.preferences?.enabled === false || (this.#disabled && view?.preferences?.enabled !== true)) {
      this.#disabled = true;
      const previous = this.#live;
      this.#live = undefined;
      await previous?.stop(this.#shells);
      return this.#settings(view, !!previous);
    }
    if (!this.#live) {
      const live = this.#start();
      if (this.#disabled && view) live.resume(this.#shells, view);
      this.#disabled = false;
      this.#shells.clear();
      this.#live = live;
    }
    return this.#live.poll();
  }

  async #drop(id: string) {
    const page = this.#shells.get(id);
    this.#shells.delete(id);
    await page?.dispose().catch(() => {});
  }

  async #settings(view: MaintenanceView | undefined, pausing: boolean): Promise<Summary> {
    const receipts = new Map<string, SettingsReceipt | undefined>();
    const renew = async (id: string) => {
      try {
        const page = this.#shells.get(id) ?? await this.#desktop.attach(id, true);
        this.#shells.set(id, page);
        if (!page.settingsOnly) throw new Error('Missing settings bridge');
        receipts.set(id, await page.settingsOnly(true, view));
      } catch {
        receipts.set(id, undefined);
        await this.#drop(id);
      }
    };
    // An unavailable target list must not leave the known documents' live
    // listeners running. Do not accept actions from a window that disappeared.
    if (pausing) await Promise.all([...this.#shells.keys()].map(renew));
    const ids = new Set(await this.#desktop.list());
    await Promise.all([...this.#shells.keys()].filter(id => !ids.has(id)).map(id => this.#drop(id)));
    await Promise.all([...ids].filter(id => !receipts.has(id)).map(renew));
    let settingsOnly = 0;
    const actions = new Set<MaintenanceAction>();
    for (const id of ids) {
      const receipt = receipts.get(id);
      if (receipt?.available === true) settingsOnly++;
      const action = receipt?.action;
      if (action === 'pt:check' ||
          (view?.preferences && action === `pt:pref:enabled:1:${view.preferences.revision}`)) {
        actions.add(action);
      }
    }
    for (const action of actions) this.#maintenance.dispatch(action);
    const missing = ids.size - settingsOnly;
    return { windows: ids.size, settingsOnly, counts: missing ? { reconnecting: missing } : {} };
  }

  async stop() {
    const previous = this.#live;
    this.#live = undefined;
    await previous?.stop();
    await Promise.all([...this.#shells.keys()].map(id => this.#drop(id)));
  }
}
