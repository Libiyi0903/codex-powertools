import { crc32 } from 'node:zlib';
import { mkdir, writeFile, lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256, type Manifest, type Platform, validateManifest } from './feed.ts';

// Accept only the deterministic, regular-file, store-only ZIP emitted by our packer.
// Interpret the directory and local records independently. Never pass a file
// name supplied by an archive to a shell or allow junctions in a destination.
const allowed = /^(?:src\/(?:adapters|backend|bootstrap|contracts|frontend)\/.+\.(?:ts|css|html)|scripts\/.+\.(?:ts|ps1|cmd|json|mjs|cs)|package(?:-lock)?\.json|LICENSE|codex-pt\.cmd|install\.ps1|README\.md)$/i;
const ubuntu = /^(?:src\/(?:adapters|backend|bootstrap|contracts|frontend)\/.+\.(?:ts|css|html)|scripts\/.+\.ts|scripts\/installer\/(?:ubuntu-source|ubuntu-runtime|linux-desktop)\.py|scripts\/launchers\/linux-daily\.py|package\.json|LICENSE|install\.sh)$/;
const invalid = () => new Error('发行包目录结构或文件损坏');
export function unpack(bytes: Buffer, info: Manifest, platform: Platform = 'win32') {
  const m = validateManifest(info,platform);
  const pathsAllowed = platform === 'linux' ? ubuntu : allowed;
  if (bytes.length !== m.size || sha256(bytes)!==m.sha256 || bytes.length < 22) throw invalid();
  const u16 = (offset: number) => bytes.readUInt16LE(offset);
  const u32 = (offset: number) => bytes.readUInt32LE(offset);
  const end = bytes.length-22;
  const total = u16(end+10), index = u32(end+16);
  if (u32(end)!==0x06054b50 || u32(end+4) || total!==u16(end+8) || !total || total>4096 ||
      index+u32(end+12)!==end || u16(end+20)!==0) throw invalid();
  const files = new Map<string, Buffer>(), paths = new Set<string>();
  let p = index, local = 0;
  for (let i=0;i<total;i++) {
    if (p+46>end || u32(p)!==0x02014b50 || u32(p+8)!==0 || u32(p+30)!==0 || u16(p+34) ||
        u32(p+42)!==local || local+30>index || u32(local)!==0x04034b50 || u32(local+6)!==0 || u16(local+28)) throw invalid();
    const n = u16(p+28), size = u32(p+20);
    const start = local+30+n;
    if (!n || n>196 || p+46+n>end || start+size>index || u16(local+26)!==n ||
        size!==u32(p+24) || size!==u32(local+18) || size!==u32(local+22) ||
        !bytes.subarray(p+46,p+46+n).equals(bytes.subarray(local+30,start))) throw invalid();
    const name=bytes.toString('latin1',p+46,p+46+n);
    if (!pathsAllowed.test(name) || paths.has(name.toLowerCase()) ||
        name.split('/').some(s=>!/^[a-z0-9_-][a-z0-9._-]*$/i.test(s) || s.endsWith('.') ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) throw invalid();
    const body = bytes.subarray(start,start+size);
    if (crc32(body)!==u32(p+16) || u32(p+16)!==u32(local+14)) throw invalid();
    files.set(name,body); paths.add(name.toLowerCase());
    local=start+size; p+=46+n;
  }
  if (p!==end || local!==index) throw invalid();
  const required = platform === 'linux' ? ['install.sh','scripts/installer/ubuntu-source.py',
    'scripts/installer/ubuntu-runtime.py','scripts/installer/linux-desktop.py','scripts/installer/linux-cli.ts',
    'scripts/launchers/linux-daily.py','scripts/launchers/linux-session.ts',
    'scripts/desktop-pipe.ts','scripts/worker-supervisor.ts'] :
    ['scripts/desktop-plugin-host.ts','scripts/control-desktop-plugin.ps1','codex-pt.cmd'];
  for (const key of ['package.json','scripts/codex-pt.ts','src/bootstrap/desktop-plugin-worker.ts',...required]) {
    if (!files.has(key)) throw invalid();
  }
  return files;
}

export async function extractFresh(folder: string, files: Map<string,Buffer>) {
  await mkdir(folder);
  for (const [name,data] of files) {
    const target = join(folder,name);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,data,{flag:'wx'});
  }
}

export function inventory(files: Map<string,Buffer>) {
  return Object.fromEntries([...files].map(([name,body])=>[name,sha256(body)]));
}
export async function verifyFiles(folder:string, files:Record<string,string>, platform: Platform = 'win32') {
  if (!(await lstat(folder)).isDirectory()) throw invalid();
  const dirs = new Set<string>();
  for (const [name,hash] of Object.entries(files)) {
    if (!(platform === 'linux' ? ubuntu : allowed).test(name) ||
        name.split('/').some(s=>!/^[a-z0-9_-][a-z0-9._-]*$/i.test(s))) throw invalid();
    const parts=name.split('/');
    let parent=folder;
    for (const dir of parts.slice(0,-1)) {
      parent=join(parent,dir);
      if (!dirs.has(parent) && !(await lstat(parent)).isDirectory()) throw invalid();
      dirs.add(parent);
    }
    const target=join(folder,name);
    if (!(await lstat(target)).isFile() || sha256(await readFile(target))!==hash) throw invalid();
  }
}
