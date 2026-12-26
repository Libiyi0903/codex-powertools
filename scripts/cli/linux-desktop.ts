import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { posix } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { linuxNativeHeader } from './accounts.ts';
import { linuxLocalPath } from './linux-paths.ts';
import { problem, ready } from './output.ts';

const bin = '/usr/bin/chatgpt';
const launcher = '/usr/lib/chatgpt/codex-launcher';
const client = '/usr/lib/chatgpt/ChatGPT';
const bundled = '/usr/lib/chatgpt/resources/codex';
const menu = '/usr/share/applications/chatgpt.desktop';
const files = [bin, launcher, client, bundled, menu];
const dpkg = '/usr/bin/dpkg-query';
// Exact launcher and menu contents from the tested 26.1218.51550 package.
// Other builds can still report their version and independent observations.
const launcherHash = '8f983245c6c07070e2cdc480be50ec239e0f18ee36069126649d0692595c86ad';
const menuHash = 'd65745ebbccb71dcdca03b15c7642d0ca1a07eb75f0b049271cd6dda8272cbc2';

type Probe = {
  registration?(): Registration;
  query(args: string[]): Promise<string>;
  read(path: string): Buffer;
  link(path: string): string;
};

type Registration = 'installed' | 'not-installed' | 'unknown';

function readMenu(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (linuxLocalPath(path) !== path) throw new Error('Non-local entry');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1 || st.mode & 0o022 ||
        st.size <= 0 || st.size > 16384) throw new Error('Invalid entry');
    const raw = Buffer.alloc(st.size);
    if (readSync(fd, raw, 0, st.size, 0) !== raw.length) throw new Error('Short read');
    return raw;
  } finally { closeSync(fd); }
}

// Match both the user menu and the installer's private receipt. Never run Exec,
// expose a local path, or report a mounted page from file evidence.
export function desktopRegistration(data = process.env.XDG_DATA_HOME || posix.join(homedir(), '.local/share'),
    read = readMenu): Registration {
  try {
    if (!posix.isAbsolute(data) || data.split('/').includes('..')) return 'unknown';
    const path = posix.join(data, 'applications/chatgpt.desktop');
    const user = read(path);
    if (!user) return 'not-installed';
    const release = /\nX-Codex-Powertools-Release=([a-f0-9]{64})\n$/.exec(user.toString())?.[1];
    if (!release) return 'unknown';
    const root = posix.join(data, 'codex-powertools-desktop/releases', release);
    if (!user.includes('\nExec=/usr/bin/python3 -I -B "' + root + '/scripts/launchers/linux-daily.py" --node "')) return 'unknown';
    const receipt = read(posix.join(root, '.chatgpt.desktop'));
    return receipt && user.equals(receipt) ? 'installed' : 'unknown';
  } catch { return 'unknown'; }
}

function systemPath(path: string) {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== 0 || info.mode & 0o022) throw new Error();
    if (dir === '/') break;
  }
  const file = lstatSync(path);
  if (file.uid !== 0) throw new Error();
  if (path === bin) {
    if (!file.isSymbolicLink() || linuxLocalPath(posix.dirname(bin)) !== posix.dirname(bin)) throw new Error();
  } else {
    if (!file.isFile() || file.mode & 0o6022 || linuxLocalPath(path) !== path) throw new Error();
    if (path !== menu) accessSync(path, constants.X_OK);
  }
  return file;
}

// No PATH lookup, package hooks, shell evaluation or invocation of the desktop or its CLI.
const system: Probe = {
  registration: () => desktopRegistration(),
  async query(args) {
    if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error();
    systemPath(dpkg);
    const { stdout, stderr } = await promisify(execFile)(dpkg, args, {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, shell: false,
      timeout: 4000, maxBuffer: 16 * 1024, encoding: 'utf8',
    });
    if (stderr.trim()) throw new Error();
    return stdout;
  },
  link(path) {
    systemPath(path);
    return readlinkSync(path);
  },
  read(path) {
    const file = systemPath(path);
    const size = path === client || path === bundled ? 20 : file.size;
    if (size > 16 * 1024 || size < 1) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (info.dev !== file.dev || info.ino !== file.ino || info.size !== file.size) throw new Error();
      const bytes = Buffer.alloc(size);
      if (readSync(fd, bytes, 0, size, 0) !== size) throw new Error();
      return bytes;
    } finally { closeSync(fd); }
  },
};

function check(read: () => boolean) {
  try { return read(); } catch { return false; }
}

export async function linuxDesktopStatus(probe: Probe = system) {
  const unavailable = () => problem('desktop', '无法核实 ChatGPT 的 amd64 安装包和入口归属。未启动客户端。');
  try {
    const record = await probe.query(['-W', '-f=${Status} ${Architecture} ${Version}\\n', 'chatgpt']);
    const version = /^install ok installed amd64 (\d{1,8}(?:\.\d{1,8}){2,4}(?:-\d{1,6})?)\n?$/.exec(record)?.[1];
    if (!version) return unavailable();
    const owners = (await probe.query(['-S', ...files])).replace(/\n$/, '').split('\n');
    if (owners.length !== files.length || !files.every(path =>
      owners.includes('chatgpt: ' + path) || owners.includes('chatgpt:amd64: ' + path))) return unavailable();

    const digest = (path: string) => createHash('sha256').update(probe.read(path)).digest('hex');
    const data = {
      phase: probe.registration?.() ?? 'not-installed', clientVersion: version,
      launcherMatched: check(() => probe.link(bin) === '../lib/chatgpt/codex-launcher' && digest(launcher) === launcherHash),
      menuMatched: check(() => digest(menu) === menuHash),
      nativeClient: check(() => linuxNativeHeader(probe.read(client))),
      bundledCli: check(() => linuxNativeHeader(probe.read(bundled))),
      instances: null, privatePipe: null, assistantRunning: null, bound: null, quotaOnly: null,
      followRunning: null, contextVisible: null, speedVisible: null, release: null,
    };
    const state = (verified: boolean) => verified ? '已核对' : '未确认';
    return ready('desktop', data, [
      '官方桌面包  ChatGPT ' + version + ' · amd64',
      '系统入口  启动器 ' + state(data.launcherMatched) + '  菜单文件 ' + state(data.menuMatched),
      '程序格式  桌面 ' + state(data.nativeClient) + '  随包 CLI ' + state(data.bundledCli),
      '原图标挂载入口  ' + ({ installed: '已登记', 'not-installed': '未登记', unknown: '未确认' })[data.phase],
    ], '菜单登记只反映启动配置。当前窗口的实际挂载和会话绑定需单独核对。');
  } catch { return unavailable(); }
}
