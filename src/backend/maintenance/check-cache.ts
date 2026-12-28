import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Channel } from '../../contracts/maintenance.ts';
import { isClientVersion } from './compatibility.ts';
import { checkReleases, RateLimitError, UpdateError, validateManifest, type Manifest, type Platform, type Transport } from './feed.ts';
import { atomic, folder } from './state.ts';

export const checkTtl = 12 * 60 * 60 * 1000;
type Check = {
  manifest: Manifest | null;
  checkedAt: number;
  cached?: boolean;
  fallback?: 'atom' | 'api';
  apiRetryAt?: number;
};

// Shared by desktop and CLI. No filesystem paths, credentials, confirmation
// tokens, signed URLs or arbitrary exception text belong in these files.
function read(root: string, key: string) {
  try { return JSON.parse(readFileSync(join(folder(root), key + '.json'), 'utf8')); }
  catch { return undefined; }
}
function save(root: string, key: string, data: object) {
  return atomic(join(folder(root), key + '.json'), JSON.stringify(data)).catch(() => {});
}
function future(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > Date.now() && ms <= Date.now() + 86400000;
}

export function defer(root: string, channel: Channel, version: string, until: number) {
  // A user decision must be acknowledged only after it has been saved.
  return atomic(join(folder(root), 'later-' + channel + '.json'), JSON.stringify({ version, until }));
}
export function deferred(root: string, channel: Channel, version: string) {
  const record = read(root, 'later-' + channel);
  return record?.version === version && future(record.until) ? record.until as number : 0;
}

function cached(root: string, key: string, channel: Channel, platform: Platform, clientVersion?: string): Check | undefined {
  const entry = read(root, key);
  if (!Number.isSafeInteger(entry?.checkedAt) || entry.checkedAt > Date.now() ||
      Date.now() - entry.checkedAt >= checkTtl) return;
  if (clientVersion && entry.clientVersion !== clientVersion) return;
  try {
    const manifest = entry.manifest === null ? null : validateManifest(entry.manifest, platform);
    if (manifest && channel === 'main' && manifest.channel !== 'main') return;
    return { checkedAt: entry.checkedAt, manifest, cached: true };
  } catch { return; }
}

// A REST cooldown must not block a manual check against github.com.
export class ApiCooldown extends RateLimitError {
  constructor(until: number) {
    super(until);
    this.message = 'GitHub API 已限流，预计 ' + new Date(until).toLocaleString('zh-CN', {hour12:false}) +
      ' 恢复。其他来源暂时不可用，可手动重试。';
  }
}

export async function lookup(root: string, channel: Channel, get: Transport, mode: 'auto' | 'manual',
    clientVersion?: string, signal?: AbortSignal, platform: Platform = 'win32'): Promise<Check> {
  const checkActive = () => {
    if (signal?.aborted) throw new UpdateError('cancelled', '已取消本次更新检查。');
  };
  checkActive();
  // Keep the Windows cache path, including when the cached response is null.
  const key = (platform === 'linux' ? 'check-linux-' : 'check-') + channel;
  const client = isClientVersion(clientVersion) ? clientVersion : undefined;
  let webRetryAt = read(root, 'limit-web')?.until;
  let apiRetryAt = read(root, 'limit-api')?.until;
  if (mode === 'auto') {
    const prior = cached(root, key, channel, platform, client);
    if (prior) return prior;
    if (future(apiRetryAt) && future(read(root, 'pause-' + channel)?.until)) throw new ApiCooldown(apiRetryAt);
  }
  if (future(webRetryAt)) throw new RateLimitError(webRetryAt);
  let fallback: Check['fallback'];
  const guarded: Transport = async (url, limit, timeout) => {
    checkActive();
    const api = new URL(url).hostname === 'api.github.com';
    if (api && future(apiRetryAt)) throw new RateLimitError(apiRetryAt);
    if (!api && future(webRetryAt)) throw new RateLimitError(webRetryAt);
    if (api && channel === 'main') fallback = 'api';
    if (url.endsWith('/releases.atom')) fallback = 'atom';
    try { return await get(url, limit, timeout, signal); }
    catch (error) {
      checkActive();
      if (error instanceof RateLimitError) {
        if (api) apiRetryAt = error.retryAt;
        else webRetryAt = error.retryAt;
        await save(root, api ? 'limit-api' : 'limit-web', { until: error.retryAt });
      }
      throw error;
    }
  };
  try {
    const manifest = await checkReleases(channel, guarded, platform);
    checkActive();
    const result = { checkedAt: Date.now(), manifest };
    // Bind the client to the result atomically. A CLI refresh replaces both.
    await save(root, key, { ...result, clientVersion: client });
    return { ...result, fallback, apiRetryAt: fallback && future(apiRetryAt) ? apiRetryAt : undefined };
  } catch (error) {
    checkActive();
    if (error instanceof RateLimitError) {
      if (future(webRetryAt)) throw new RateLimitError(webRetryAt);
      if (future(apiRetryAt)) {
        await save(root, 'pause-' + channel, { until: apiRetryAt });
        throw new ApiCooldown(apiRetryAt);
      }
    }
    throw error;
  }
}
