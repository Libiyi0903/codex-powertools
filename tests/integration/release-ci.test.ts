import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extractFresh, unpack } from '../../scripts/installer/archive.ts';
import { buildPackage, buildLinuxPackage, compatibilityFile, linuxCompatibilityFile, digest, metadata, asset } from '../../scripts/release/package.ts';
import { plan, publish } from '../../scripts/release/workflow.ts';
import type { Github, Release } from '../../scripts/release/github.ts';

const base = '1'.repeat(40), chosen = '2'.repeat(40), later = '3'.repeat(40);
const dev = { sha: chosen, run: '7' }, beta = 'v0.5.1-beta.7';
const manual = { sha: base, run: '9', stable: '0.5.1', beta };
const payload = { win32: Buffer.from('verified package'), linux: Buffer.from('verified Linux package') };
const tested = { commit: chosen, sha256: digest(payload.win32), linuxSha256: digest(payload.linux) };
const linuxZip = 'powertools-linux-x64.zip', linuxMeta = 'powertools-linux-x64.json';
const supported = { codexMin: '1.2.9.0', codexMax: '1.2.11.0', hostProtocolMin: 1, hostProtocolMax: 2, hotUpdate: true };

test('the runtime ZIP boots the actual CLI without node_modules or a local checkout', async t => {
  const work = await mkdtemp(join(tmpdir(), 'powertools-package-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const target = join(work, 'windows');
  const { archive, manifest } = await buildPackage(process.cwd(), beta.slice(1), chosen);
  const files = unpack(archive, manifest);
  for (const file of ['install.ps1', 'scripts/installer/setup.ts', 'scripts/statusline/index.ts',
    'scripts/desktop-guardian.ts', 'scripts/desktop-faults.ts', 'scripts/desktop-service.ts',
    'scripts/cli/index.ts', 'scripts/DesktopQuit.cs', 'src/frontend/shell/dashboard-shell.css']) assert(files.has(file), file);
  assert(!Array.from(files.keys()).some(file => /(?:\.runtime|scripts\/(?:release|diagnostics)|tests|node_modules)\//.test(file)));
  await extractFresh(target, files);
  const options = { cwd: target, encoding: 'utf8', windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_HOME: work, USERPROFILE: work, HOME: work } } as const;
  assert.match(execFileSync(process.execPath, ['scripts/codex-pt.ts', '--help'], options), /codex-pt doctor/);
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "await import('./scripts/statusline/index.ts');await import('./scripts/cli/index.ts');" +
    "await import('./scripts/installer/setup.ts');await import('./scripts/desktop-service.ts')"],
  options);
});

test('Windows ZIP round-trips through the real installer, including clean source and exclusions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'powertools-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keep = ['LICENSE', 'package.json', 'codex-pt.cmd', 'install.ps1', 'scripts/installer/feed.ts',
    'scripts/codex-pt.ts', 'scripts/control-desktop-plugin.ps1', 'scripts/desktop-plugin-host.ts',
    'src/bootstrap/desktop-plugin-worker.ts', 'src/frontend/metrics/metrics-panel.css',
    'scripts/DesktopQuit.cs', 'scripts/launchers/Start-DesktopPlugin.cmd', 'scripts/legacy-desktop.json',
    'scripts/cli/linux-paths.ts'];
  const omit = ['scripts/credentials.json', 'scripts/diagnostics/probe.ts', 'scripts/release/dispatch.ts',
    'scripts/ubuntu-watch.ts', 'scripts/ubuntu-feed.ts', 'scripts/launchers/linux-updates.ts',
    'scripts/installer/linux-cli.ts', 'scripts/cli/linux-desktop.ts', 'install.sh',
    'scripts/installer/ubuntu-source.py', 'scripts/installer/ubuntu-runtime.py',
    'scripts/installer/linux-desktop.py', 'scripts/launchers/linux-daily.py',
    '.runtime/watch.enabled', 'src/resource/previews/panel.html', 'tests/fixtures/secret.ts', 'node_modules/tool.ts'];
  for (const name of [...keep, ...omit]) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '文件 ' + name);
  }
  const a = await buildPackage(root, beta.slice(1), chosen);
  const b = await buildPackage(root, '0.5.1', chosen);
  assert.deepEqual(a.files, keep.sort());
  assert.deepEqual(a.archive, b.archive);
  const files = unpack(a.archive, a.manifest);
  assert.deepEqual([...files.keys()], a.files);
  assert.equal(files.get('scripts/codex-pt.ts')?.toString(), '文件 scripts/codex-pt.ts');
  assert.throws(() => unpack(Buffer.concat([b.archive, Buffer.from([1])]), b.manifest));
  assert.equal(b.manifest.channel, 'main');
  assert.equal(a.manifest.channel, 'dev');
  assert.equal(a.manifest.compatibility, undefined);
  const declaration = join(root, compatibilityFile);
  await writeFile(declaration, JSON.stringify({ sha256: a.manifest.sha256, compatibility: supported }));
  const reviewed = await buildPackage(root, beta.slice(1), chosen);
  assert.deepEqual(reviewed.manifest.compatibility, supported);
  assert.deepEqual(reviewed.archive, a.archive);
  await writeFile(join(root, 'LICENSE'), 'different package');
  assert.equal((await buildPackage(root, beta.slice(1), chosen)).manifest.compatibility, undefined);
  await writeFile(declaration, JSON.stringify({ sha256: a.manifest.sha256, compatibility: {} }));
  await assert.rejects(buildPackage(root, beta.slice(1), chosen), /Invalid Windows compatibility/);
});

