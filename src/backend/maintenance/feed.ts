import { createHash } from 'node:crypto';
import type { Channel } from '../../contracts/maintenance.ts';
import { parseCompatibility, type Compatibility } from './compatibility.ts';

export const repo = 'Libiyi0903/codex-powertools';
export type Platform = 'win32' | 'linux';
export function releaseFiles(platform: Platform = 'win32') {
  if (platform !== 'win32' && platform !== 'linux') throw new UpdateError('manifest','发行平台无效。');
  const name = 'powertools-' + platform + '-x64';
  return { asset: name + '.zip', manifestName: name + '.json' };
}
// Existing Windows installers import these names directly.
export const { asset, manifestName } = releaseFiles();
export const archiveLimit = 48 * 1024 * 1024;
const releaseApi = 'https://api.github.com/repos/' + repo + '/releases';
const releasesUrl = 'https://github.com/' + repo + '/releases';
const latest = (platform: Platform) => releasesUrl + '/latest/download/' + releaseFiles(platform).manifestName;
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.([1-9]\d{0,8}))?$/;
export type Manifest = {
  schemaVersion: 1; platform: Platform; arch: 'x64'; version: string;
  channel: Channel; commit: string; sha256: string; size: number;
  asset: string; components: ['desktop','cli']; notes: string;
  compatibility?: Compatibility;
};
export type Transport = (url: string, limit: number, timeout: number, signal?: AbortSignal) => Promise<Buffer>;

export class UpdateError extends Error {
  readonly kind: 'rate-limit' | 'timeout' | 'network' | 'manifest' | 'http' | 'source' | 'cancelled' | 'unpublished';
  readonly retryAt?: number;
  constructor(kind: UpdateError['kind'], message: string, retryAt?: number) {
    super(message);
    this.kind = kind;
    this.retryAt = retryAt;
  }
}
export class RateLimitError extends UpdateError {
  declare readonly retryAt: number;
  constructor(retryAt: number) {
    super('rate-limit', 'GitHub 请求已达上限，请在 ' +
      new Date(retryAt).toLocaleString('zh-CN', { hour12:false }) + ' 后重试。', retryAt);
  }
}

function serviceError({status,headers}: Response) {
  const now = Date.now();
  const until = Number(headers.get('x-ratelimit-reset')) * 1000;
  const after = headers.get('retry-after')?.trim() ?? '';
  const retry = /^\d+$/.test(after) ? now + Number(after)*1000 : Date.parse(after);
  const empty = headers.get('x-ratelimit-remaining') === '0';
  if (status === 429 || status === 403 && (empty || Number.isFinite(retry))) {
    const valid = (ms: number) => ms > now && Number.isFinite(new Date(ms).getTime()) ? ms : 0;
    return new RateLimitError(Math.max(valid(retry), empty ? valid(until) : 0) || valid(until) || now+60000);
  }
  return new UpdateError('http', 'GitHub 发行服务返回 HTTP ' + status + '，请稍后重试。');
}

function networkError(error: unknown) {
  if (error instanceof UpdateError) return error;
  if (error instanceof Error && ['TimeoutError','AbortError'].includes(error.name)) {
    return new UpdateError('timeout','连接 GitHub 超时，请检查网络或代理后重试。');
  }
  return new UpdateError('network','无法连接 GitHub，请检查网络或代理后重试。');
}

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && versionPattern.test(value);
}
export function compareVersions(a: string, b: string) {
  const parts = (v: string) => {
    const m = versionPattern.exec(v);
    if (!m) throw new Error('版本号无效');
    return [+m[1]!, +m[2]!, +m[3]!, m[4] ? +m[4] : Infinity];
  };
  const left = parts(a), right = parts(b);
  for (let i=0; i<4; i++) if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  return 0;
}
export function validateManifest(raw: unknown, platform: Platform = 'win32'): Manifest {
  const { asset } = releaseFiles(platform);
  const m = raw as Manifest;
  if (!m || m.schemaVersion !== 1 || m.platform !== platform || m.arch !== 'x64' ||
      !isVersion(m.version) || m.channel !== (m.version.includes('-beta.') ? 'dev' : 'main') ||
      m.asset !== asset || typeof m.commit !== 'string' || !/^[a-f0-9]{40}$/.test(m.commit) ||
      typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256) ||
      !Number.isSafeInteger(m.size) || m.size < 1 || m.size > archiveLimit ||
      !Array.isArray(m.components) || m.components.length !== 2 ||
      !m.components.includes('desktop') || !m.components.includes('cli') ||
      typeof m.notes !== 'string' || m.notes.length > 16000) {
    throw new UpdateError('manifest',platform === 'linux' ?
      '发行清单无效或与 Ubuntu x64 不兼容。' : '发行清单无效或与 Windows x64 不兼容。');
  }
  const compatibility = parseCompatibility(m.compatibility);
  if (m.compatibility !== undefined && !compatibility)
    throw new UpdateError('manifest','发行包适配信息无效，请核对 Codex 版本范围和宿主协议。');
  return { schemaVersion: 1, platform, arch:'x64', version:m.version, channel:m.channel,
    commit:m.commit, sha256:m.sha256, size:m.size, asset, components:['desktop','cli'],
    ...(compatibility ? { compatibility } : {}),
    notes:m.notes.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'') };
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const identify = (m: Manifest) => sha256(JSON.stringify(validateManifest(m, m.platform)));

