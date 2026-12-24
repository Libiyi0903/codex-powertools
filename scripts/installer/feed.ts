import { createHash } from 'node:crypto';
import type { Channel } from '../../src/contracts/maintenance.ts';

export const repo = 'Libiyi0903/codex-powertools';
export const asset = 'powertools-win32-x64.zip';
export const manifestName = 'powertools-win32-x64.json';
export const archiveLimit = 48 * 1024 * 1024;
const releaseApi = 'https://api.github.com/repos/' + repo + '/releases';
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.([1-9]\d{0,8}))?$/;
export type Manifest = {
  schemaVersion: 1; platform: 'win32'; arch: 'x64'; version: string;
  channel: Channel; commit: string; sha256: string; size: number;
  asset: string; components: ['desktop','cli']; notes: string;
};
export type Transport = (url: string, limit: number, timeout: number) => Promise<Buffer>;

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
export function validateManifest(raw: unknown): Manifest {
  const m = raw as Manifest;
  if (!m || m.schemaVersion !== 1 || m.platform !== 'win32' || m.arch !== 'x64' ||
      !isVersion(m.version) || m.channel !== (m.version.includes('-beta.') ? 'dev' : 'main') ||
      m.asset !== asset || typeof m.commit !== 'string' || !/^[a-f0-9]{40}$/.test(m.commit) ||
      typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256) ||
      !Number.isSafeInteger(m.size) || m.size < 1 || m.size > archiveLimit ||
      !Array.isArray(m.components) || m.components.length !== 2 ||
      !m.components.includes('desktop') || !m.components.includes('cli') ||
      typeof m.notes !== 'string' || m.notes.length > 16000) {
    throw new Error('发行清单无效或与 Windows x64 不兼容');
  }
  return { schemaVersion: 1, platform:'win32', arch:'x64', version:m.version, channel:m.channel,
    commit:m.commit, sha256:m.sha256, size:m.size, asset, components:['desktop','cli'],
    notes:m.notes.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'') };
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const identify = (m: Manifest) => sha256(JSON.stringify(validateManifest(m)));

// Never accept a download URL from a release body, settings event or CLI argument.
export const github: Transport = async (url, limit, timeout) => {
  const signal = AbortSignal.timeout(timeout);
  for (let redirect=0; redirect<=4; redirect++) {
    const next = new URL(url);
    if (next.protocol !== 'https:' || next.username || next.password || next.port ||
        !['api.github.com','github.com','objects.githubusercontent.com','release-assets.githubusercontent.com'].includes(next.hostname)) {
      throw new Error('发行包来源不受信任');
    }
    const res = await fetch(next, { signal, redirect:'manual', credentials:'omit', headers:{
      'User-Agent':'codex-powertools-updater', Accept:'*/*',
    } });
    if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
      await res.body?.cancel();
      url = new URL(res.headers.get('location')!, next).href;
      continue;
    }
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > limit) {
      await res.body?.cancel();
      throw new Error('发行服务返回异常');
    }
    const bytes: Uint8Array[] = [];
    let n = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      if ((n += chunk.length) > limit) {
        await reader.cancel();
        throw new Error('下载超出大小限制');
      }
      bytes.push(chunk);
    }
    return Buffer.concat(bytes);
  }
  throw new Error('下载跳转次数过多');
};

function address(version: string, name: string) {
  if (!isVersion(version)) throw new Error('无法定位发行版本');
  return 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name;
}
export async function manifestFor(version: string, get: Transport = github) {
  const data = await get(address(version, manifestName), 65536, 4500);
  const result = validateManifest(JSON.parse(data.toString('utf8')));
  if (result.version !== version) throw new Error('标签与清单版本不一致');
  return result;
}

export async function checkReleases(channel: Channel, get: Transport = github) {
  // Public metadata only. No local paths, account identifiers or diagnostics.
  const tags: string[] = [];
  for (let page=1; page<=5; page++) {
    const data = await get(releaseApi + '?per_page=100&page=' + page, 4*1024*1024, 4500);
    const releases: unknown = JSON.parse(data.toString('utf8'));
    if (!Array.isArray(releases)) throw new Error('无法读取发行列表');
    for (const item of releases) {
      if (item?.draft !== false || typeof item.tag_name !== 'string' || !item.tag_name.startsWith('v')) continue;
      const v = item.tag_name.slice(1);
      if (!isVersion(v) || item.prerelease !== v.includes('-beta.') || channel === 'main' && item.prerelease) continue;
      const files = Array.isArray(item.assets) ? item.assets.map((a:{name?:string})=>a?.name) : [];
      if (files.includes(asset) && files.includes(manifestName)) tags.push(v);
    }
    if (releases.length < 100 || tags.some(v=>!v.includes('-beta.'))) break;
    if (page === 5) throw new Error('未能完整检查正式渠道');
  }
  const version = tags.sort(compareVersions).at(-1);
  return version ? manifestFor(version, get) : null;
}

export async function download(m: Manifest, get: Transport = github) {
  const check = await manifestFor(m.version, get);
  if (identify(m) !== identify(check)) throw new Error('发行信息已变化，请重新检查并确认');
  const bytes = await get(address(m.version, asset), m.size, 90000);
  if (bytes.length !== m.size || sha256(bytes) !== m.sha256) throw new Error('安装包校验失败');
  return bytes;
}