test('Ubuntu package includes standalone installer and worker, excludes paired state and Windows launchers', async t => {
  const work = await mkdtemp(join(tmpdir(), 'powertools-linux-package-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const target = join(work, 'unpacked');
  const built = await buildLinuxPackage(process.cwd(), beta.slice(1), chosen);
  const stable = await buildLinuxPackage(process.cwd(), '0.5.1', chosen);
  assert.deepEqual(built.archive, stable.archive);
  assert.equal(built.manifest.platform, 'linux');
  assert.equal(built.manifest.asset, linuxZip);
  assert.equal(built.manifest.channel, 'dev');
  assert.equal(stable.manifest.channel, 'main');
  assert.throws(() => unpack(built.archive, built.manifest));
  const files = unpack(built.archive, built.manifest, 'linux');
  assert.deepEqual([...files.keys()], built.files);
  for (const name of ['install.sh', 'scripts/installer/ubuntu-source.py', 'scripts/installer/ubuntu-runtime.py',
    'scripts/installer/linux-desktop.py', 'scripts/installer/linux-cli.ts', 'scripts/cli/linux-desktop.ts',
    'scripts/launchers/linux-daily.py', 'scripts/launchers/linux-session.ts', 'scripts/launchers/linux-maintenance.ts',
    'src/bootstrap/desktop-plugin-worker.ts'])
    assert(files.has(name), name);
  assert(!built.files.some(file => /\.(?:cmd|cs|ps1)$|(?:\.runtime|scripts\/(?:release|diagnostics)|tests|node_modules)\//.test(file)));
  assert(!built.files.includes('scripts/ubuntu-feed.ts'));
  assert(!built.files.includes('scripts/ubuntu-watch.ts'));
  assert(!files.get('install.sh')!.includes(13));
  assert(!Object.hasOwn(JSON.parse(files.get('package.json')!.toString()), 'powertoolsUbuntu'));
  await extractFresh(target, files);
  await mkdir(join(target, 'scripts/release'));
  await writeFile(join(target, compatibilityFile), JSON.stringify({ sha256: built.manifest.sha256, compatibility: supported }));
  assert.equal((await buildLinuxPackage(target, beta.slice(1), chosen)).manifest.compatibility, undefined);
  await writeFile(join(target, linuxCompatibilityFile), JSON.stringify({ sha256: built.manifest.sha256, compatibility: supported }));
  const reviewed = await buildLinuxPackage(target, beta.slice(1), chosen);
  assert.deepEqual(reviewed.archive, built.archive);
  assert.deepEqual(reviewed.manifest.compatibility, supported);
  const options = { cwd: target, encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, CODEX_HOME: work, USERPROFILE: work, HOME: work } } as const;
  assert.match(execFileSync(process.execPath, ['scripts/codex-pt.ts', '--help'], options), /codex-pt doctor/);
  execFileSync(process.execPath, ['--input-type=module', '-e',
    "await import('./scripts/launchers/linux-session.ts');await import('./scripts/installer/linux-cli.ts');" +
    "await import('./scripts/installer/setup.ts');await import('./scripts/cli/index.ts')"], options);
  if (process.platform === 'linux' && process.getuid!() !== 0) {
    assert.match(execFileSync('/bin/sh', ['./install.sh', '--desktop', '--help'], options), /--update/);
    // Run exactly the receiver subset installed by ubuntu-source.py with a synthetic, empty desktop.
    execFileSync('/usr/bin/python3', ['-I', '-B', '-c', [
      'import runpy, sys, tempfile, pathlib',
      'lib = runpy.run_path("scripts/installer/ubuntu-source.py")',
      'source = pathlib.Path.cwd()',
      'with tempfile.TemporaryDirectory() as d:',
      '    root = pathlib.Path(d)',
      '    for name, data in lib["RUNTIME"]["files"](source):',
      '        file = root / "runtime" / name',
      '        file.parent.mkdir(parents=True, exist_ok=True)',
      '        file.write_bytes(data)',
      '    lib["check_modules"](sys.argv[1], root)',
    ].join('\n'), process.execPath], options);
  }
});

// No network, credentials, desktop, repository writes or actual GitHub workflow runs.
function simulatedGithub(declaration?: object, linuxDeclaration?: object) {
  const refs = new Map([['heads/main', base], ['heads/dev', chosen]]);
  const releases: Release[] = [];
  const blobs = new Map<number, Buffer>();
  const state = { diverged: false, successful: true, failAfterAdvance: false, workflowDiff: false, writes: 0 };
  function locate(tag: string) {
    const found = releases.find(r => r.tag_name === tag);
    assert(found);
    return found;
  }
  const api: Github = {
    async get<T>(path: string): Promise<T> {
      if (path.startsWith('/releases?')) return structuredClone(releases) as T;
      if (path.startsWith('/git/matching-refs/')) return [] as T;
      if (path.startsWith('/git/ref/')) return { object: { type: 'commit', sha: refs.get(path.slice(9)) } } as T;
      if (path.startsWith('/contents/.github/workflows?ref=')) {
        return [{ name: 'windows-release.yml', sha: path.endsWith('main') && state.workflowDiff ? later : base }] as T;
      }
      if (path === '/contents/scripts/release?ref=' + chosen)
        return [declaration && { path: compatibilityFile, type: 'file' },
          linuxDeclaration && { path: linuxCompatibilityFile, type: 'file' }].filter(Boolean) as T;
      if (path === '/contents/' + compatibilityFile + '?ref=' + chosen && declaration)
        return { encoding: 'base64', content: Buffer.from(JSON.stringify(declaration)).toString('base64') } as T;
      if (path === '/contents/' + linuxCompatibilityFile + '?ref=' + chosen && linuxDeclaration)
        return { encoding: 'base64', content: Buffer.from(JSON.stringify(linuxDeclaration)).toString('base64') } as T;
      if (path.startsWith('/compare/')) return { status: state.diverged ? 'diverged' : 'ahead' } as T;
      if (path.startsWith('/releases/tags/')) return structuredClone(locate(path.slice(15))) as T;
      if (path.startsWith('/actions/workflows/windows-release.yml/runs?event=push&head_sha=' + chosen)) {
        return { workflow_runs: [{
          run_number: 7, event: 'push', head_sha: chosen, conclusion: state.successful ? 'success' : 'failure',
          head_branch: 'dev',
        }] } as T;
      }
      throw new Error('Unexpected GET ' + path);
    },
    async post<T>(path: string, data: object, method = 'POST'): Promise<T> {
      ++state.writes;
      if (path === '/releases') {
        assert.equal(method, 'POST');
        const draft: Release = { id: releases.length + 1, assets: [], ...data as Omit<Release, 'id'|'assets'> };
        assert.equal(draft.draft, true);
        releases.push(draft);
        return structuredClone(draft) as T;
      }
      assert.equal(method, 'PATCH');
      if (path === '/git/refs/heads/main') {
        assert.deepEqual(data, { sha: chosen, force: false });
        refs.set('heads/main', chosen);
        return {} as T;
      }
      const release = releases.find(r => path === '/releases/' + r.id);
      assert(release && release.draft && release.assets.length === 4);
      if (state.failAfterAdvance) throw new Error('Simulated publication error');
      if (!release.prerelease) assert.equal(refs.get('heads/main'), chosen);
      refs.set('tags/' + release.tag_name, release.target_commitish);
      Object.assign(release, data);
      return structuredClone(release) as T;
    },
    async upload(id, name, bytes) {
      ++state.writes;
      const draft = releases.find(r => r.id === id);
      assert(draft && draft.draft && !draft.assets.some(a => a.name === name));
      const remote = { id: blobs.size + 1, name, state: 'uploaded', size: bytes.length };
      blobs.set(remote.id, Buffer.from(bytes));
      draft.assets.push(remote);
      return remote;
    },
    async download(item) {
      const data = blobs.get(item.id);
      assert(data);
      return data;
    },
  };
  const promote = () => publish(api, manual, tested, payload, '0.5.0', 'release');
  const push = () => publish(api, dev, tested, payload, '0.5.0', 'release');
  const bytes = (tag: string, file: string) => blobs.get(locate(tag).assets.find(a => a.name === file)!.id)!;
  return { api, refs, state, releases, locate, promote, push, bytes };
}

test('only the tested Beta is promoted even when dev progresses, retries never create duplicates', async () => {
  const { api, refs, push, promote, state, releases, bytes } = simulatedGithub();
  assert.deepEqual(await plan(api, dev), { commit: chosen, sha256: '', linuxSha256: '' });
  assert.equal(await push(), beta);
  const count = state.writes;
  assert.equal(await push(), beta);
  assert.equal(state.writes, count);
  refs.set('heads/dev', later);
  assert.deepEqual(await plan(api, manual), tested);
  assert.equal(await promote(), 'v0.5.1');
  assert.equal(refs.get('heads/main'), chosen);
  assert.deepEqual(bytes('v0.5.1', asset), bytes(beta, asset));
  assert.deepEqual(bytes('v0.5.1', linuxZip), bytes(beta, linuxZip));
  assert.equal(JSON.parse(bytes('v0.5.1', linuxMeta).toString()).channel, 'main');
  assert.equal(JSON.parse(bytes('v0.5.1', metadata).toString()).channel, 'main');
  const before = state.writes;
  assert.equal(await promote(), 'v0.5.1');
  assert.equal(state.writes, before);
  assert.equal(releases.length, 2);
});

test('tampered digest, moved tag, missing success and non-fast-forward all block publication', async () => {
  const { api, refs, state, push, promote, bytes } = simulatedGithub();
  await push();
  const before = state.writes;
  state.successful = false;
  await assert.rejects(plan(api, manual), /successful dev run/);
  state.successful = true;
  refs.set('tags/' + beta, later);
  await assert.rejects(plan(api, manual), /does not match/);
  refs.set('tags/' + beta, chosen);
  state.diverged = true;
  await assert.rejects(promote(), /Non-linear/);
  state.diverged = false;
  bytes(beta, asset)[0] = 0;
  await assert.rejects(plan(api, manual), /digest mismatch/);
  await assert.rejects(publish(api, dev, tested, { ...payload, win32: Buffer.from('other') }, '0.5.0', 'release'), /payload changed/);
  assert.equal(state.writes, before);
  assert.equal(refs.get('heads/main'), base);
});

test('Ubuntu beta integrity and compatibility are verified independently before promotion or retry', async () => {
  const { api, push, promote, bytes, locate, state } = simulatedGithub(undefined,
    { sha256: tested.linuxSha256, compatibility: supported });
  await push();
  assert.deepEqual(JSON.parse(bytes(beta, linuxMeta).toString()).compatibility, supported);
  assert.equal(JSON.parse(bytes(beta, metadata).toString()).compatibility, undefined);
  const before = state.writes;
  await assert.rejects(publish(api, dev, tested, { ...payload, linux: payload.win32 }, '0.5.0', 'release'), /payload changed/);
  const file = bytes(beta, linuxZip);
  file[0] = 0;
  await assert.rejects(plan(api, manual), /digest mismatch/);
  payload.linux.copy(file);
  const original = locate(beta).assets;
  locate(beta).assets = original.filter(a => a.name !== linuxMeta);
  await assert.rejects(plan(api, manual), /Missing or duplicate/);
  locate(beta).assets = original;
  assert.equal(state.writes, before);
  await promote();
  assert.deepEqual(JSON.parse(bytes('v0.5.1', linuxMeta).toString()).compatibility, supported);
});

test('only the pinned Beta declaration can authorize hot updates of the same ZIP after promotion', async () => {
  const { api, refs, push, promote, bytes } = simulatedGithub({ sha256: tested.sha256, compatibility: supported });
  await push();
  refs.set('heads/dev', later);
  const betaInfo = bytes(beta, metadata);
  assert.deepEqual(JSON.parse(betaInfo.toString()).compatibility, supported);
  const original = Buffer.from(betaInfo);
  const altered = betaInfo.toString().replace('1.2.11.0', '1.2.99.0');
  betaInfo.write(altered);
  await assert.rejects(plan(api, manual), /metadata or digest mismatch/);
  const stripped = JSON.parse(original.toString());
  delete stripped.compatibility;
  betaInfo.fill(' ').write(JSON.stringify(stripped));
  await assert.rejects(plan(api, manual), /metadata or digest mismatch/);
  original.copy(betaInfo);
  assert.deepEqual(await plan(api, manual), tested);
  await promote();
  assert.deepEqual(JSON.parse(bytes('v0.5.1', metadata).toString()).compatibility, supported);
  assert.deepEqual(bytes('v0.5.1', asset), bytes(beta, asset));
  const stale = simulatedGithub({ sha256: digest(Buffer.from('different')), compatibility: supported });
  await stale.push();
  assert.equal(JSON.parse(stale.bytes(beta, metadata).toString()).compatibility, undefined);
});

test('a retry verifies the full published manifest, including the notes shown for user approval', async () => {
  const { push, bytes, state } = simulatedGithub({ sha256: tested.sha256, compatibility: supported });
  await push();
  const before = state.writes;
  const info = bytes(beta, metadata);
  info.write(info.toString().replace('"release"', '"changed"'));
  await assert.rejects(push(), /metadata or digest mismatch/);
  const linuxInfo = bytes(beta, linuxMeta);
  linuxInfo.write(linuxInfo.toString().replace('"release"', '"changed"'));
  await assert.rejects(push(), /Published .* differs/);
  assert.equal(state.writes, before);
});

test('dev cannot publish a changed workflow using the default Actions token', async () => {
  const { api, state } = simulatedGithub();
  state.workflowDiff = true;
  await assert.rejects(plan(api, dev), /synchronize workflow files/);
  assert.equal(state.writes, 0);
});

test('a partial release can resume only from its original commit and exact package', async () => {
  const { push, state, promote, locate, refs, releases } = simulatedGithub();
  await push();
  state.failAfterAdvance = true;
  await assert.rejects(promote(), /Simulated/);
  assert.equal(refs.get('heads/main'), chosen);
  assert.equal(locate('v0.5.1').draft, true);
  state.failAfterAdvance = false;
  await promote();
  assert.equal(locate('v0.5.1').draft, false);
  assert.equal(releases.length, 2);
});