function untrusted() {
  return new UpdateError('source','发行地址与 Powertools 官方仓库不符，已停止检查。');
}

function unpublished(version: string) {
  return new UpdateError('unpublished','v' + version + ' 尚未提供完整的 Ubuntu x64 发行包和清单，已保留当前版本。');
}

function versionAt(url: string, prefix: string, suffix = '') {
  if (!url.toLowerCase().startsWith(prefix.toLowerCase()) || !url.endsWith(suffix)) return;
  const v = url.slice(prefix.length, url.length - suffix.length);
  if (isVersion(v)) return v;
}

const platforms = ['win32','linux'] as const;
function pinnedAsset(url: string) {
  for (const platform of platforms) {
    for (const name of Object.values(releaseFiles(platform))) {
      const version = versionAt(url, releasesUrl+'/download/v','/'+name);
      if (version) return { platform, version };
    }
  }
}

// Only /latest/download/ may redirect to a versioned GitHub URL. Neither
// the API nor Atom can supply an arbitrary download location.
async function receive(url: string, limit: number, signal: AbortSignal) {
  const stable = platforms.find(platform => url === latest(platform));
  const pinned = pinnedAsset(url);
  const metadata = url === releasesUrl+'.atom' || url.startsWith(releaseApi+'?');
  if (!stable && !pinned && !metadata) throw untrusted();
  let expected: string | undefined;
  for (let redirect=0; redirect<=4; redirect++) {
    signal.throwIfAborted();
    const next = new URL(url);
    if (next.protocol !== 'https:' || next.username || next.password || next.port ||
        !['api.github.com','github.com','objects.githubusercontent.com','release-assets.githubusercontent.com'].includes(next.hostname)) {
      throw untrusted();
    }
    const res = await fetch(next, { signal, redirect:'manual', credentials:'omit', headers:{
      'User-Agent':'codex-powertools-updater', Accept:'*/*',
    } });
    if ([301,302,303,307,308].includes(res.status) && res.headers.has('location')) {
      await res.body?.cancel();
      const target = URL.parse(res.headers.get('location')!, next);
      if (metadata || !target) throw untrusted();
      url = target.href;
      if (stable && !redirect) {
        expected = versionAt(url, releasesUrl+'/download/v','/'+releaseFiles(stable).manifestName);
        if (!expected || expected.includes('-beta.')) throw untrusted();
      } else if (!['objects.githubusercontent.com','release-assets.githubusercontent.com'].includes(target.hostname)) {
        throw untrusted();
      }
      continue;
    }
    if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > limit || (stable && !expected)) {
      await res.body?.cancel();
      // A missing /latest link can still recover through the API. Only a
      // pinned GitHub response provides evidence for one particular release.
      if (res.status === 404 && !redirect && pinned?.platform === 'linux') throw unpublished(pinned.version);
      if (res.status === 404 && redirect === 1 && stable === 'linux' && expected) throw unpublished(expected);
      if (res.status !== 200) throw serviceError(res);
      if (stable && !expected) throw untrusted();
      throw new UpdateError('manifest','发行数据为空或超出大小限制。');
    }
    const bytes: Uint8Array[] = [];
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if ((n += chunk.length) > limit) {
        await reader.cancel();
        throw new UpdateError('manifest','下载超出大小限制。');
      }
      bytes.push(chunk);
    }
    const data = Buffer.concat(bytes);
    if (stable && expected) readManifest(data, stable, expected);
    return data;
  }
  throw new UpdateError('source','发行地址跳转次数过多。');
}

export const github: Transport = async (url, limit, timeout, cancel) => {
  const deadline = AbortSignal.timeout(timeout);
  try { return await receive(url, limit, cancel ? AbortSignal.any([deadline,cancel]) : deadline); }
  catch (error) {
    if (cancel?.aborted) throw new UpdateError('cancelled','已取消本次更新操作。');
    throw networkError(error);
  }
};

function address(version: string, name: string) {
  if (!isVersion(version)) throw new Error('无法定位发行版本');
  return releasesUrl + '/download/v' + version + '/' + name;
}
function parse(data: Buffer) {
  try { return JSON.parse(data.toString('utf8')) as unknown; }
  catch { throw new UpdateError('manifest','GitHub 返回的发行信息格式无效。'); }
}
function readManifest(data: Buffer, platform: Platform, version?: string) {
  const result = validateManifest(parse(data), platform);
  if (version && result.version !== version) throw new UpdateError('manifest','发行标签与清单版本不一致。');
  return result;
}
export async function manifestFor(version: string, get: Transport = github, platform: Platform = 'win32') {
  const { manifestName } = releaseFiles(platform);
  return readManifest(await get(address(version, manifestName), 65536, 4500), platform, version);
}

