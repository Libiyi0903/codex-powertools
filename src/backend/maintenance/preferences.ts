import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopPreferences, PreferenceAction, Channel } from '../../contracts/maintenance.ts';
import { atomic, folder, locked } from './state.ts';

export type PreferenceSnapshot = { value: DesktopPreferences; error?: string };
const path = (root: string) => join(folder(root), 'desktop-preferences.json');
const defaults = (): DesktopPreferences => ({
  revision: 0, enabled: true, autoCheckUpdates: true, autoInstallUpdates: false,
});

export function readPreferences(root: string): PreferenceSnapshot {
  try {
    const p = JSON.parse(readFileSync(path(root), 'utf8'));
    if (p.schemaVersion !== 1 || !Number.isSafeInteger(p.revision) || p.revision < 0 ||
        p.revision >= Number.MAX_SAFE_INTEGER || typeof p.enabled !== 'boolean' ||
        typeof p.autoCheckUpdates !== 'boolean' || typeof p.autoInstallUpdates !== 'boolean' ||
        (p.autoInstallUpdates ? !['main','dev'].includes(p.authorizedChannel) : p.authorizedChannel !== undefined))
      throw new Error('Invalid preferences');
    const { revision, enabled, autoCheckUpdates, autoInstallUpdates, authorizedChannel } = p;
    return { value: {revision, enabled, autoCheckUpdates, autoInstallUpdates,
      ...(autoInstallUpdates ? { authorizedChannel } : {})} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {value: defaults()};
    return { value: {...defaults(), enabled: false, autoCheckUpdates: false},
      error: '无法读取桌面偏好，增强已暂停。重新启用将重建开关设置，自动检查和自动安装保持关闭。' };
  }
}

async function save(root: string, value: DesktopPreferences) {
  await atomic(path(root), JSON.stringify({schemaVersion: 1, ...value, revision: value.revision + 1}));
}

// Caller holds the shared installation lock. Revoking first makes a failed
// channel write conservative, including when the CLI changes away and back.
export async function revokeAuthorization(root: string) {
  const {value,error} = readPreferences(root);
  // Even an unanswered first-time prompt must expire after main -> dev -> main.
  if (!error) await save(root, {...value, autoInstallUpdates:false, authorizedChannel:undefined});
}

export function parsePreference(action: string) {
  const match = /^pt:pref:(enabled|autoCheckUpdates|autoInstallUpdates):([01]):(0|[1-9]\d{0,15})(?::(main|dev))?$/.exec(action);
  if (!match || (match[1] === 'autoInstallUpdates') !== !!match[4] || !Number.isSafeInteger(Number(match[3]))) return;
  return {
    key: match[1] as 'enabled'|'autoCheckUpdates'|'autoInstallUpdates',
    checked: match[2] === '1', revision: Number(match[3]), channel: match[4] as Channel | undefined,
  };
}

export async function changePreference(root: string, action: PreferenceAction, allowAutomatic: () => boolean) {
  const change = parsePreference(action);
  if (!change) throw new Error('Invalid preference');
  return locked(root, async state => {
    const {value: p} = readPreferences(root);
    if (p.revision !== change.revision || (!p.enabled && change.key !== 'enabled') ||
        (change.channel && change.channel !== state.channel)) return false;
    if (change.key === 'autoInstallUpdates') {
      if (change.checked && (!p.autoCheckUpdates || (state.active === 'source' && state.ubuntu?.paired !== false) ||
          state.pending || !state.components.includes('desktop') || !allowAutomatic())) return false;
      p.authorizedChannel = change.checked ? state.channel : undefined;
    }
    if (p[change.key] !== change.checked) {
      p[change.key] = change.checked;
      await save(root, p);
    }
    return true;
  });
}
