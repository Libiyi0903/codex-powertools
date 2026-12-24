import { repository } from './package.ts';

export interface RemoteAsset { id: number; name: string; state: string; size: number }
export interface Release {
  id: number;
  tag_name: string;
  target_commitish: string;
  draft: boolean;
  prerelease: boolean;
  assets: RemoteAsset[];
}

export interface Github {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, values: object, method?: 'POST' | 'PATCH'): Promise<T>;
  upload(releaseId: number, name: string, bytes: Buffer): Promise<RemoteAsset>;
  download(asset: RemoteAsset): Promise<Buffer>;
}

export function github(token: string): Github {
  if (!token) throw new Error('GitHub authorization is required');
  const base = '/repos/' + repository;
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2026-03-10' };
  async function json<T>(path: string, method = 'GET', values?: object) {
    const res = await fetch('https://api.github.com' + base + path, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      method, body: values ? JSON.stringify(values) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(method + ' ' + path + ' failed with status ' + res.status);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  return {
    get: json,
    post: (path, values, method = 'POST') => json(path, method, values),
    async upload(id, name, bytes) {
      const res = await fetch('https://uploads.github.com' + base + '/releases/' + id +
          '/assets?name=' + encodeURIComponent(name), {
        method: 'POST', redirect: 'error', body: new Uint8Array(bytes), signal: AbortSignal.timeout(120_000),
        headers: { ...headers, 'Content-Type': name.endsWith('.zip') ? 'application/zip' : 'application/json' },
      });
      if (!res.ok) throw new Error('Upload of ' + name + ' failed with status ' + res.status);
      return await res.json() as RemoteAsset;
    },
    async download(asset) {
      const limit = asset.name.endsWith('.zip') ? 33 * 1024 ** 2 : 64 * 1024;
      if (asset.state !== 'uploaded' || !(asset.size > 0 && asset.size <= limit))
        throw new Error('Incomplete or oversized release asset');
      const signal = AbortSignal.timeout(120_000);
      let res = await fetch('https://api.github.com' + base + '/releases/assets/' + asset.id, {
        headers: { ...headers, Accept: 'application/octet-stream' }, redirect: 'manual', signal,
      });
      if (res.status === 302) {
        const url = new URL(res.headers.get('location') ?? '');
        if (url.protocol !== 'https:' || !url.hostname.endsWith('.githubusercontent.com'))
          throw new Error('Unexpected asset download location');
        // Never forward the token outside api.github.com.
        res = await fetch(url, { redirect: 'error', signal });
      }
      if (!res.ok || !res.body) throw new Error('Asset download failed with status ' + res.status);
      const reader = res.body.getReader();
      const result = Buffer.alloc(asset.size);
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > result.length) {
          await reader.cancel();
          throw new Error('Oversized release asset');
        }
        result.set(value, offset);
        offset += value.length;
      }
      if (offset !== result.length) throw new Error('Truncated release asset');
      return result;
    },
  };
}
