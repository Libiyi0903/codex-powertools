import { execFileSync } from 'node:child_process';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { asset, manifestName, releaseFiles, repo, sha256, validateManifest, type Manifest, type Platform } from '../installer/feed.ts';
import { parseCompatibility } from '../../src/backend/maintenance/compatibility.ts';

export { asset, manifestName as metadata, repo as repository, sha256 as digest };
export const commitPattern = /^[a-f0-9]{40}$/;
export const compatibilityFile = 'scripts/release/windows-compatibility.json';
export const linuxCompatibilityFile = 'scripts/release/linux-compatibility.json';
export const declarationFile = (platform: Platform) => platform === 'linux' ? linuxCompatibilityFile : compatibilityFile;

// A reviewer may add {sha256, compatibility} for one tested platform ZIP.
// The declaration is excluded from that ZIP. Never carry it to a new payload.
export function compatibilityFor(bytes: Buffer, digest: string, platform: Platform = 'win32'): Manifest['compatibility'] {
  if (bytes.length > 4096) throw new Error('Oversized compatibility declaration');
  const record = JSON.parse(bytes.toString('utf8'));
  const compatibility = parseCompatibility(record?.compatibility);
  if (!compatibility || typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256))
    throw new Error('Invalid ' + (platform === 'linux' ? 'Linux' : 'Windows') + ' compatibility declaration');
  return record.sha256 === digest ? compatibility : undefined;
}

const rootFiles = {
  win32: new Set(['LICENSE', 'package.json', 'codex-pt.cmd', 'install.ps1']),
  linux: new Set(['LICENSE', 'package.json', 'install.sh']),
};
const linuxScripts = new Set([
  'scripts/installer/ubuntu-runtime.py', 'scripts/installer/ubuntu-source.py', 'scripts/installer/linux-desktop.py',
  'scripts/launchers/linux-daily.py', 'scripts/codex-pt.ts', 'scripts/local-release-store.ts',
  'scripts/worker-supervisor.ts', 'scripts/desktop-pipe.ts',
]);
const runtime = new Set(['adapters', 'backend', 'bootstrap', 'contracts', 'frontend']);
const exclude = new Set(['diagnostics', 'release', 'generate-offline-previews.ts', 'ubuntu-feed.ts', 'ubuntu-watch.ts']);

function ship(path: string, platform: Platform) {
  if (rootFiles[platform].has(path)) return true;
  if (!/^[a-zA-Z0-9_-]+(?:[./][a-zA-Z0-9_-]+)*$/.test(path) || path.length > 196 ||
      /(^|\/)(?:node_modules|secrets?|auth|credentials|private|config\.local)(?:[./]|$)/i.test(path)) return false;
  const [tree, section] = path.split('/');
  if (tree === 'src' && runtime.has(section!))
    return path.endsWith('.ts') || (section === 'frontend' && /\.(css|html)$/.test(path));
  if (platform === 'linux') return linuxScripts.has(path) ||
    /^scripts\/(?:(?:cli|statusline|installer)\/|launchers\/linux-)[a-zA-Z0-9_-]+\.ts$/.test(path);
  // The shared CLI imports linux-paths.ts on Windows. Only omit platform-specific entry points.
  if (path.startsWith('scripts/launchers/linux-') || path === 'scripts/installer/linux-cli.ts' ||
      path === 'scripts/cli/linux-desktop.ts') return false;
  return (tree === 'scripts' && !exclude.has(section!) && /\.(ts|ps1|cmd|cs|mjs)$/.test(path)) ||
    path === 'scripts/legacy-desktop.json';
}

async function listLocal(root: string, platform: Platform) {
  const files: string[] = [];
  async function scan(dir: string) {
    for (const item of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = dir + '/' + item.name;
      if (item.name.startsWith('.') || item.name === 'node_modules' ||
          (dir === 'src' && !runtime.has(item.name)) || (dir === 'scripts' && exclude.has(item.name))) continue;
      if (item.isDirectory()) await scan(path);
      else if (ship(path, platform)) files.push(path);
    }
  }
  await scan('src');
  await scan('scripts');
  for (const file of await readdir(root)) if (rootFiles[platform].has(file)) files.push(file);
  return files;
}

