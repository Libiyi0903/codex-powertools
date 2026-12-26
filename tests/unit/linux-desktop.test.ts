import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopRegistration, linuxDesktopStatus } from '../../scripts/cli/linux-desktop.ts';

const command = '/usr/bin/chatgpt';
const launcher = '/usr/lib/chatgpt/codex-launcher';
const client = '/usr/lib/chatgpt/ChatGPT';
const bundled = '/usr/lib/chatgpt/resources/codex';
const menu = '/usr/share/applications/chatgpt.desktop';
const paths = [command, launcher, client, bundled, menu];
const installed = 'install ok installed amd64 26.1218.51550\n';
const script = '#!/bin/sh\nexec "$(dirname "$(readlink -f "$0")")/ChatGPT" "$@"\n';
const elf = Buffer.from('7f454c4602010100000000000000000003003e00', 'hex');
// Static desktop metadata from the Robot 26.1218.51550 amd64 package.
const entry = [
  '[Desktop Entry]', 'Name=ChatGPT', 'Comment=ChatGPT by OpenAI', 'GenericName=AI assistant',
  'Exec=chatgpt %U', 'Icon=chatgpt', 'Type=Application', 'StartupNotify=true', 'Categories=Utility;Development;',
  'MimeType=x-scheme-handler/codex;x-scheme-handler/http;x-scheme-handler/https;text/csv;' +
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document;' +
    'application/vnd.openxmlformats-officedocument.presentationml.presentation;text/tab-separated-values;' +
    'application/vnd.ms-excel;application/vnd.ms-excel.sheet.macroEnabled.12;' +
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;', '', '',
].join('\n');

type Probe = NonNullable<Parameters<typeof linuxDesktopStatus>[0]>;
function probe(owner = 'chatgpt'): Probe {
  return {
    async query(args) {
      if (args[0] === '-W') {
        assert.equal(args.at(-1), 'chatgpt');
        return installed;
      }
      assert.equal(args[0], '-S');
      assert.deepEqual(args.slice(1).sort(), [...paths].sort());
      return args.slice(1).map(path => owner + ': ' + path + '\n').join('');
    },
    link(path) {
      assert.equal(path, command);
      return '../lib/chatgpt/codex-launcher';
    },
    read(path) {
      if (path === launcher) return Buffer.from(script);
      if (path === menu) return Buffer.from(entry);
      assert.ok(path === client || path === bundled);
      return Buffer.from(elf);
    },
  };
}

const flags = { launcherMatched: true, menuMatched: true, nativeClient: true, bundledCli: true };
async function partial(input: Probe, failed?: keyof typeof flags) {
  const result = await linuxDesktopStatus(input);
  assert.equal(result.source, 'desktop');
  assert.equal(result.state, 'partial');
  assert.ok(result.data);
  const data = result.data as Record<string, unknown>;
  assert.equal(data.phase, 'not-installed');
  assert.equal(data.clientVersion, '26.1218.51550');
  for (const field of Object.keys(flags)) assert.equal(data[field], field !== failed, field);
  for (const field of ['bound', 'contextVisible', 'privatePipe']) assert.equal(data[field], null, field);
  assert.doesNotMatch(JSON.stringify(result), /private-canary|\/usr\/|\u001b/);
}

test('Linux package evidence does not imply a mounted or connected desktop', async () => {
  assert.equal(Buffer.byteLength(entry), 575);
  await partial(probe());
  await partial(probe('chatgpt:amd64'));
});

