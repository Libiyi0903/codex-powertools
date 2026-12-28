import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { appendFile, readFile } from 'node:fs/promises';
import { github, type Github, type Release } from './github.ts';
import { buildLinuxPackage, buildPackage, commitPattern, declarationFile, compatibilityFor,
  digest, manifestFor, repository } from './package.ts';
import { compareVersions, isVersion, releaseFiles, type Manifest, type Platform } from '../installer/feed.ts';
import { unpack } from '../installer/archive.ts';

const workflow = 'windows-release.yml';
type Context = { sha: string; run: string; beta?: string; stable?: string };
type Ticket = { commit: string; sha256: string; linuxSha256: string };
type Archives = Record<Platform, Buffer>;
type Manifests = Record<Platform, Manifest>;
const platforms = ['win32', 'linux'] as const;

function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Error(reason);
}

export function promotion(beta: string, stable: string) {
  const version = stable.replace(/^v/, '');
  check(isVersion(version) && !version.includes('-') &&
    beta.startsWith('v' + version + '-beta.') && isVersion(beta.slice(1)),
    'Select an exact beta tag and the corresponding stable version');
  return { beta, stable: version };
}

export function context(env: NodeJS.ProcessEnv): Context {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha = '', GITHUB_REF: ref,
    GITHUB_RUN_NUMBER: run = '', GITHUB_EVENT_NAME: event } = env;
  check(repo === repository && commitPattern.test(sha) && /^[1-9]\d{0,8}$/.test(run), 'Invalid workflow identity');
  if (event === 'push' && ref === 'refs/heads/dev') return { sha, run };
  const authorized = env.RELEASE_PUBLISHER || repository.split('/')[0]!;
  check(event === 'workflow_dispatch' && ref === 'refs/heads/main' && env.CONFIRM === 'true' &&
    env.GITHUB_ACTOR?.toLowerCase() === authorized.toLowerCase() &&
    env.GITHUB_TRIGGERING_ACTOR?.toLowerCase() === authorized.toLowerCase(),
    'Manual promotion requires explicit acceptance from the designated publisher on main');
  return { sha, run, ...promotion(env.BETA_TAG ?? '', env.STABLE_VERSION ?? '') };
}

async function ref(api: Github, name: string) {
  const { object } = await api.get<{ object: { type: string; sha: string } }>('/git/ref/' + name);
  check(object.type === 'commit' && commitPattern.test(object.sha), 'Expected direct commit for ' + name);
  return object.sha;
}

async function ancestor(api: Github, old: string, next: string) {
  if (next === old) return;
  const comparison = await api.get<{ status: string }>('/compare/' + old + '...' + next);
  check(comparison.status === 'ahead', 'Non-linear history. Reconcile the branches and test a new beta first.');
}

// GitHub rejects release creation with the built-in GITHUB_TOKEN when the target
// introduces or modifies workflow files relative to the default branch.
async function checkWorkflows(api: Github, commit: string) {
  type Entry = { name: string; sha: string };
  const list = (revision: string) => api.get<Entry[]>('/contents/.github/workflows?ref=' + revision);
  const [main, candidate] = await Promise.all([list('main'), list(commit)]).catch(() => {
    throw new Error('Cannot read release workflows. Check main bootstrap and repository permissions in RELEASE.md');
  });
  const baseline = new Map(main.map(item => [item.name, item.sha]));
  check(baseline.has(workflow) && candidate.every(item => baseline.get(item.name) === item.sha),
    'Candidate changes GitHub workflows. Approve and synchronize workflow files on main first (RELEASE.md).');
}

