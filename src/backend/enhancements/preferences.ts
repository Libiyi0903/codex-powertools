import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionSettings, ExtensionFlags } from '../../contracts/enhancements.ts';
import { atomic, folder, locked } from '../maintenance/state.ts';
import { readPreferences } from '../maintenance/preferences.ts';

const defaults: ExtensionFlags = {
  tasks: true, waiting: true, sidebar: true, exportChat: true, handoff: true,
};
const keys = Object.keys(defaults) as (keyof ExtensionFlags)[];
const filename = (root: string) => join(folder(root), 'extension-preferences.json');

export function extensionSettings(root?: string): ExtensionSettings {
  if (root) {
    try {
      const data = JSON.parse(readFileSync(filename(root), 'utf8'));
      if (data?.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
          data.revision >= Number.MAX_SAFE_INTEGER || !data.flags ||
          !keys.every(key => typeof data.flags[key] === 'boolean')) throw new Error('Invalid extension settings');
      // The original v1 format required both of these flags. Validate the
      // legacy pair without exposing or saving it alongside the active keys.
      if ((Object.hasOwn(data.flags, 'cache') || Object.hasOwn(data.flags, 'alerts')) &&
          (typeof data.flags.cache !== 'boolean' || typeof data.flags.alerts !== 'boolean')) {
        throw new Error('Invalid legacy extension settings');
      }
      const flags = { ...defaults };
      for (const key of keys) flags[key] = data.flags[key];
      return { revision: data.revision, flags };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        const flags = { ...defaults };
        for (const key of keys) flags[key] = false;
        return { revision: -1, flags, error: '无法读取任务与对话设置，已暂停相关功能。请检查本地偏好文件。' };
      }
    }
  }
  return { revision: 0, flags: { ...defaults } };
}

// Keep feature preferences out of the updater's authorization and idle state.
export class ExtensionPreferences {
  readonly #root?: string;
  #state: ExtensionSettings;
  constructor(root?: string) {
    this.#root = root;
    this.#state = extensionSettings(root);
  }
  get state() { return this.#state; }
  async change(action: string, master: number) {
    const parsed = /^pt:ext:([a-zA-Z]+):([01]):(0|[1-9]\d{0,15}):(0|[1-9]\d{0,15})$/.exec(action);
    if (!parsed || !Object.hasOwn(defaults, parsed[1]!) || Number(parsed[4]) !== master) return false;
    const key = parsed[1] as keyof ExtensionFlags;
    const next = (s: ExtensionSettings) => {
      if (s.revision !== Number(parsed[3]) || s.revision < 0 ||
          ((key === 'sidebar' || key === 'waiting') && !s.flags.tasks)) return;
      return { revision: s.revision + 1, flags: { ...s.flags, [key]: parsed[2] === '1' } };
    };
    const root = this.#root;
    if (!root) {
      const value = next(this.#state);
      if (value) this.#state = value;
      return !!value;
    }
    try {
      return await locked(root, async () => {
        const prefs = readPreferences(root).value;
        if (!prefs.enabled || master !== prefs.revision) return false;
        const current = extensionSettings(root);
        const value = next(current);
        if (!value) { this.#state = current; return false; }
        await atomic(filename(root), JSON.stringify({ version: 1, ...value }));
        this.#state = value;
        return true;
      });
    } catch {
      this.#state = { ...extensionSettings(root), error: '未能保存本次选择，请稍后重试。' };
      return false;
    }
  }
}