test('the daily menu must match its private receipt, without implying a live attachment', async () => {
  const data = '/home/test/.local/share';
  const release = 'b'.repeat(64);
  const root = data + '/codex-powertools-desktop/releases/' + release;
  const raw = Buffer.from(entry.replace('Exec=chatgpt %U',
    'Exec=/usr/bin/python3 -I -B "' + root + '/scripts/launchers/linux-daily.py" --node "/usr/bin/node" -- %U') +
    'X-Codex-Powertools-Release=' + release + '\n');
  const read = (path: string) => path === data + '/applications/chatgpt.desktop' ||
    path === root + '/.chatgpt.desktop' ? raw : undefined;
  const registration = () => desktopRegistration(data, read);
  assert.equal(registration(), 'installed');
  assert.equal(desktopRegistration(data, () => undefined), 'not-installed');
  assert.equal(desktopRegistration(data, () => Buffer.from(entry)), 'unknown');
  assert.equal(desktopRegistration(data, path => path.includes('/applications/') ? raw : Buffer.from(entry)), 'unknown');
  assert.equal(desktopRegistration('/home/other', () => raw), 'unknown');
  const result = await linuxDesktopStatus({ ...probe(), registration });
  assert.equal(result.state, 'partial');
  assert.equal((result.data as Record<string, unknown>).phase, 'installed');
  assert.equal((result.data as Record<string, unknown>).privatePipe, null);
  assert.doesNotMatch(JSON.stringify(result), /\/home\/test/);
});

test('Linux desktop rejects ambiguous ownership, architecture and version before inspecting files', async () => {
  const base = probe();
  const owners = paths.map(path => 'chatgpt: ' + path + '\n').join('');
  for (const [status, files] of [
    [installed.replace('amd64', 'arm64'), owners],
    [installed.replace('26.1218.51550', '26.1218.51550 --private-canary'), owners],
    [installed + installed, owners],
    [installed, owners.replace('chatgpt: ', 'private-canary: ')],
    [installed, owners + 'chatgpt: ' + command + '\n'],
    [installed, owners.replace(menu, client)],
    [installed, owners.replace('chatgpt: ' + menu + '\n', '')],
    [installed, owners.replace(command, command + ' --private-canary')],
  ] as const) {
    const inspected: string[] = [];
    const result = await linuxDesktopStatus({
      query: async args => args[0] === '-W' ? status : files,
      read(path) { inspected.push(path); return base.read(path); },
      link(path) { inspected.push(path); return base.link(path); },
    });
    assert.equal(result.state, 'unavailable');
    assert.equal(result.data, null);
    assert.deepEqual(inspected, []);
    assert.doesNotMatch(JSON.stringify(result), /private-canary|\/usr\//);
  }
});

test('Linux desktop keeps launch arguments, shell wrappers and foreign ELF headers out of trusted results', async () => {
  const base = probe();
  await partial({ ...base, link: () => '/tmp/private-canary' }, 'launcherMatched');
  const arm = Buffer.from(elf);
  arm.writeUInt16LE(183, 18);
  for (const [path, replacement, field] of [
    [menu, Buffer.from(entry.replace('Exec=chatgpt %U', 'Exec=chatgpt --private-canary %U')), 'menuMatched'],
    [menu, Buffer.from(entry + 'Exec=private-canary\n'), 'menuMatched'],
    [menu, Buffer.from(entry + 'DBusActivatable=true\n'), 'menuMatched'],
    [launcher, Buffer.from(script.replace('"$@"', '--private-canary "$@"')), 'launcherMatched'],
    [client, arm, 'nativeClient'],
    [bundled, elf.subarray(0, 15), 'bundledCli'],
  ] as const) {
    await partial({ ...base, read: p => p === path ? replacement : base.read(p) }, field);
  }
});

test('Linux desktop isolates file errors and never publishes raw probe failures', async () => {
  const base = probe();
  const fail = (): never => { throw new Error('/home/private-canary/\x1b[31m'); };
  const result = await linuxDesktopStatus({ ...base, query: fail });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.data, null);
  assert.doesNotMatch(JSON.stringify(result), /private-canary/);
  await partial({ ...base, link: fail }, 'launcherMatched');
  for (const [path, field] of [
    [menu, 'menuMatched'], [launcher, 'launcherMatched'], [client, 'nativeClient'], [bundled, 'bundledCli'],
  ] as const) {
    await partial({ ...base, read: p => p === path ? fail() : base.read(p) }, field);
  }
});