async function allReleases(api: Github) {
  const out: Release[] = [];
  for (let page = 1; ; ++page) {
    const batch = await api.get<Release[]>('/releases?per_page=100&page=' + page);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

function latestStable(tags: string[]) {
  return tags.filter(version => isVersion(version) && !version.includes('-')).sort(compareVersions).at(-1);
}

// Every unique dev push gets a monotonic suffix. Retrying a commit reuses its original tag.
export function nextBeta(pkg: string, tags: string[], run: string) {
  check(isVersion(pkg) && !pkg.includes('-'), 'Invalid stable version');
  const latest = latestStable(tags);
  // An explicit version bump selects the next release. Otherwise keep the automatic patch sequence.
  const [major, minor, patch] = (latest ?? pkg).split('.');
  const target = latest && compareVersions(pkg, latest) > 0 ? pkg : [major, minor, Number(patch) + 1].join('.');
  const result = target + '-beta.' + run;
  check(isVersion(result), 'Invalid beta version or workflow run number');
  return result;
}

// Promotion runs on main. Resolve the declaration from the tested commit,
// never from main, the current dev head or editable release metadata.
async function expectedManifests(api: Github, archives: Archives, version: string, commit: string, notes: string) {
  const manifests = {
    win32: manifestFor(archives.win32, version, commit, notes),
    linux: manifestFor(archives.linux, version, commit, notes, undefined, 'linux'),
  };
  const entries = await api.get<{ path: string; type: string }[]>('/contents/scripts/release?ref=' + commit);
  check(Array.isArray(entries) && entries.length < 1000, 'Cannot verify compatibility declarations');
  for (const platform of platforms) {
    const compatibilityFile = declarationFile(platform);
    const declaration = entries.find(item => item.path === compatibilityFile);
    if (!declaration) continue;
    const manifest = manifests[platform];
    check(declaration.type === 'file', 'Invalid compatibility file');
    const file = await api.get<{ encoding: string; content: string }>('/contents/' + compatibilityFile + '?ref=' + commit);
    check(file.encoding === 'base64' && typeof file.content === 'string', 'Invalid compatibility file content');
    const compatibility = compatibilityFor(Buffer.from(file.content, 'base64'), manifest.sha256, platform);
    if (compatibility) manifest.compatibility = compatibility;
  }
  return manifests;
}

async function readAssets(api: Github, release: Release) {
  const find = (name: string) => {
    const matches = release.assets.filter(item => item.name === name);
    check(matches.length === 1 && matches[0], 'Missing or duplicate release asset: ' + name);
    return matches[0];
  };
  const read = async (platform: Platform) => {
    const { asset, manifestName } = releaseFiles(platform);
    const manifest = JSON.parse((await api.download(find(manifestName))).toString('utf8'));
    const archive = await api.download(find(asset));
    return { manifest, archive };
  };
  const [win32, linux] = await Promise.all([read('win32'), read('linux')]);
  const archives = { win32: win32.archive, linux: linux.archive };
  const notes = win32.manifest.notes;
  check(typeof notes === 'string', 'Release notes missing');
  const manifests = await expectedManifests(api, archives, release.tag_name.slice(1), release.target_commitish, notes);
  check(isDeepStrictEqual(win32.manifest, manifests.win32) && isDeepStrictEqual(linux.manifest, manifests.linux),
    'Release metadata or digest mismatch');
  return { archives, manifests };
}

type Run = { run_number: number; event: string; conclusion: string; head_sha: string; head_branch: string };
async function accepted(api: Github, ctx: Context) {
  const tag = ctx.beta!;
  const release = await api.get<Release>('/releases/tags/' + tag);
  const commit = await ref(api, 'tags/' + tag);
  check(!release.draft && release.prerelease && release.tag_name === tag && release.target_commitish === commit,
    'Selected beta does not match its tag');
  const number = Number(tag.split('.').at(-1));
  const { workflow_runs: runs } = await api.get<{ workflow_runs: Run[] }>(
    '/actions/workflows/' + workflow + '/runs?event=push&head_sha=' + commit + '&per_page=100');
  check(runs.some(run => run.event === 'push' && run.run_number === number && run.conclusion === 'success' &&
    run.head_branch === 'dev' && run.head_sha === commit), 'The selected beta has no matching successful dev run');
  await ancestor(api, commit, await ref(api, 'heads/dev'));
  return readAssets(api, release);
}

export async function plan(api: Github, ctx: Context): Promise<Ticket> {
  if (!ctx.beta) {
    check(await ref(api, 'heads/dev') === ctx.sha, 'This dev push has been superseded');
    await checkWorkflows(api, ctx.sha);
    return { commit: ctx.sha, sha256: '', linuxSha256: '' };
  }
  const { manifests } = await accepted(api, ctx);
  await ancestor(api, ctx.sha, manifests.win32.commit);
  return { commit: manifests.win32.commit, sha256: manifests.win32.sha256, linuxSha256: manifests.linux.sha256 };
}

async function verifyPublished(api: Github, tag: string, expected: Manifests, beta: boolean) {
  const current = await api.get<Release>('/releases/tags/' + tag);
  check(current.tag_name === tag && !current.draft && current.prerelease === beta &&
    current.target_commitish === expected.win32.commit && await ref(api, 'tags/' + tag) === expected.win32.commit,
    'Published release or tag changed');
  const { manifests } = await readAssets(api, current);
  check(isDeepStrictEqual(manifests, expected), 'Published manifest differs from tested files');
}

export async function publish(api: Github, ctx: Context, tested: Ticket, archives: Archives, pkg: string, notes: string) {
  const beta = !ctx.stable;
  const { commit, sha256, linuxSha256 } = tested;
  check(commitPattern.test(commit) && digest(archives.win32) === sha256 && digest(archives.linux) === linuxSha256,
    'Tested payload changed');
  const releases = await allReleases(api);
  const stableTags = releases.filter(r => !r.prerelease && !r.draft && r.tag_name.startsWith('v')).map(r => r.tag_name.slice(1));
  const prior = releases.find(r => r.prerelease && r.target_commitish === commit &&
    r.tag_name.startsWith('v') && isVersion(r.tag_name.slice(1)) && r.tag_name.includes('-beta.'));
  const version = ctx.stable ?? prior?.tag_name.slice(1) ?? nextBeta(pkg, stableTags, ctx.run);
  const tag = 'v' + version;
  const manifests = await expectedManifests(api, archives, version, commit, notes);
  check(!beta || ctx.sha === commit, 'Beta must match dev push');
  if (!beta) {
    check(ctx.beta && promotion(ctx.beta, version).stable === version, 'Missing accepted beta');
    check(await ref(api, 'tags/' + ctx.beta) === commit, 'Beta tag moved');
  }
  let existing = releases.find(r => r.tag_name === tag);
  if (existing) {
    check(existing.target_commitish === commit && existing.prerelease === beta, 'Version already claimed by another candidate');
    if (!existing.draft) {
      await verifyPublished(api, tag, manifests, beta);
      return tag;
    }
  }
  if (!beta) {
    const latest = latestStable(stableTags);
    check(!latest || compareVersions(version, latest) >= 0, 'Cannot publish an older stable version');
    const current = await ref(api, 'heads/main');
    check(current === ctx.sha || current === commit, 'main changed during approval');
    await ancestor(api, current, commit);
  } else {
    check(await ref(api, 'heads/dev') === commit, 'This dev push has been superseded');
  }

  // Stage both platforms before moving main. Never overwrite an asset, even on a retry.
  if (!existing) {
    const refs = await api.get<{ ref: string }[]>('/git/matching-refs/tags/' + tag);
    check(!refs.some(entry => entry.ref === 'refs/tags/' + tag), 'A tag already exists without a matching release');
    existing = await api.post<Release>('/releases', {
      tag_name: tag, name: 'Powertools ' + tag, target_commitish: commit, draft: true, prerelease: beta,
      body: notes + '\n\n' + (ctx.beta ? '已验收版本 ' + ctx.beta + '\n\n' : '') +
        'Commit ' + commit + '\n\nWindows SHA-256 ' + sha256 + '\n\nUbuntu SHA-256 ' + linuxSha256,
    });
  }
  check(existing.draft && existing.target_commitish === commit && existing.tag_name === tag, 'Draft changed');
  for (const platform of platforms) {
    const { asset, manifestName } = releaseFiles(platform);
    const metadata = Buffer.from(JSON.stringify(manifests[platform], null, 2) + '\n');
    for (const [name, data] of [[asset, archives[platform]], [manifestName, metadata]] as const) {
      const matches = existing.assets.filter(a => a.name === name);
      check(matches.length <= 1, 'Duplicate staged asset: ' + name);
      const remote = matches[0] ?? await api.upload(existing.id, name, data);
      check(data.equals(await api.download(remote)), 'Staged asset changed: ' + name);
    }
  }

  // A draft or a retry can outlive the run that first reserved its version.
  const tags = await api.get<{ ref: string }[]>('/git/matching-refs/tags/' + tag);
  if (tags.some(item => item.ref === 'refs/tags/' + tag))
    check(await ref(api, 'tags/' + tag) === commit, 'Release tag was claimed by a different commit');
  if (!beta) {
    check(await ref(api, 'tags/' + ctx.beta!) === commit, 'Beta tag moved');
    const current = await ref(api, 'heads/main');
    check(current === ctx.sha || current === commit, 'main changed during staging');
    if (current !== commit) {
      await api.post('/git/refs/heads/main', { sha: commit, force: false }, 'PATCH');
    }
    check(await ref(api, 'heads/main') === commit, 'main did not advance to the tested commit');
  } else {
    check(await ref(api, 'heads/dev') === commit, 'dev changed during staging');
  }
  await api.post('/releases/' + existing.id, { draft: false, prerelease: beta, make_latest: beta ? 'false' : 'true' }, 'PATCH');
  await verifyPublished(api, tag, manifests, beta);
  if (!beta) check(await ref(api, 'heads/main') === commit, 'main changed during publication');
  return tag;
}

async function run() {
  const env = process.env;
  const ctx = context(env);
  const directory = process.cwd();
  const action = process.argv[2];
  if (action === 'plan') {
    const ticket = await plan(github(env.GH_TOKEN ?? ''), ctx);
    await appendFile(env.GITHUB_OUTPUT!, 'commit=' + ticket.commit + '\nsha256=' + ticket.sha256 +
      '\nlinux_sha256=' + ticket.linuxSha256 + '\n');
    return;
  }

  const commit = env.TESTED_COMMIT ?? '';
  if (action === 'build' || action === 'build-linux') {
    const linux = action === 'build-linux';
    const result = await (linux ? buildLinuxPackage : buildPackage)(directory, '0.0.0', commit, undefined, true);
    unpack(result.archive, result.manifest, linux ? 'linux' : 'win32');
    const hash = result.manifest.sha256;
    check(!ctx.beta || hash === env.TESTED_SHA256, 'Rebuilt candidate does not match the approved beta');
    await appendFile(env.GITHUB_OUTPUT!, 'sha256=' + hash + '\n');
    console.log(result.manifest.platform, 'package verified', commit, hash, result.files.length, 'files');
    return;
  }
  check(action === 'publish' && env.GITHUB_ACTIONS === 'true', 'Publishing is only supported by GitHub Actions');
  const api = github(env.GH_TOKEN ?? '');
  const sha256 = env.TESTED_SHA256 ?? '';
  const linuxSha256 = env.TESTED_LINUX_SHA256 ?? '';
  const pkg = JSON.parse(await readFile('package.json', 'utf8')).version;
  let archives: Archives, notes: string;
  if (ctx.beta) {
    const candidate = await accepted(api, ctx);
    check(candidate.manifests.win32.commit === commit, 'Candidate changed after verification');
    archives = candidate.archives;
    notes = candidate.manifests.win32.notes;
  } else {
    notes = execFileSync('git', ['log', '-1', '--format=%s', commit],
      { encoding: 'utf8' }).trim().slice(0, 1000) || 'Windows 与 Ubuntu 桌面及 CLI 更新';
    const win32 = await buildPackage(directory, '0.0.0', commit, notes, true);
    const linux = await buildLinuxPackage(directory, '0.0.0', commit, notes, true);
    archives = { win32: win32.archive, linux: linux.archive };
    notes = win32.manifest.notes;
  }
  const tag = await publish(api, ctx, { commit, sha256, linuxSha256 }, archives, pkg, notes);
  console.log('Verified https://github.com/' + repository + '/releases/tag/' + tag);
}

if (import.meta.main) await run();
