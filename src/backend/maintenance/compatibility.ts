import type { Manifest } from './feed.ts';

// Inclusive bounds for the Store package version and the desktop handover protocol.
export type Compatibility = {
  codexMin: string;
  codexMax: string;
  hostProtocolMin: number;
  hostProtocolMax: number;
  hotUpdate: boolean;
};

export function isClientVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,4}(?:\.(?:0|[1-9]\d{0,4})){3}$/.test(value) &&
    value.split('.').every(part => Number(part) <= 65535);
}

// Only call after packageLauncher has matched this executable to the registered
// AppExecLink. The Store may install another version while this process is live.
export function clientVersionFromPath(exe: string): string | undefined {
  if (!/^[a-z]:[\\/]/i.test(exe) || /[\0\r\n]/.test(exe)) return;
  const version = /[\\/]OpenAI\.Codex_([\d.]+)_x64__2p2nqsd0c76g0[\\/]app[\\/]ChatGPT\.exe$/i.exec(exe)?.[1];
  return isClientVersion(version) ? version : undefined;
}

function compare(a: string, b: string) {
  const left = a.split('.'), right = b.split('.');
  for (let i = 0; i < 4; i++) {
    const difference = Number(left[i]) - Number(right[i]);
    if (difference) return difference;
  }
  return 0;
}

function protocol(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// Canonical order also makes the pin used by identify() stable across JSON encoders.
export function parseCompatibility(value: unknown): Compatibility | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 5) return;
  const { codexMin, codexMax, hostProtocolMin, hostProtocolMax, hotUpdate } = value as Partial<Compatibility>;
  if (!isClientVersion(codexMin) || !isClientVersion(codexMax) || compare(codexMin, codexMax) > 0 ||
      !protocol(hostProtocolMin) || !protocol(hostProtocolMax) || hostProtocolMin > hostProtocolMax ||
      typeof hotUpdate !== 'boolean') return;
  return { codexMin, codexMax, hostProtocolMin, hostProtocolMax, hotUpdate };
}

export function manualUpdateBlock(manifest: Manifest, clientVersion: string | undefined,
    hostProtocol: number): string | undefined {
  if (manifest.compatibility === undefined) return;
  const c = parseCompatibility(manifest.compatibility);
  if (!c) return '发行包适配信息无效。';
  if (isClientVersion(clientVersion) && (compare(clientVersion, c.codexMin) < 0 || compare(clientVersion, c.codexMax) > 0))
    return '此发行包仅适配 Codex ' + c.codexMin + ' 至 ' + c.codexMax + '，与当前客户端不兼容。';
  if (protocol(hostProtocol)) {
    if (!c.hotUpdate) return '此发行包不支持热替换，请在桌面完全退出后手动更新。';
    if (hostProtocol < c.hostProtocolMin || hostProtocol > c.hostProtocolMax)
      return '当前宿主协议与此发行包不兼容，请在桌面完全退出后手动更新。';
  }
}

export function hotUpdateBlock(manifest: Manifest, clientVersion: string | undefined,
    hostProtocol: number): string | undefined {
  const blocked = manualUpdateBlock(manifest, clientVersion, hostProtocol);
  if (blocked) return blocked;
  if (!manifest.compatibility) return '此发行包未提供适配信息，仅支持手动更新。';
  if (!isClientVersion(clientVersion)) return '无法核实当前 Codex 版本，已暂停自动热更新。';
  if (!protocol(hostProtocol)) return '无法核实当前宿主协议，已暂停自动热更新。';
}