// Only the clean checkout of the pinned commit is eligible for publication.
function listTracked(root: string, commit: string, platform: Platform) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  if (git('rev-parse', 'HEAD').trim() !== commit ||
      git('status', '--porcelain', '--untracked-files=no').trim()) throw new Error('Release checkout changed');
  const paths: string[] = [];
  let declared = false;
  const declaration = declarationFile(platform);
  for (const record of git('ls-tree', '-rz', commit).split('\0')) {
    if (!record) continue;
    const path = record.slice(record.indexOf('\t') + 1);
    if (!ship(path, platform) && path !== declaration) continue;
    if (!/^100(644|755) blob /.test(record)) throw new Error('Only regular release files are allowed');
    if (path === declaration) declared = true;
    else paths.push(path);
  }
  const entries = platform === 'linux' ? [...linuxScripts, 'scripts/installer/linux-cli.ts',
    'scripts/launchers/linux-session.ts', 'scripts/launchers/linux-maintenance.ts'] :
    ['scripts/control-desktop-plugin.ps1', 'scripts/desktop-plugin-host.ts'];
  for (const file of [...rootFiles[platform], ...entries, 'scripts/codex-pt.ts', 'src/bootstrap/desktop-plugin-worker.ts',
    'scripts/installer/setup.ts', 'scripts/cli/index.ts', 'scripts/statusline/index.ts']) {
    if (!paths.includes(file)) throw new Error('Missing release file: ' + file);
  }
  return { paths, declared };
}

// ZIP32, STORE, ASCII names, no directory/symlink entries, descriptors, comments or extra fields.
// Rebuilding a tested commit must reproduce the same bytes, irrespective of file mtimes.
async function zip(root: string, paths: string[]) {
  const records: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  if (!paths.length || paths.length > 4096 || new Set(paths.map(p => p.toLowerCase())).size !== paths.length)
    throw new Error('Invalid release file inventory');
  for (const path of paths) {
    const name = Buffer.from(path, 'ascii');
    const file = join(root, path);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 16 * 1024 ** 2) throw new Error('Unsafe release file: ' + path);
    const bytes = await readFile(file);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    records.push(header, name, bytes);
    directory.push(entry, name);
    offset += header.length + name.length + bytes.length;
    if (offset > 32 * 1024 ** 2) throw new Error('Release exceeds size limit');
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(paths.length, 8);
  end.writeUInt16LE(paths.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, central, end]);
}

export function manifestFor(archive: Buffer, version: string, commit: string, notes: string,
    compatibility?: Manifest['compatibility'], platform: Platform = 'win32'): Manifest {
  return validateManifest({
    schemaVersion: 1, platform, arch: 'x64', version, channel: version.includes('-beta.') ? 'dev' : 'main',
    commit, sha256: sha256(archive), size: archive.length, asset: releaseFiles(platform).asset,
    components: ['desktop', 'cli'], notes, compatibility,
  }, platform);
}

export function buildPackage(root: string, version: string, commit: string, notes = 'Windows 桌面与 CLI 更新', tracked = false) {
  return build('win32', root, version, commit, notes, tracked);
}

export function buildLinuxPackage(root: string, version: string, commit: string, notes = 'Ubuntu 桌面与 CLI 更新', tracked = false) {
  return build('linux', root, version, commit, notes, tracked);
}

async function build(platform: Platform, root: string, version: string, commit: string, notes: string, tracked: boolean) {
  if (!commitPattern.test(commit)) throw new Error('Invalid commit');
  const checkout = tracked ? listTracked(root, commit, platform) : undefined;
  const files = (checkout?.paths ?? await listLocal(root, platform)).sort();
  const archive = await zip(root, files);
  const manifest = manifestFor(archive, version, commit, notes, undefined, platform);
  if (!checkout || checkout.declared) {
    const path = join(root, declarationFile(platform));
    const stat = await lstat(path).catch(error => {
      if (tracked || error.code !== 'ENOENT') throw error;
    });
    if (stat) {
      if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid compatibility file');
      const compatibility = compatibilityFor(await readFile(path), manifest.sha256, platform);
      if (compatibility) manifest.compatibility = compatibility;
    }
  }
  return { archive, manifest, files };
}