function completeAsset(files: unknown, name: string, limit: number) {
  if (!Array.isArray(files)) return false;
  const matches = files.filter(file => file?.name === name);
  const file = matches[0];
  return matches.length === 1 && (file.state === undefined || file.state === 'uploaded') &&
    (file.size === undefined || Number.isSafeInteger(file.size) && file.size > 0 && file.size <= limit);
}

async function apiVersion(channel: Channel, get: Transport, platform: Platform) {
  const { asset, manifestName } = releaseFiles(platform);
  const tags: string[] = [];
  const incomplete = new Map<string,'missing'|'invalid'>();
  for (let page=1; page<=5; page++) {
    const data = await get(releaseApi + '?per_page=100&page=' + page, 4*1024*1024, 4500);
    const releases = parse(data);
    if (!Array.isArray(releases)) throw new UpdateError('manifest','GitHub 返回的发行列表格式无效。');
    for (const item of releases) {
      if (item?.draft !== false || typeof item.tag_name !== 'string' || !item.tag_name.startsWith('v')) continue;
      const v = item.tag_name.slice(1);
      if (!isVersion(v) || item.prerelease !== v.includes('-beta.') || channel === 'main' && item.prerelease) continue;
      tags.push(v);
      if (!completeAsset(item.assets, asset, archiveLimit) || !completeAsset(item.assets, manifestName, 65536)) {
        const files = item.assets;
        const missing = Array.isArray(files) && [asset,manifestName].some(name=>!files.some(file=>file?.name===name));
        incomplete.set(v,missing ? 'missing' : 'invalid');
      }
    }
    if (releases.length < 100 || tags.some(v=>!v.includes('-beta.'))) break;
    if (page === 5) throw new UpdateError('manifest','未能完整检查正式渠道。');
  }
  const best = tags.sort(compareVersions).at(-1);
  if (best && platform === 'linux' && incomplete.get(best) === 'missing') throw unpublished(best);
  if (best && incomplete.has(best)) throw new UpdateError('manifest',platform === 'linux' ?
    '最新版本的 Ubuntu 发行包或清单无效，请稍后重试。' : '最新版本的 Windows 发行包或清单不完整，请稍后重试。');
  return best;
}

async function atomVersion(get: Transport) {
  const xml = (await get(releasesUrl+'.atom', 1024*1024, 4500)).toString('utf8')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  const tags: string[] = [];
  if (/<feed\b/.test(xml) && /<\/feed>\s*$/.test(xml)) {
    for (const entry of xml.split(/<entry\b/).slice(1)) {
      const end = entry.indexOf('</entry>');
      if (end < 0) throw new UpdateError('manifest','GitHub 发布订阅不完整。');
      const header = entry.slice(0,end).split(/<content\b/,1)[0]!;
      for (const link of header.matchAll(/<link\b[^<>]*>/g)) {
        const href = /\shref\s*=\s*(['"])([^'"]+)\1/.exec(link[0])?.[2];
        const version = href && versionAt(href, releasesUrl+'/tag/v');
        if (version) tags.push(version);
      }
    }
  }
  const best = tags.sort(compareVersions).at(-1);
  if (!best) throw new UpdateError('manifest','GitHub 发布订阅中没有可验证的版本。');
  return best;
}

async function recover(error: unknown, fallback: () => Promise<Manifest|null>) {
  const first = networkError(error);
  if (!['rate-limit','http','timeout','network'].includes(first.kind)) throw first;
  try { return await fallback(); }
  catch (other) {
    if (first instanceof RateLimitError) throw first;
    throw networkError(other);
  }
}

// Public metadata only. Stable needs no API quota. Beta includes stable
// patches, so compare both sets of tags before fetching a pinned manifest.
export async function checkReleases(channel: Channel, get: Transport = github, platform: Platform = 'win32'): Promise<Manifest|null> {
  if (channel === 'main') {
    try {
      const manifest = readManifest(await get(latest(platform), 65536, 4500), platform);
      if (manifest.channel !== 'main') throw new UpdateError('manifest','正式版清单指向了测试版。');
      return manifest;
    } catch (error) {
      return recover(error, async () => {
        const version = await apiVersion(channel, get, platform);
        return version ? manifestFor(version, get, platform) : null;
      });
    }
  }
  let version;
  try { version = await apiVersion(channel, get, platform); }
  catch (error) { return recover(error, async () => manifestFor(await atomVersion(get), get, platform)); }
  return version ? manifestFor(version, get, platform) : null;
}

export async function download(m: Manifest, get: Transport = github) {
  const fingerprint = identify(m);
  const check = await manifestFor(m.version, get, m.platform);
  if (fingerprint !== identify(check)) throw new UpdateError('manifest','发行信息已变化，请重新检查并确认。');
  const bytes = await get(address(check.version, check.asset), check.size, 90000);
  if (bytes.length !== check.size || sha256(bytes) !== check.sha256) throw new UpdateError('manifest','安装包大小或 SHA-256 校验失败，已保留当前版本。');
  return bytes;
}
