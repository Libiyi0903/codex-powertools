import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ResetEvent } from '../../contracts/reset-radar.ts';
import type { Bulletin } from './radar-sources.ts';

export type RadarSnapshot = {
  primary?: { checked: number; data: Bulletin };
  history?: { checked: number; rows: ResetEvent[] };
};
export type RadarCache = ReturnType<typeof radarCache>;

const maxBytes = 1024 * 1024;
const maxTime = Date.UTC(10000, 0, 1) - 1;

function check(value: boolean) {
  if (!value) throw new Error('Invalid public radar cache');
}

function time(at: number, until = maxTime) {
  check(Number.isSafeInteger(at) && at >= 0 && at <= until);
  return at;
}

// Rebuild every object in both directions. An extra property on a live
// object must never reach disk, and a file cannot supply arbitrary links.
function post({ text, url }: Pick<ResetEvent, 'text' | 'url'>) {
  check(typeof text === 'string' && text.length <= 2400 && !/[\u0000-\u001f\u007f]/.test(text));
  check(url === null || (typeof url === 'string' && /^https:\/\/x\.com\/thsottiaux\/status\/\d{1,24}$/.test(url)));
  return { text, url };
}

function event(value: ResetEvent, checked: number, planned = false): ResetEvent {
  check(planned || !('deadline' in value || 'conflict' in value));
  const { id, at, kind, observed, source } = value;
  check(source === 'primary' && (kind === 'regular' || kind === 'banked') && typeof observed === 'boolean');
  check(typeof id === 'string' && /^[\w-]{1,64}$/.test(id));
  const fields = post(value);
  check(observed || fields.url === null || fields.url.endsWith('/' + id));
  return { id, at: time(at, checked + 60_000), kind, observed, source, ...fields };
}

function bulletin(data: Bulletin, checked: number): Bulletin {
  const { latest, total, scheduled, watch } = data;
  check(total !== null && Number.isSafeInteger(total) && total >= 0 && (total > 0) === (latest !== null));
  check(scheduled === null || scheduled.conflict === false);
  const chance = watch?.chance;
  check(watch === null || chance === null ||
    (typeof chance === 'number' && Number.isInteger(chance) && chance >= 0 && chance <= 100));
  return {
    total, latest: latest === null ? null : event(latest, checked),
    scheduled: scheduled === null ? null : { ...event(scheduled, checked, true), conflict: false,
      deadline: scheduled.deadline === null ? null : time(scheduled.deadline) },
    watch: watch === null ? null : { ...post(watch), expiresAt: time(watch.expiresAt), chance: watch.chance },
    validUntil: Infinity, // Only the backup bulletin has an absolute expiry.
  };
}

function snapshot({ primary, history }: RadarSnapshot, now: number): RadarSnapshot {
  const result: RadarSnapshot = {};
  check(primary !== undefined || history !== undefined);
  if (primary !== undefined) {
    const checked = time(primary.checked, now);
    result.primary = { checked, data: bulletin(primary.data, checked) };
  }
  if (history !== undefined) {
    const checked = time(history.checked, now);
    check(Array.isArray(history.rows) && history.rows.length <= 5000);
    const rows = history.rows.map(row => event(row, checked));
    check(new Set(rows.map(row => row.id)).size === rows.length);
    check(rows.every((row, i) => !i || row.at <= rows[i - 1]!.at));
    result.history = { checked, rows };
  }
  return result;
}

export function radarCache(file: URL | string) {
  const path = typeof file === 'string' ? file : fileURLToPath(file);
  return {
    read(now: number): RadarSnapshot | undefined {
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > maxBytes) return;
        const value = JSON.parse(readFileSync(path, 'utf8'));
        if (value.version === 1) return snapshot(value, now);
      } catch { return; }
    },
    write(value: RadarSnapshot) {
      const temp = path + '.' + randomUUID() + '.tmp';
      try {
        const json = JSON.stringify({ version: 1, ...snapshot(value, maxTime) });
        if (Buffer.byteLength(json) > maxBytes) return false;
        writeFileSync(temp, json, { flag: 'wx', mode: 0o600 });
        renameSync(temp, path);
        return true;
      } catch {
        try { unlinkSync(temp); } catch { /* No staged file. */ }
        return false;
      }
    },
    clear() {
      try { unlinkSync(path); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    },
  };
}
