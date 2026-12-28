// For the temporary, otherwise empty desktop profile from start-isolated-desktop.ps1 only.
// The editor, portals and files are artificial. No actions on user windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createAssistant } from '../../scripts/desktop-plugin-runtime.ts';
import { project, releases } from '../../scripts/local-release-store.ts';
import { Supervisor, workerRuntime } from '../../scripts/worker-supervisor.ts';
import { connect } from '../../src/adapters/desktop/desktop-debug-transport.ts';
import { desktop } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { exampleRows, makeSession, threadA, threadB } from '../fixtures/metrics-fixtures.ts';
import { gitAt, makeRepo } from '../fixtures/git-fixtures.ts';
import { fixture } from '../fixtures/composer-fixture.ts';

const results: string[] = [];
const latencyMs: Record<string, number> = {};
let stage = 'profile';

// Exercise the same host update path with a disposable profile and a pinned endpoint.
async function checkWatcher(root: string, connection: { home: string; port: number; expectedPath: string },
    revision: () => Promise<unknown>, count: () => Promise<unknown>, draftOkay: () => Promise<unknown>) {
  stage = 'watch-fixture';
  gitAt(root, 'init', '--initial-branch=biyi');
  // The watcher's regression suite builds the local package and checks the workflow.
  const files = ['scripts', 'package.json', 'tsconfig.json', 'LICENSE', 'codex-pt.cmd', 'install.ps1', 'install.sh',
    '.github/workflows/windows-release.yml', 'node_modules/typescript', 'node_modules/@types/node', 'node_modules/undici-types'];
  for (const file of files) await cp(join(project, file), join(root, file), { recursive: true });
  const app = await createAssistant(connection, root);
  const watcher = spawn(process.execPath, [join(root, 'scripts/publish-local-update.ts'), '--watch'], {
    cwd: root, env: { ...process.env, CODEX_HOME: connection.home }, windowsHide: true, stdio: 'pipe',
  });
  let output = '';
  for (const stream of [watcher.stdout, watcher.stderr]) {
    stream.setEncoding('utf8').on('data', line => { output = (output + line).slice(-8000); });
  }
  async function seen(text: string) {
    for (let i = 0; i < 225 && watcher.exitCode === null; i++) {
      if (output.includes(text)) return;
      if (text === '已发布' && output.includes('未发布本次变更')) {
        const failure = output.match(/error TS\d+|[\w-]+\.test\.(?:ts|mjs):\d+/)?.[0];
        if (failure) stage += '-' + failure;
        throw new Error('Isolated update failed');
      }
      await app.tick();
      await wait(200);
    }
    throw new Error('Timed out waiting for isolated watcher');
  }
  try {
    stage = 'watch-ready';
    assert.equal((await app.start()).counts.bound, 1);
    await seen('正在监视');
    assert.equal(await revision(), 'v2');
    stage = 'watch-reject';
    const renderer = join(root, 'src/frontend/shell/desktop-renderer.ts');
    const original = await readFile(renderer, 'utf8');
    await writeFile(renderer, original + '\nconst invalidBuild: string = 1;\n');
    await seen('未发布本次变更');
    assert.equal(await revision(), 'v2');
    assert.equal(await count(), 1);
    results.push(stage);
    stage = 'watch-publish-apply';
    output = '';
    await writeFile(renderer, original.replace("'v2'", "'v3'"));
    await seen('已发布');
    assert.equal(await app.update(), 'updated');
    assert.equal(await revision(), 'v3');
    assert.equal(await count(), 1);
    assert.equal(await draftOkay(), true);
    results.push(stage);
  } finally {
    if (watcher.exitCode === null && !watcher.signalCode) {
      const exit = once(watcher, 'exit');
      watcher.kill();
      await exit;
    }
    await app.stop();
  }
  assert.equal(await count(), 0);
}

async function isolatedCheck() {
  const folder = await realpath(process.argv[2] ?? '');
  assert.match(relative(await realpath(tmpdir()), folder), /^codex-powertools-mount-test-[\da-f]{32}[\\/]profile$/i);
  const [port, expectedPath] = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
  assert.ok(expectedPath);
  assert.match(expectedPath, /^\/devtools\/browser\/[a-f\d-]+$/i);
  const root = join(dirname(folder), 'desktop-mount-fixture');
  const home = join(root, 'test-home');
  await mkdir(root);
  await cp(join(project, 'src'), join(root, 'src'), { recursive: true });
  // Use tests from the same point in time as the copied renderer. A later
  // edit during the click checks must not change the watcher test suite.
  await cp(join(project, 'tests'), join(root, 'tests'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  const alpha = await makeSession(home, threadA, 'Alpha');
  await appendFile(alpha.file, exampleRows().map(row => JSON.stringify(row) + '\n').join(''));
  const bravo = await makeSession(home, threadB, 'Bravo');
  await mkdir(bravo.cwd);
  const git = await makeRepo(alpha.cwd, join(home, 'other worktree'));
  const featureFile = join(alpha.cwd, 'feature-only.txt');
  git('switch', 'feature/search');
  await writeFile(featureFile, 'checked out\n');
  git('add', 'feature-only.txt');
  git('commit', '-m', 'fixture feature');
  git('switch', 'main');
  await assert.rejects(readFile(featureFile));
  // Only the disposable copy opens its shadow for synthetic interaction checks.
  const uiModule = join(root, 'src/frontend/metrics/metrics-panel.ts');
  const closed = await readFile(uiModule, 'utf8');
  await writeFile(uiModule, closed.replace("mode: 'closed'", "mode: 'open'"));
  const gitModule = join(root, 'src/frontend/git/branch-menu.ts');
  const gitClosed = await readFile(gitModule, 'utf8');
  await writeFile(gitModule, gitClosed.replace("mode: 'closed'", "mode: 'open'"));
  // Record the bound folder in this disposable profile instead of opening Explorer.
  const controller = join(root, 'src/backend/git/git-controller.ts');
  const originalGit = await readFile(controller, 'utf8');
  const opened = join(home, 'opened-folder.txt');
  const stub = 'async (path: string) => (await import("node:fs/promises")).writeFile(' + JSON.stringify(opened) + ',path)';
  const withSpy = originalGit.replace('open = openDirectory', 'open = ' + stub);
  assert.notEqual(withSpy, originalGit);
  await writeFile(controller, withSpy);
  // In the temporary build only, exercise the real watcher and service with
  // deterministic responses. There is no app-server, login or network here.
  const worker = join(root, 'src/bootstrap/desktop-plugin-worker.ts');
  const originalWorker = await readFile(worker, 'utf8');
  const fixtureNow = Math.floor(Date.now() / 1000);
  const releaseQuota = join(root, 'complete-initial-lookup');
  const releaseOldAccount = join(root, 'release-old-account-response');
  const manualQuota = join(root, 'manual-quota');
  const quotaReads = join(root, 'quota-reads');
  // The empty app can finish connecting while a mouse test is in progress.
  // Give the disposable quota listener its own event name so startup events
  // cannot advance the scripted responses between a click and its assertion.
  const quotaListener = join(root, 'src/frontend/quota/desktop-quota-observer.ts');
  const listenerSource = await readFile(quotaListener, 'utf8');
  const isolatedListener = listenerSource.replaceAll("'message', receive", "'fixture-account-message', receive");
  assert.notEqual(isolatedListener, listenerSource);
  await writeFile(quotaListener, isolatedListener);
  const taskListener = join(root, 'src/frontend/shell/desktop-task-observer.ts');
  const taskSource = await readFile(taskListener, 'utf8');
  const isolatedTask = taskSource.replaceAll("'message', receive", "'fixture-task-message', receive");
  assert.notEqual(isolatedTask, taskSource);
  await writeFile(taskListener, isolatedTask);
  // Point only this temporary worker at a synthetic provider. Leave the
  // installed app's React root and QueryClient completely untouched.
  const cacheModule = join(root, 'src/frontend/quota/desktop-usage-cache-observer.ts');
  const cacheSource = await readFile(cacheModule, 'utf8');
  const isolatedCache = cacheSource.replaceAll('__codexRoot', '__fixtureRoot');
  assert.notEqual(isolatedCache, cacheSource);
  await writeFile(cacheModule, isolatedCache);
  await writeFile(worker, originalWorker.replace("from '../adapters/app-server/account-source.ts'", "from './quota-fixture.ts'"));
  const quotaFixture = join(root, 'src/bootstrap/quota-fixture.ts');
  await writeFile(quotaFixture, `
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createQuotaSource as original } from '../adapters/app-server/account-source.ts';
import { readResetSummary } from '../backend/quota/personal-reset.ts';
export { createUsageReader } from '../adapters/app-server/account-source.ts';
import type { QuotaSource, QuotaRead } from '../backend/quota/quota-controller.ts';
export function createQuotaSource(home: string, _isolated: boolean, bindingSalt?: string): QuotaSource {
  let index = 0;
  const now = ${fixtureNow};
  const week = { minutes: 10080, remaining: 76, resetsAt: now + 302400 };
  const fastWeek = { ...week, remaining: 74 };
  const newMemberWeek = { ...week, remaining: 63 };
  const responses: QuotaRead[] = [
    { state: 'ready', windows: [{ minutes: 300, remaining: 61, resetsAt: now + 3600 }, { ...week, remaining: 35 }] },
    { state: 'ready', windows: [week] },
    { state: 'ready', windows: [{ ...week, remaining: 12 }] }, // delayed old account
    { state: 'ready', windows: [week] }, // new account, same displayed percentage as the old ring
    { state: 'signed-out' }, { state: 'network' },
    { state: 'ready', windows: [{ minutes: 15, remaining: 0, resetsAt: null }] },
    { state: 'ready', windows: [{ minutes: 300, remaining: 88, resetsAt: now + 10680 }, fastWeek] },
    { state: 'ready', windows: [{ ...week, remaining: 92, resetsAt: now + 594000 }] },
    { state: 'ready', windows: [{ ...week, remaining: 99 }] },
    { state: 'ready', windows: [{ ...week, remaining: 12, resetsAt: now + 43200 }] },
    { state: 'ready', windows: [{ ...week, remaining: 0 }] },
    { state: 'ready', windows: [{ ...week, resetsAt: null }] },
    { state: 'ready', windows: [{ ...week, remaining: 42 }] }, // current member
    { state: 'ready', windows: [{ ...week, remaining: 41 }] }, // CLI still sees the old member
    { state: 'ready', windows: [newMemberWeek] },
  ];
  const gate = ${JSON.stringify(releaseOldAccount)};
  const binding = () => createHash('sha256').update(bindingSalt + (index >= 4 ? ':fixture-second' : ':fixture-only')).digest('hex');
  return { ...original(home, true), binding, async read() {
    appendFileSync(${JSON.stringify(quotaReads)}, '.');
    // Losing the only composer on ambiguity can require fresh verification
    // of the same account. Do not consume the next scripted manual reply.
    const i = index === 1 && !existsSync(${JSON.stringify(manualQuota)}) ? 0 : index++;
    for (let n = 0; !i && n < 160 && !existsSync(${JSON.stringify(releaseQuota)}); n++)
      await new Promise(resolve => setTimeout(resolve, 25));
    if (i === 2) {
      // Deliberately ignore cancellation so the worker has to reject the
      // stale result even after a different account has been presented.
      for (let n = 0; n < 240 && !existsSync(gate); n++) await new Promise(resolve => setTimeout(resolve, 25));
      await writeFile(gate + '.returned', 'ok');
    } else if (i > 0) await new Promise(resolve => setTimeout(resolve, 150));
    const result = responses[i] ?? { state: 'no-limits' };
    if (result.state !== 'ready') return result;
    // Anchor the 18-hour consumption sample to delivery, not to app startup.
    if (result.windows.includes(fastWeek)) fastWeek.resetsAt = Math.ceil(Date.now() / 1000) + 540000;
    const user = result.windows.includes(newMemberWeek) ? 'synthetic-next' : 'synthetic';
    const member = createHash('sha256').update(bindingSalt + ':' + JSON.stringify(['member', user])).digest('hex');
    return { ...result, verified: { subject: 'fixture-' + user, member, personal: readResetSummary({}) } };
  } };
}
`);
  const builds = releases(root);
  const publish = async () => builds.publish(await builds.fingerprint());
  await publish();
  const connection = { port: Number(port), expectedPath, home };
  stage = 'browser';
  const link = await connect(connection.port, expectedPath);
  let assistant: Awaited<ReturnType<typeof createAssistant>> | undefined;
  try {
    const pages = desktop(link.rpc);
    let target: string | undefined;
    for (let i = 0; i < 20; i++) {
      const targets = await pages.list();
      if (targets.length === 1) { target = targets[0]; break; }
      await wait(300);
    }
    assert.ok(target);
    stage = 'isolated-world';
    const { sessionId } = await link.rpc<{ sessionId: string }>('Target.attachToTarget', { targetId: target, flatten: true });
    // The isolated window is hidden. Emulate focus only for this test page.
    await link.rpc('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    const { frameTree } = await link.rpc<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree', {}, sessionId);
    assert.ok(frameTree.frame.url.startsWith('app:'));
    const world = await link.rpc<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: 'PowertoolsSyntheticTest',
    }, sessionId);
    async function evaluate(expression: string, mainWorld = false) {
      const reply = await link.rpc<{ result: { value: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression, returnByValue: true, contextId: mainWorld ? undefined : world.executionContextId,
      }, sessionId);
      assert.ok(!reply.exceptionDetails);
      return reply.result.value;
    }
    stage = 'fixture';
    for (let i = 0; i < 30 && !await evaluate('document.readyState === "complete"'); i++) await wait(300);
    assert.equal(await evaluate('(' + fixture.toString() + ')(' + JSON.stringify(threadA) + ')'), true);
    const count = () => evaluate('fixture.root.querySelectorAll("[data-codex-powertools]").length');
    const draftOkay = () => evaluate('fixture.root.isConnected && fixture.editor.isConnected && fixture.editor.textContent === "test draft"');
    const change = (id: string) => evaluate('fixture.portal.dataset.aboveComposerConversationId=' + JSON.stringify(id));
    const revision = () => evaluate('fixture.root.querySelector("[data-codex-powertools]")?.dataset.testBuild || "v1"');
    results.push(stage);

    // Exercise a real transition from the last local publication into the
    // unmodified source. Never write to the real accepted/ready pointers.
    const local = releases();
    const baseline = await local.initial();
    if (baseline.request && !baseline.request.startsWith(await local.fingerprint())) {
      stage = 'previous-release-upgrade';
      const live = new Supervisor(workerRuntime(baseline.entry, connection));
      try {
        assert.equal((await live.start()).counts.bound, 1);
        assert.equal(await count(), 1);
        assert.equal(await live.replace(workerRuntime(new URL('../../src/bootstrap/desktop-plugin-worker.ts', import.meta.url), connection)), 'updated');
        assert.equal(await count(), 1);
        assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
        assert.equal(await evaluate('fixture.host().shadowRoot === null'), true);
        assert.equal(await evaluate('fixture.gitHost()?.shadowRoot === null'), true);
        assert.equal(await draftOkay(), true);
        assert.deepEqual(await pages.list(), [target]);
      } finally { await live.stop(); }
      assert.equal(await count(), 0);
      results.push(stage);
    }

    // The cache is in the document's main world. The composer fixture and
    // Powertools run in two different isolated worlds in the same document.
    const cache = (expression: string) => evaluate(expression, true);
    assert.equal(await cache(`(() => {
      const listeners = new Set();
      let active = false, mounted = true;
      const query = { queryKey: ['rate-limit-status', 'synthetic', 'fixture-only'], getObserversCount: () => +mounted };
      const login = { getObserversCount: () => 1, state: { status: 'success', data: {
        authenticatedUserId: 'synthetic', accountId: 'fixture-only', hasChatGptToken: true } } };
      const store = {
        findAll({ queryKey }) { return active && queryKey[0] === query.queryKey[0] ? [query] : []; },
        find({ queryKey, exact }) {
          return active && exact && queryKey.join('/') === 'vscode/account-info' ? login : undefined;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const client = { getQueryCache: () => store };
      window.__fixtureRoot = {
        _internalRoot: { current: { child: { memoizedProps: { client } } } },
        subscribers: () => listeners.size,
        unmount() {
          mounted = false;
          query.state.isInvalidated = true;
          for (const listener of [...listeners]) listener({ type: 'observerRemoved', query });
        },
        publish(used) {
          active = used !== null;
          if (active) query.state = {
            status: 'success', dataUpdatedAt: Date.now(), isInvalidated: false,
            data: { user_id: 'synthetic', account_id: 'fixture-only', plan_type: 'pro',
              rate_limit: { allowed: true, primary_window: {
                limit_window_seconds: 604800, used_percent: used, reset_at: ${fixtureNow + 302400},
              }, secondary_window: null } },
          };
          for (const listener of [...listeners]) listener({ type: active ? 'updated' : 'removed', query });
        },
      };
      return true;
    })()`), true);
    stage = 'cold-draft';
    await evaluate('fixture.root.dataset.composerPlacement = "home"');
    assistant = await createAssistant(connection, root);
    const initial = await assistant.start();
    assert.equal(initial.counts['quota-only'], 1);
    assert.equal(await count(), 1);
    results.push(stage);

    const ui = (selector: string) => 'fixture.ui(' + JSON.stringify(selector) + ')';
    const panel = ui('.panel');
    const context = ui('[data-metric=context]'), session = ui('[data-metric=session]');
    const quota = ui('[data-metric=quota]');
    const visibleMetrics = () => evaluate('Array.from(fixture.host().shadowRoot.querySelectorAll("[data-metric]"))' +
      '.filter(b => b.getBoundingClientRect().width > 0).map(b => b.dataset.metric).join(",")');
    const checkDraft = async () => {
      assert.equal((await assistant!.tick()).counts['quota-only'], 1);
      assert.equal(await count(), 1);
      assert.equal(await visibleMetrics(), 'quota');
      assert.equal(await evaluate('!fixture.gitHost() && fixture.inline() && fixture.nativeIntact()'), true);
    };
    await checkDraft();
    const quotaText = () => evaluate('Array.from(' + quota + '.querySelectorAll(".quota-chip-label,.quota-divider"),s=>s.textContent).join("")');
    const localMessage = (data: object) => evaluate('window.dispatchEvent(new MessageEvent("fixture-account-message", ' +
      '{origin:location.origin,source:window,data:' + JSON.stringify({ hostId: 'local', ...data }) + '}))');
    const nativeAccount = (chatgptAccountId: string, userId: string) => localMessage({
      type: 'mcp-response', requestMethod: 'account/read', message: {
        id: 'fixture-account', result: { account: { type: 'chatgpt' }, userId, requiresOpenaiAuth: true,
          workspaceRouting: { chatgptAccountId } },
      },
    });
    const nativeLimits = (shortUsed: number, weekUsed: number) => ({
      type: 'mcp-response', requestMethod: 'account/rateLimits/read',
      message: { id: 'fixture-only', result: { accountId: 'fixture-only', rateLimits: {
        limitId: 'codex',
        primary: { windowDurationMins: 300, usedPercent: shortUsed, resetsAt: fixtureNow + 3600 },
        secondary: { windowDurationMins: 10080, usedPercent: weekUsed, resetsAt: fixtureNow + 302400 },
      } } },
    });
    stage = 'quota-cold-native-week';
    assert.equal(await evaluate(quota + '.dataset.state'), 'loading');
    await localMessage({ type: 'codex-app-server-connection-changed', state: 'connected', isSnapshot: true });
    await localMessage({ type: 'codex-app-server-initialized', isSnapshot: true });
    await evaluate(`{
      const button = fixture.coldUsage = document.createElement('button');
      button.style.cssText = 'position:fixed;left:9px;top:9px;width:30px;height:30px';
      button.setAttribute('aria-label', '用量');
      button.setAttribute('aria-description', '每周用量：剩余 84%');
      const ring = document.createElement('span');
      ring.dataset.transitionPhase = 'settled';
      button.append(ring);
      document.documentElement.append(button);
    }`);
    await assistant.tick();
    assert.equal(await quotaText(), '84%');
    await evaluate('fixture.coldUsage.setAttribute("aria-description","每周用量：剩余 83%")');
    for (let i = 0; i < 50 && await quotaText() !== '83%'; i++) await wait(15);
    assert.equal(await quotaText(), '83%');
    await evaluate('fixture.coldUsage.remove()');
    await assistant.tick();
    assert.equal(await quotaText(), '');
    results.push(stage);
    stage = 'quota-cold-desktop-pair';
    const nativeStart = performance.now();
    await nativeAccount('fixture-only', 'synthetic');
    await localMessage(nativeLimits(38, 64));
    for (let i = 0; i < 65 && await quotaText() !== '62%/36%'; i++) await wait(15);
    assert.equal(await quotaText(), '62%/36%');
    latencyMs.simulatedColdDesktopPair = Math.round(performance.now() - nativeStart);
    await writeFile(releaseQuota, 'ok');
    for (let i = 0; i < 65 && await quotaText() !== '61%/35%'; i++) await wait(15);
    assert.equal(await quotaText(), '61%/35%');
    results.push(stage);
    // This isolated page contains only the synthetic composer. Check both
    // hit targets before dispatching real mouse input to that page.
    async function clickFixture(selector: string, owner: 'metrics' | 'git' | 'native' = 'metrics') {
      const host = owner === 'metrics' ? 'fixture.host()' : owner === 'git' ? 'fixture.gitHost()' : 'null';
      const point = await evaluate('((b,h)=>{ if (!b || b.disabled) return null;' +
        'const r=b.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;' +
        'const hit=document.elementFromPoint(x,y);' +
        'const matches=h ? hit===h && b.contains(h.shadowRoot.elementFromPoint(x,y)) : fixture.rail.contains(b) && b.contains(hit);' +
        'return r.width && r.height && matches ? {x,y} : null; })(' + selector + ',' + host + ')');
      assert.ok(point);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await link.rpc('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 }, sessionId);
      }
    }
    const within = (selector: string) => evaluate('((b) => b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth && b.width > 0)(' + selector + '.getBoundingClientRect())');
    const fitsComposer = (selector = '.ctx-panel') => evaluate(`(() => {
      const p = ${ui(selector)}, card = p.getBoundingClientRect(), root = fixture.root.getBoundingClientRect();
      return card.width > 0 && card.left >= root.left - .5 && card.right <= root.right + .5 &&
        card.width <= 304.5 && card.bottom <= root.top && p.scrollWidth <= p.clientWidth &&
        (!p.matches('.ctx-panel') || root.top < 475 || (card.height <= 455 && p.scrollHeight <= p.clientHeight));
    })()`);
    stage = 'draft-quota-details-and-first-binding';
    // Check the first trusted click separately from later toggles. If this
    // fails, distinguish a missing click or remount from a misplaced card.
    await evaluate(`{
      fixture.firstChip = ${quota};
      fixture.firstClicks = 0;
      fixture.firstChip.addEventListener('click', e => { if (e.isTrusted) fixture.firstClicks++; });
    }`);
    for (const width of [null, '260px', 'min(540px,95vw)']) {
      if (width) {
        await clickFixture(quota);
        assert.equal(await evaluate(panel + '.hidden'), true);
        await evaluate('fixture.root.style.width=' + JSON.stringify(width));
        await checkDraft();
      }
      await clickFixture(quota);
      const open = await evaluate(`!${panel}.hidden && ${quota}.getAttribute('aria-expanded') === 'true'`);
      if (!open || !await within(panel) || !await fitsComposer('.quota-panel')) {
        console.error('Draft quota click', await evaluate(`({
          clicks:fixture.firstClicks, sameChip:fixture.firstChip===${quota}, expanded:${quota}.getAttribute('aria-expanded'),
          hidden:${panel}.hidden, host:fixture.host().style.visibility, viewport:[innerWidth,innerHeight],
          card:${panel}.getBoundingClientRect().toJSON(), composer:fixture.root.getBoundingClientRect().toJSON()
        })`));
        assert.fail('Draft quota panel must open inside the visible composer width');
      }
      assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    }
    assert.equal(await evaluate('fixture.firstClicks'), 5);
    assert.equal(await evaluate(panel + '.querySelectorAll(".quota-period").length'), 2);
    assert.equal(await draftOkay(), true);
    await evaluate('fixture.root.dataset.composerPlacement = "thread"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate(panel + '.hidden'), true);
    assert.equal(await quotaText(), '61%/35%');
    results.push(stage);
    stage = 'inline-readings-preserve-native-buttons';
    assert.equal(await evaluate('fixture.host().dataset.place'), 'inline');
    assert.equal(await evaluate(context + '.textContent'), '54%');
    const contextArc = () => evaluate('parseFloat(' + context + '.querySelector("circle[pathLength]").getAttribute("stroke-dasharray"))');
    assert.ok(Math.abs(Number(await contextArc()) - 138838 / 258400 * 100) < 1e-8);
    assert.equal(await evaluate(session + '.textContent'), '48.0 tok/s');
    assert.equal(await evaluate(session + '.title.includes("≈48.0 tok/s")'), true);
    assert.equal(await evaluate(session + '.querySelector("line").style.transform'), 'rotate(1deg)');
    const speedColors = () => evaluate(`(() => {
      const chip = ${session};
      return [getComputedStyle(chip.querySelector('span')).color,
        getComputedStyle(chip.querySelector('circle')).stroke, getComputedStyle(chip.querySelector('line')).stroke];
    })()`);
    assert.deepEqual(await speedColors(), Array(3).fill('rgb(56, 120, 37)'));
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    const gaps = await evaluate(`(() => {
      const row = [fixture.rail.children[1], ...fixture.ui('.bar').children].map(el => el.getBoundingClientRect());
      // Measure the actual label, including any space reserved after the digits.
      const labels = [${context}, ${session}].map(chip => {
        const text = document.createRange();
        text.selectNodeContents(chip.querySelector('span'));
        return chip.nextElementSibling.querySelector('svg').getBoundingClientRect().left - text.getBoundingClientRect().right;
      });
      return { buttons: row.slice(1).map((b, i) => b.left - row[i].right), labels };
    })()`) as { buttons: number[]; labels: number[] };
    assert.equal(gaps.buttons.length, 3);
    for (const gap of gaps.buttons) assert.ok(Math.abs(gap - 2) < 0.05, `Expected a 2px gap, measured ${gap}px`);
    for (const gap of gaps.labels) assert.ok(Math.abs(gap - 12) < 0.1, `Expected 12px before the next icon, measured ${gap}px`);
    results.push(stage);
    stage = 'request-card-with-a-second-rich-text-editor';
    await evaluate(`{
      const f = fixture, card = f.question = document.createElement('div');
      f.beforeQuestion = f.host();
      card.dataset.composerRequestCard = '';
      const answer = document.createElement('div');
      answer.className = 'ProseMirror';
      answer.contentEditable = 'true';
      answer.textContent = 'other answer';
      card.append(answer);
      f.editor.before(card);
    }`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate('fixture.host() === fixture.beforeQuestion && fixture.inline()'), true);
    assert.equal(await draftOkay(), true);
    await evaluate('fixture.question.remove()');
    assert.equal((await assistant.tick()).counts.bound, 1);
    results.push(stage);
    stage = 'independent-side-chat';
    // Exercise the full worker and isolated renderer. Bravo has no usage yet
    // and must not inherit Alpha's context or speed, even with the same quota.
    await evaluate(`{
      const f = fixture, side = f.side = document.createElement('section');
      f.beforeSplit = f.host();
      f.savedWidth = f.root.style.width;
      f.root.style.width = '45vw';
      side.dataset.appShellFocusArea = 'right-panel';
      side.dataset.codexComposerRoot = '';
      side.dataset.composerPlacement = 'thread';
      side.style.cssText = f.root.style.cssText;
      side.style.left = '52vw';
      const portal = f.portal.cloneNode();
      portal.dataset.aboveComposerConversationId = '${threadB}';
      side.append(portal, f.editor.cloneNode(true), f.rail.cloneNode(true));
      document.body.append(side);
    }`);
    const split = await assistant.tick();
    assert.equal(split.windows, 1);
    assert.deepEqual(split.split, { bound: 2 });
    assert.equal(await evaluate(context + '.textContent'), '54%');
    assert.equal(await evaluate(session + '.textContent'), '48.0 tok/s');
    assert.equal(await evaluate(`(() => {
      const ui = fixture.side.querySelector('[data-codex-powertools]').shadowRoot;
      return ui.querySelector('[data-metric=context]').hidden && ui.querySelector('[data-metric=session]').hidden &&
        ui.querySelector('[data-metric=quota]').textContent === ${quota}.textContent;
    })()`), true);
    await evaluate('fixture.side.remove(); fixture.root.style.width = fixture.savedWidth');
    assert.equal((await assistant.tick()).split, undefined);
    assert.equal(await evaluate('fixture.host() === fixture.beforeSplit && fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'offscreen-composer-does-not-evict-footer';
    await evaluate(`{
      const f = fixture, old = f.other = document.createElement('section');
      f.beforeSecond = f.host();
      old.dataset.codexComposerRoot = '';
      old.dataset.composerPlacement = 'thread';
      old.style.cssText = 'position:fixed;left:-500px;top:10px;width:300px;height:80px';
      const portal = f.portal.cloneNode();
      portal.dataset.aboveComposerConversationId = '${threadB}';
      old.append(portal, f.editor.cloneNode(true), f.rail.cloneNode(true));
      document.body.append(old);
    }`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.host() === fixture.beforeSecond'), true);
    // Genuine ambiguity must still clear the old session before navigation.
    await evaluate('fixture.other.style.left="10px"');
    assert.equal((await assistant.tick()).counts['ambiguous-composer'], 1);
    assert.equal(await count(), 0);
    await evaluate('fixture.other.remove()');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'scroll-behind-inline-metrics';
    // Place a real scrollable transcript behind the stationary footer. Its
    // links remain in elementsFromPoint even though the composer covers them.
    await evaluate(`{
      const f = fixture, log = f.log = document.createElement('section');
      f.originalHost = f.host();
      log.style.cssText = 'position:fixed;inset:0;overflow:auto;z-index:9;pointer-events:auto';
      const content = document.createElement('div');
      content.style.cssText = 'position:relative;height:230vh';
      const behind = f.behind = document.createElement('button');
      behind.style.cssText = 'position:absolute;left:0;width:100%;height:44px;top:' +
        (innerHeight + f.rail.getBoundingClientRect().top - 2) + 'px';
      content.append(behind); log.append(content); document.body.append(log);
    }`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    await evaluate('fixture.log.scrollTop=innerHeight');
    assert.equal(await evaluate(`((b)=>document.elementsFromPoint(b.left+10,b.top+10)
      .includes(fixture.behind))(fixture.host().getBoundingClientRect())`), true);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.host() === fixture.originalHost'), true);
    // The same button must win when brought to the front. When it moves
    // back, recheck from a hidden marker with the transcript still there.
    await evaluate('fixture.log.style.zIndex="11"');
    assert.equal((await assistant.tick()).counts['bound-hidden'], 1);
    await evaluate('fixture.log.style.zIndex="9"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    await clickFixture(session);
    assert.equal(await evaluate(panel + '.hidden'), false);
    await clickFixture(session);
    assert.equal(await evaluate(panel + '.hidden'), true);
    await evaluate('fixture.log.remove()');
    assert.equal((await assistant.tick()).counts.bound, 1);
    results.push(stage);

    stage = 'scroll-clipped-editor-and-resize';
    await evaluate(`{
      const f = fixture, clip = f.clip = document.createElement('div');
      f.editorStyle = f.editor.getAttribute('style');
      clip.style.cssText = 'overflow:auto;height:84px';
      f.editor.before(clip); clip.append(f.editor);
      f.editor.style.height = '360px';
    }`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.host() === fixture.originalHost'), true);
    for (const [width, height, scroll] of [[432, 128, 70], [260, 68, 200], [540, 96, 360]]) {
      await evaluate('fixture.root.style.width="' + width + 'px";fixture.clip.style.height="' + height +
        'px";fixture.clip.scrollTop=' + scroll);
      assert.equal((await assistant.tick()).counts.bound, 1);
      assert.equal(await evaluate('fixture.inline() && fixture.host() === fixture.originalHost && fixture.nativeIntact()'), true);
    }
    results.push(stage);
    stage = 'scroll-tall-attachment-above-editor';
    await evaluate(`{
      const f = fixture, attachment = document.createElement('button');
      attachment.style.cssText = 'display:block;width:190px;height:180px';
      attachment.textContent = 'attachment';
      f.clip.prepend(attachment); f.clip.scrollTop = 0;
    }`);
    assert.equal(await evaluate('fixture.editor.getBoundingClientRect().top > fixture.rail.getBoundingClientRect().bottom'), true);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.host() === fixture.originalHost'), true);
    await evaluate('fixture.clip.scrollTop = fixture.clip.scrollHeight');
    assert.equal((await assistant.tick()).counts.bound, 1);
    results.push(stage);
    stage = 'track-footer-every-resize-frame';
    // No assistant ticks while changing the width. Sample the previous
    // layout before the next frame's mutations, including the compact switch.
    await evaluate(`{
      const f = fixture, sizes = [510, 460, 410, 360, 310, 260, 300, 380, 460, 540];
      f.frames = []; f.resizeDetails = [];
      function resize() {
        if (f.frames.length < sizes.length) {
          f.root.style.width = sizes[f.frames.length] + 'px';
          f.clip.style.height = (76 + f.frames.length * 5) + 'px';
          requestAnimationFrame(() => {
            const b = f.host().getBoundingClientRect(), left = f.rail.children[1].getBoundingClientRect().right;
            const inline = f.inline(), same = f.host() === f.originalHost;
            f.frames.push(inline && same);
            f.resizeDetails.push([f.root.offsetWidth, inline, same, b.left - left, b.width, f.host().style.visibility]);
            resize();
          });
        }
      }
      requestAnimationFrame(resize);
    }`);
    for (let i = 0; i < 100 && await evaluate('fixture.frames.length') !== 10; i++) await wait(20);
    const tracking = await evaluate('fixture.frames.filter(Boolean).length');
    if (tracking !== 10) console.error('Resize measurements', await evaluate('[document.visibilityState,fixture.root.offsetWidth,fixture.resizeDetails]'));
    assert.equal(tracking, 10);
    await evaluate('fixture.clip.replaceWith(fixture.editor);fixture.editor.setAttribute("style",fixture.editorStyle);' +
      'fixture.root.style.width="min(540px,95vw)"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'metrics-through-layered-footer';
    await evaluate(`{
      const layer = fixture.layer = document.createElement('div');
      layer.style.cssText = 'position:relative;z-index:10';
      fixture.rail.before(layer);
      layer.append(fixture.rail);
      fixture.nativeClicks = 0;
      fixture.rail.addEventListener('click', e => { if (e.isTrusted) fixture.nativeClicks++; });
    }`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    for (const key of ['context', 'session', 'quota']) {
      const chip = ui('[data-metric=' + key + ']');
      await clickFixture(chip);
      await assistant.tick();
      assert.equal(await evaluate(chip + '.getAttribute("aria-expanded")'), 'true');
      assert.equal(await within(panel), true);
      await clickFixture(chip);
      assert.equal(await evaluate(panel + '.hidden'), true);
    }
    assert.equal(await evaluate('fixture.nativeClicks'), 0);
    for (let i = 0; i < 4; i++) await clickFixture('fixture.rail.children[' + i + ']', 'native');
    assert.equal(await evaluate('fixture.nativeClicks'), 4);
    assert.equal(await evaluate('fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    await evaluate('fixture.layer.replaceWith(fixture.rail)');
    await assistant.tick();
    results.push(stage);
    stage = 'context-card';
    await clickFixture(context);
    assert.equal(await within(panel), true);
    assert.equal(await fitsComposer(), true);
    const totals = ui('.ctx-totals');
    const heading = ui('.ctx-heading strong');
    assert.equal(await evaluate(heading + '.textContent'), '已使用 53.7%');
    assert.equal(await evaluate(totals + '.textContent'), '139K / 258K');
    assert.equal(await evaluate(totals + '.title'), '138,838 / 258,400 Token');
    const contextTokens = () => evaluate('Array.from(' + panel +
      '.querySelectorAll("details .number span"), el => [el.textContent, el.getAttribute("title")])');
    assert.deepEqual(await contextTokens(), [
      ['139K', '138,838 Token'], ['258K', '258,400 Token'], ['138K', '138,244 Token'], ['594', '594 Token'],
    ]);
    assert.equal(await evaluate(panel + '.textContent.includes("已压缩 1 次")'), true);
    const messages = ui('[data-group=messages]');
    const contextValue = (key: string, field: 'amount' | 'share') =>
      evaluate(ui('[data-group=' + key + '] .ctx-' + field) + '.textContent');
    const contextGroups = () => evaluate('Array.from(' + panel +
      '.querySelectorAll(".ctx-rows > .ctx-row"), row => row.dataset.group)') as Promise<string[]>;
    assert.equal((await contextGroups()).length, 11);
    const flatList = () => evaluate(ui('.ctx-rows') +
      '.querySelector("button, [role=button], [aria-expanded], details, .ctx-sub") === null');
    assert.equal(await flatList(), true);
    assert.equal(await evaluate(ui('[data-group=plugins] .ctx-label') + '.textContent'), '插件');
    assert.equal(await contextValue('messages', 'share'), '36.2%');
    assert.equal(await contextValue('messages', 'amount'), '93.6K');
    assert.equal(await contextValue('plugins', 'amount'), '363');
    assert.equal(await contextValue('output', 'amount'), '594');
    assert.equal(await contextValue('output', 'share'), '0.2%');
    assert.equal(await contextValue('free', 'amount'), '120K');
    assert.equal(await evaluate(ui('[data-group=free] .ctx-amount') + '.title'), '119,562 Token');
    assert.equal(await contextValue('free', 'share'), '46.3%');
    assert.equal(await contextValue('cached', 'amount'), '122K');
    assert.equal(await contextValue('fresh', 'amount'), '16.6K');
    assert.equal(await contextValue('cached', 'share'), '88%');
    const contents = await evaluate(ui('.ctx-rows') + '.innerText');
    await clickFixture(messages);
    assert.equal(await evaluate(ui('.ctx-rows') + '.innerText'), contents);
    assert.equal(await flatList(), true);
    assert.equal(await draftOkay(), true);
    assert.equal(await evaluate(panel + '.scrollWidth <= ' + panel + '.clientWidth'), true);
    results.push(stage);
    stage = 'in-place-data-refresh';
    const usageEvent = (last_token_usage: Record<string, number>) => ({ type: 'event_msg', payload: {
      type: 'token_count', info: { model_context_window: 258400, last_token_usage },
    } });
    const refreshUsage = async (event: ReturnType<typeof usageEvent>) => {
      await appendFile(alpha.file, JSON.stringify(event) + '\n');
      await assistant!.tick();
    };
    await refreshUsage(usageEvent({ total_tokens: 150000, output_tokens: 400 }));
    assert.equal(await evaluate(context + '.textContent'), '58%');
    assert.deepEqual(await contextGroups(), ['unknown', 'free']);
    assert.equal(await contextValue('unknown', 'amount'), '150K');
    assert.equal(await contextValue('cached', 'share'), '—');
    await refreshUsage(usageEvent({ input_tokens: 138244, output_tokens: 594, total_tokens: 140000 }));
    const groups = await contextGroups();
    assert.equal(groups.includes('output'), false);
    assert.equal(groups.filter(key => key === 'unknown').length, 1);
    assert.equal(await evaluate(ui('[data-group=unknown] .ctx-amount') + '.title'), '14,722 Token');
    await refreshUsage(usageEvent({ input_tokens: 258380, output_tokens: 100, total_tokens: 258480 }));
    assert.equal(await evaluate(context + '.textContent'), '100%');
    assert.equal(await contextValue('output', 'amount'), '20');
    assert.equal(await contextValue('free', 'amount'), '0');
    const fresh = usageEvent({ input_tokens: 207900, cached_input_tokens: 170000, output_tokens: 100, total_tokens: 208000 });
    await refreshUsage(fresh);
    // Round 80.495... once, independently of the more precise card.
    assert.equal(await evaluate(context + '.textContent'), '80%');
    assert.equal(await evaluate(heading + '.textContent'), '已使用 80.5%');
    assert.equal(await evaluate(totals + '.textContent'), '208K / 258K');
    assert.equal(await evaluate(totals + '.title'), '208,000 / 258,400 Token');
    assert.deepEqual(await contextTokens(), [
      ['208K', '208,000 Token'], ['258K', '258,400 Token'], ['208K', '207,900 Token'], ['100', '100 Token'],
    ]);
    assert.equal(await contextValue('output', 'share'), '<0.1%');
    assert.equal(await contextValue('fresh', 'amount'), '37.9K');
    assert.equal(await flatList(), true);
    assert.equal(await contextValue('messages', 'share'), '36.2%');
    assert.equal(await evaluate(panel + '.hidden'), false);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-dual-and-countdown';
    const setIdentity = async (stamp: string) => {
      // One simulated account switch must generate a single complete stamp.
      await writeFile(join(home, 'auth.next'), 'test-only-' + stamp);
      await rename(join(home, 'auth.next'), join(home, 'auth.json'));
      await assistant!.tick();
      assert.equal(await evaluate(quota + '.dataset.state'), 'loading');
      assert.equal(await quotaText(), '');
      assert.equal(await evaluate(panel + '.textContent.includes("76%")'), false);
      for (let i = 0; i < 35 && await evaluate(quota + '.dataset.state') === 'loading'; i++) await wait(15);
    };
    assert.equal(await quotaText(), '61%/35%');
    assert.equal(await evaluate(quota + '.title'), '5 小时额度剩余 61% · 每周额度剩余 35%');
    assert.equal(await evaluate('fixture.inline() && !fixture.host().hasAttribute("data-compact")'), true);
    // Changing just the model picker width must compact the chips without a tick.
    await evaluate('fixture.modelStyle = fixture.model.getAttribute("style"); fixture.model.style.width="270px"');
    for (let i = 0; i < 80 && !await evaluate('fixture.inline()'); i++) await wait(25);
    assert.equal(await evaluate('fixture.inline() && fixture.host().hasAttribute("data-compact")'), true);
    await evaluate('fixture.model.setAttribute("style", fixture.modelStyle)');
    for (let i = 0; i < 80 && await evaluate('fixture.host().hasAttribute("data-compact")'); i++) await wait(25);
    assert.equal(await evaluate('!fixture.host().hasAttribute("data-compact")'), true);
    assert.equal(await evaluate('fixture.nativeIntact()'), true);
    assert.equal(await evaluate('fixture.inline()'), true);
    await clickFixture(quota);
    assert.equal(await within(panel), true);
    const arcs = await evaluate('Array.from(' + quota + '.querySelectorAll("circle[data-minutes]"),' +
      'e=>({minutes:e.dataset.minutes, radius:e.r.baseVal.value, color:getComputedStyle(e).stroke}))') as
      { minutes: string; radius: number; color: string }[];
    assert.deepEqual(arcs.map(a => a.minutes), ['300', '10080']);
    assert.ok(arcs[0]!.radius > arcs[1]!.radius);
    assert.notEqual(arcs[0]!.color, arcs[1]!.color);
    assert.deepEqual(arcs.map(a => a.color), await evaluate('Array.from(' + quota +
      '.querySelectorAll(".quota-chip-label"),e=>getComputedStyle(e).color)'));
    assert.equal(await evaluate('Array.from(' + panel + '.querySelectorAll(".quota-period [role=meter]"), e => ' +
      'e.getAttribute("aria-label")+e.getAttribute("aria-valuetext")).join(",")'), '5 小时额度剩余61%,每周额度剩余35%');
    assert.equal(await evaluate(panel + '.textContent.split("重置时间").length'), 3);
    assert.equal(await evaluate(panel + '.textContent.includes("7 天匀速参考")'), true);
    assert.equal(await fitsComposer('.quota-panel'), true);
    assert.equal(await evaluate(panel + '.querySelectorAll(".quota-mark").length'), 1);
    assert.equal(await evaluate(ui('.quota-forecast') + '.innerText.includes("预计可撑 1.9 天")'), true);
    assert.equal(await evaluate(panel + '.scrollWidth <= ' + panel + '.clientWidth'), true);
    const clock = ui('.quota-clock') + '.textContent';
    const reading = await evaluate(clock);
    for (let i = 0; i < 20 && await evaluate(clock) === reading; i++) await wait(120);
    assert.notEqual(await evaluate(clock), reading);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-same-account-desktop-response';
    // The second visible composer retired the original pairing.
    await nativeAccount('fixture-only', 'synthetic');
    const desktopLimits = nativeLimits(100, 66);
    const passiveStart = performance.now();
    await localMessage(desktopLimits);
    for (let i = 0; i < 50 && await quotaText() !== '0%/34%'; i++) await wait(15);
    assert.equal(await quotaText(), '0%/34%');
    latencyMs.simulatedDesktopResponse = Math.round(performance.now() - passiveStart);
    // An exhausted five-hour window still has an outer track until reset.
    assert.equal(await evaluate(quota + '.querySelectorAll("circle:not([data-minutes])").length'), 2);
    assert.equal(await evaluate(quota + '.title'), '5 小时额度剩余 0% · 每周额度剩余 34%');
    assert.match(String(await evaluate(ui('.quota-forecast') + '.innerText')), /周额度/);
    results.push(stage);
    stage = 'draft-quota-manual-single-week';
    await writeFile(manualQuota, 'ok');
    await evaluate('fixture.root.dataset.composerPlacement = "home"');
    await checkDraft();
    assert.equal(await quotaText(), '0%/34%');
    await clickFixture(quota);
    // Record the pending frame in the page so a slow test host cannot miss
    // the 150 ms response window between mouse dispatch and the next sample.
    await evaluate(`{
      const chip = fixture.ui('[data-metric=quota]');
      const pending = new MutationObserver(() => {
        if (chip.getAttribute('aria-busy') !== 'true') return;
        pending.disconnect();
        const refresh = fixture.ui('.quota-refresh');
        fixture.refreshFrame = {
          state: chip.dataset.state,
          text: Array.from(chip.querySelectorAll('.quota-chip-label,.quota-divider'), s => s.textContent).join(''),
          open: !fixture.ui('.panel').hidden,
          refreshing: refresh.textContent.includes('刷新中'),
          disabled: refresh.disabled,
        };
      });
      pending.observe(chip, { attributes: true, attributeFilter: ['aria-busy'] });
    }`);
    const refreshStart = performance.now();
    await clickFixture(ui('.quota-refresh'));
    // No host tick: the click and the asynchronous response must both wake the worker.
    for (let i = 0; i < 35 && await quotaText() !== '76%'; i++) await wait(15);
    assert.equal(await quotaText(), '76%');
    latencyMs.simulatedRefreshWith150msSource = Math.round(performance.now() - refreshStart);
    assert.deepEqual(await evaluate('fixture.refreshFrame'), {
      state: 'ready', text: '0%/34%', open: true, refreshing: true, disabled: true,
    });
    assert.equal(await evaluate(quota + '.getAttribute("aria-busy")'), 'false');
    assert.equal(await within(panel), true);
    assert.equal(await evaluate(ui('.quota-refresh') + '.textContent.includes("刷新中")'), false);
    assert.equal(await evaluate(quota + '.querySelectorAll("circle[data-minutes]").length'), 1);
    assert.equal(await evaluate(quota + '.textContent'), '76%');
    assert.equal(await evaluate(quota + '.title'), '每周额度剩余 76%');
    assert.equal(await evaluate(quota + '.querySelector("svg path") !== null'), true);
    assert.equal(await evaluate(panel + '.textContent.includes("5 小时")'), false);
    assert.equal(await evaluate(panel + '.textContent.includes("多 26 个百分点")'), true);
    assert.equal(await evaluate(ui('.quota-forecast') + '.innerText.includes("预计可撑至重置")'), true);
    await evaluate('fixture.root.dataset.composerPlacement = "thread"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await quotaText(), '76%');
    await clickFixture(quota);
    results.push(stage);
    stage = 'native-usage-ring';
    await evaluate(`{
      const button = fixture.usage = document.createElement('button');
      button.style.cssText = 'position:fixed;left:10px;top:10px;width:30px;height:30px;z-index:10';
      button.setAttribute('aria-label', '用量');
      button.setAttribute('aria-description', '每周用量：剩余 76%');
      const ring = document.createElement('span');
      ring.dataset.transitionPhase = 'settled';
      button.append(ring);
      // The isolated sign-in surface can keep the entire body transparent.
      document.documentElement.append(button);
    }`);
    assert.equal((await assistant.tick()).mirrored, 1);
    assert.equal(await evaluate(panel + '.textContent.includes("跟随客户端")'), true);
    const nativeChange = performance.now();
    await evaluate('fixture.usage.setAttribute("aria-description","每周用量：剩余 75%")');
    for (let i = 0; i < 50 && await quotaText() !== '75%'; i++) await wait(15);
    assert.equal(await quotaText(), '75%');
    latencyMs.simulatedUsageRing = Math.round(performance.now() - nativeChange);
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '75');
    assert.equal(await evaluate(ui('.quota-delta') + '.textContent'), '余量多 25 个百分点');
    assert.equal(await evaluate(panel + '.textContent.includes("重置时间")'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-collapsed-sidebar';
    await evaluate('fixture.usage.hidden = true');
    await assistant.tick();
    assert.equal(await quotaText(), '75%');
    assert.equal(await evaluate(ui('.quota-group') + '.textContent.includes("上次圆环读数")'), true);
    assert.equal(await evaluate(ui('.quota-delta') + '.textContent'), '余量多 25 个百分点');
    await evaluate('fixture.usage.hidden = false');
    await assistant.tick();
    assert.equal(await evaluate(ui('.quota-group') + '.textContent.includes("跟随客户端")'), true);
    assert.equal(await quotaText(), '75%');
    results.push(stage);
    stage = 'quota-main-world-cache';
    const readsBeforeCache = await readFile(quotaReads, 'utf8');
    assert.equal(await cache('window.__fixtureRoot.subscribers()'), 1);
    // Let the ring's MutationObserver finish first. The next change has
    // no assistant.tick(), host-side refresh or synthetic account event.
    await evaluate('fixture.usage.hidden = true');
    const heldRing = ui('.quota-group') + '.textContent.includes("上次圆环读数")';
    for (let i = 0; i < 65 && !await evaluate(heldRing); i++) await wait(15);
    assert.equal(await evaluate(heldRing), true);
    assert.equal(await quotaText(), '75%');
    for (const remaining of [74, 73]) {
      if (remaining === 73) {
        await evaluate('fixture.usage.remove()');
        await cache('window.__fixtureRoot.unmount()');
        const held = await assistant.tick();
        assert.equal(held.cacheWait, 'invalidated');
        assert.equal(held.cacheReceived, undefined);
        assert.equal(await quotaText(), '74%');
      }
      const start = performance.now();
      await cache('window.__fixtureRoot.publish(' + (100 - remaining) + ')');
      for (let i = 0; i < 65 && await quotaText() !== remaining + '%'; i++) await wait(15);
      assert.equal(await quotaText(), remaining + '%');
      latencyMs[remaining === 74 ? 'cacheHiddenSidebar' : 'cacheRemovedButton'] = Math.round(performance.now() - start);
      assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), String(remaining));
      assert.match(String(await evaluate(panel + '.innerText')), /官方用量缓存/);
      assert.equal(await evaluate(panel + '.querySelector(".quota-clock") !== null'), true);
    }
    const resumed = await assistant.tick();
    assert.equal(resumed.cacheWait, undefined);
    assert.equal(resumed.cacheChanges, 1);
    assert.equal(resumed.quotaCache, 1);
    assert.equal(await readFile(quotaReads, 'utf8'), readsBeforeCache);
    assert.equal(await draftOkay(), true);
    // Removing the query and restoring an older sidebar reading must not
    // increase our last observation during the same verified period.
    await cache('window.__fixtureRoot.publish(null)');
    await evaluate('fixture.usage.hidden = false; document.documentElement.append(fixture.usage)');
    await assistant.tick();
    assert.equal(await quotaText(), '73%');
    results.push(stage);
    stage = 'manual-refresh-across-account-switch';
    await wait(Math.max(0, 2600 - (performance.now() - refreshStart)));
    await clickFixture(ui('.quota-refresh'));
    for (let i = 0; i < 50 && await evaluate(quota + '.getAttribute("aria-busy")') !== 'true'; i++) await wait(15);
    assert.equal(await evaluate(quota + '.getAttribute("aria-busy")'), 'true');
    await evaluate('fixture.usage.hidden = true');
    await assistant.tick();
    assert.equal(await quotaText(), '73%');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '73');
    await localMessage({ type: 'mcp-notification', method: 'account/updated', params: { authMode: 'chatgpt' } });
    assert.equal(await quotaText(), '');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]") === null'), true);
    assert.equal(await evaluate(panel + '.querySelector(".quota-pace,.quota-mark") === null'), true);
    await evaluate(`{
      fixture.usage.setAttribute('aria-description','每周用量：剩余 76%');
      fixture.usage.hidden = false;
      fixture.stale = false;
      fixture.checkAccount = new MutationObserver(() => {
        if (/12%|73%|75%/.test(fixture.ui('[data-metric=quota]').textContent + fixture.ui('.panel').textContent)) fixture.stale = true;
      });
      fixture.checkAccount.observe(fixture.host().shadowRoot, { childList: true, subtree: true, characterData: true });
    }`);
    await nativeAccount('fixture-second', 'synthetic');
    for (let i = 0; i < 60 && await quotaText() !== '76%'; i++) await wait(15);
    assert.equal(await quotaText(), '76%');
    await evaluate('fixture.usage.setAttribute("aria-description","每周用量：剩余 12%")');
    await writeFile(releaseOldAccount, 'go');
    for (let i = 0; i < 60 && !await readFile(releaseOldAccount + '.returned', 'utf8').catch(() => ''); i++) await wait(15);
    assert.equal(await readFile(releaseOldAccount + '.returned', 'utf8'), 'ok');
    await assistant.tick();
    assert.equal(await quotaText(), '76%');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '76');
    assert.equal(await evaluate(ui('.quota-delta') + '.textContent'), '余量多 26 个百分点');
    assert.equal(await evaluate('fixture.checkAccount.disconnect(); fixture.stale'), false);
    results.push(stage);
    stage = 'quota-logout-offline-and-zero';
    await setIdentity('guest');
    assert.equal(await evaluate(quota + '.dataset.state'), 'signed-out');
    assert.equal(await evaluate(panel + '.textContent.includes("未登录")'), true);
    assert.equal(await evaluate(panel + '.querySelector(".quota-pace,.quota-mark") === null'), true);
    assert.equal(await evaluate(panel + '.textContent.includes("75%")'), false);
    await evaluate('fixture.usage.remove()');
    await setIdentity('offline');
    assert.equal(await evaluate(quota + '.dataset.state'), 'network');
    assert.equal(await evaluate(panel + '.textContent.includes("检查网络")'), true);
    await setIdentity('other-user-15');
    assert.equal(await quotaText(), '15分0%');
    assert.equal(await evaluate(panel + '.textContent.includes("匀速参考")'), false);
    assert.equal(await evaluate(panel + '.textContent.includes("未提供重置时间")'), true);
    assert.equal(await evaluate(context + '.textContent'), '80%');
    assert.equal(await evaluate(session + '.textContent'), '48.0 tok/s');
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-budget-and-projection';
    const quotaCard = async () => String(await evaluate(ui('.quota-panel') + '.innerText'));
    await setIdentity('weekly-fast');
    assert.equal(await quotaText(), '88%/74%');
    const reference = await quotaCard();
    for (const value of ['账号额度', 'Codex', '本地估算', '第 1 / 7 天', '消耗超前 15 个百分点',
      '后续预算 12%/天', '预计可撑 2.1 天']) assert.ok(reference.includes(value), value);
    assert.match(String(await evaluate(ui('.quota-budget') + '.title')), /11\.84%/);
    assert.match(String(await evaluate(ui('.quota-projection') + '.title')), /34\.67%/);
    assert.equal(await evaluate(ui('.quota-mark') + '.closest(".quota-period").dataset.minutes'), '10080');
    const tick = Number(await evaluate('parseFloat(' + ui('.quota-mark') + '.style.left)'));
    assert.ok(tick > 89.2 && tick < 89.3);
    await evaluate('fixture.root.style.width="260px";fixture.root.style.backgroundColor="rgb(24,24,26)"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await fitsComposer('.quota-panel'), true);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await evaluate('fixture.host().dataset.theme'), 'dark');
    await evaluate('fixture.root.style.width="min(540px,95vw)";fixture.root.style.backgroundColor="white"');
    results.push(stage);
    stage = 'quota-forecast-boundaries';
    await setIdentity('weekly-early');
    assert.match(await quotaCard(), /周期刚开始/);
    assert.doesNotMatch(await quotaCard(), /后续预算|预计/);
    await setIdentity('weekly-light-use');
    assert.match(await quotaCard(), /用量不足 2%，暂不预测/);
    await setIdentity('weekly-final');
    assert.match(await quotaCard(), /最后一天剩余 12%/);
    assert.doesNotMatch(await quotaCard(), /%\/天/);
    await setIdentity('weekly-zero');
    assert.equal(await quotaText(), '0%');
    assert.match(await quotaCard(), /本周额度已用完/);
    assert.doesNotMatch(await quotaCard(), /后续预算|预计/);
    assert.equal(await evaluate(panel + '.querySelector(".quota-meter i") === null'), true);
    await setIdentity('weekly-no-reset');
    assert.match(await quotaCard(), /未提供重置时间/);
    assert.equal(await evaluate(panel + '.querySelector(".quota-pace,.quota-mark,.quota-clock") === null'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-same-workspace-member-switch';
    await setIdentity('shared-workspace');
    await nativeAccount('fixture-second', 'synthetic');
    for (let i = 0; i < 65 && await quotaText() !== '42%'; i++) await wait(15);
    assert.equal(await quotaText(), '42%');
    assert.match(await quotaCard(), /7 天匀速参考/);
    // Only the member changes. An independent reply for the old user must
    // not pass the workspace check or bring back the old weekly estimate.
    await nativeAccount('fixture-second', 'synthetic-next');
    for (let i = 0; i < 65 && await evaluate(quota + '.dataset.state') !== 'identity'; i++) await wait(15);
    assert.equal(await evaluate(quota + '.dataset.state'), 'identity');
    assert.equal(await quotaText(), '');
    assert.doesNotMatch(await quotaCard(), /42%|41%|后续预算|预计/);
    assert.equal(await evaluate(panel + '.querySelector(".quota-pace,.quota-mark,[role=meter]") === null'), true);
    for (let i = 0; i < 80 && await evaluate(ui('.quota-refresh') + '.disabled'); i++) await wait(50);
    await clickFixture(ui('.quota-refresh'));
    for (let i = 0; i < 65 && await quotaText() !== '63%'; i++) await wait(15);
    assert.equal(await quotaText(), '63%');
    assert.match(await quotaCard(), /7 天匀速参考/);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-desktop-login-and-late-response';
    await localMessage({ type: 'mcp-notification', method: 'account/updated', params: { authMode: 'chatgpt' } });
    assert.equal(await evaluate(quota + '.dataset.state'), 'loading');
    await localMessage(desktopLimits);
    await nativeAccount('fixture-second', 'synthetic-next');
    for (let i = 0; i < 50 && await evaluate(quota + '.dataset.state') === 'loading'; i++) await wait(15);
    assert.equal(await evaluate(quota + '.dataset.state'), 'no-limits');
    assert.equal(await evaluate(context + '.textContent'), '80%');
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'session-chart';
    await clickFixture(session);
    assert.equal(await within(panel), true);
    assert.equal(await fitsComposer('.session-panel'), true);
    const stats = await evaluate('Array.from(' + panel + '.querySelectorAll(".row"), row => row.textContent)') as string[];
    for (const expected of [
      '完成轮次 / 本地步数16 / 35', '记录模型gpt-6', '累计 Token1.16M', '响应数 / 工具调用16 / 2',
      '平均速度≈42.6 tok/s', '滚动峰值≈48.0 tok/s', '最近速度≈48.0 tok/s', '累计缓存命中率83.3%',
      '用户消息16', '回复16', '命令执行2', '上下文压缩1', '最近一轮用时—',
      '本模型有效正文 Token2,728', '本模型有效片段16', '本模型有效片段用时64,000 ms',
      '回复片段用时1 分 4 秒', '命令用时3.50 秒', '平均首 Token 延迟681 ms',
      'API 参考费用—', '流式状态—', '模型总用时—',
    ]) assert.ok(stats.includes(expected), expected);
    const sessionTotal = ui('.session-total');
    assert.equal(await evaluate(sessionTotal + '.title'), '1,159,294 Token');
    assert.equal(await evaluate(ui('.session-panel .main > .row') + '.title'),
      '用户消息 16 · 回复 16 · 命令执行 2 · 上下文压缩 1');
    const sessionText = String(await evaluate(panel + '.innerText'));
    assert.match(sessionText, /近 14 段/);
    assert.match(sessionText, /均值 ≈43\.9 tok\/s/);
    const chart = ui('.chart');
    assert.equal(await evaluate(chart + '.querySelectorAll("circle[data-idx]").length'), 28);
    assert.equal(await evaluate(chart + '.querySelectorAll("circle[data-sample]").length'), 14);
    const chartKey = (key: string) => evaluate(chart +
      '.dispatchEvent(new KeyboardEvent("keydown",{key:' + JSON.stringify(key) + ',bubbles:true}))');
    const checkPoint = async (position: number, ...values: string[]) => {
      assert.equal(await evaluate(chart + '.getAttribute("aria-valuenow")'), String(position));
      const text = String(await evaluate(ui('.chart-value') + '.textContent'));
      for (const value of values) assert.ok(text.includes(value), value);
    };
    await checkPoint(14, '本段 ≈48.0 tok/s', '滚动 ≈48.0 tok/s', '88%', '输出 192', '用时 4.00 秒', '本轮首 Token 831 ms');
    await chartKey('ArrowLeft');
    await checkPoint(13, '≈45.0 tok/s', '91%', '输出 180', '本轮首 Token 811 ms');
    await chartKey('ArrowLeft');
    await checkPoint(12, '本段 ≈51.0 tok/s', '滚动 ≈44.0 tok/s', '缓存 86%', '输出 204');
    await chartKey('Home');
    await checkPoint(1, '≈34.0 tok/s', '86%', '输出 136', '本轮首 Token 571 ms');
    await chartKey('End');
    await checkPoint(14, '≈48.0 tok/s', '88%', '输出 192', '本轮首 Token 831 ms');
    await evaluate(panel + '.scrollTop = ' + panel + '.scrollHeight');
    await clickFixture(ui('summary'));
    await assistant.tick();
    const explanation = String(await evaluate(ui('details[open]') + '.innerText'));
    assert.match(explanation, /统计口径/);
    assert.match(explanation, /累计未缓存输入/);
    assert.equal(await evaluate(ui('.session-uncached') + '.title'), '192,086 Token');
    const detailTokens = () => evaluate('Array.from(' + panel +
      '.querySelectorAll(".session-input, .session-output, .session-cached"), el => [el.textContent, el.getAttribute("title")])');
    assert.deepEqual(await detailTokens(), [
      ['1.15M', '1,152,994 Token'], ['6.3K', '6,300 Token'], ['961K', '960,908 Token'],
    ]);
    assert.match(explanation, /≈1\.65 秒/);
    assert.match(explanation, /831 ms/);
    assert.equal(await fitsComposer('.session-panel'), true);
    await evaluate('fixture.editor.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    assert.equal(await evaluate(panel + '.hidden'), true);
    await clickFixture(context);
    await evaluate('fixture.editor.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');
    assert.equal(await evaluate(panel + '.hidden'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'narrow-dark-inline-row';
    await evaluate('fixture.root.style.width="260px";fixture.root.style.backgroundColor="rgb(24,24,26)"');
    const narrow = await assistant.tick();
    assert.equal(await evaluate('fixture.host().dataset.theme'), 'dark');
    assert.equal(await evaluate('fixture.host().hasAttribute("data-compact")'), true);
    assert.deepEqual(await speedColors(), Array(3).fill('rgb(149, 217, 109)'));
    assert.equal(narrow.counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    await clickFixture(context);
    assert.equal(await fitsComposer(), true);
    assert.equal(await evaluate(panel + '.offsetWidth <= 260'), true);
    await clickFixture(session);
    assert.equal(await within(panel), true);
    assert.equal(await fitsComposer('.session-panel'), true);
    assert.equal(await evaluate(panel + '.offsetWidth <= 260'), true);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    await evaluate('fixture.root.style.width="176px"');
    assert.equal((await assistant.tick()).counts['bound-hidden'], 1);
    assert.equal(await evaluate(panel + '.hidden && fixture.nativeIntact()'), true);
    await evaluate('fixture.root.style.width="min(540px,95vw)"; fixture.rail.remove()');
    assert.equal((await assistant.tick()).counts['bound-hidden'], 1);
    await evaluate('fixture.root.append(fixture.rail)');
    await assistant.tick();
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'native-actions-clearance';
    await evaluate('fixture.action = fixture.rail.firstChild.cloneNode(true);' +
      'fixture.action.style.cssText="position:fixed;z-index:20;pointer-events:auto;width:110px;height:38px;top:"+(fixture.host().getBoundingClientRect().top-5)+"px;left:"+(fixture.host().getBoundingClientRect().left+5)+"px";' +
      'document.body.append(fixture.action)');
    assert.equal(await evaluate('document.elementFromPoint(fixture.host().getBoundingClientRect().left+10,' +
      'fixture.host().getBoundingClientRect().top+10)===fixture.action'), true);
    assert.equal((await assistant.tick()).counts['bound-hidden'], 1);
    assert.equal(await evaluate(panel + '.hidden'), true);
    await evaluate('fixture.action.remove()');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    // Only click inside our synthetic Git shadow after checking the hit target.
    // No bypass of the production Event.isTrusted or confirmation guards.
    const gitUI = (selector: string) => 'fixture.git(' + JSON.stringify(selector) + ')';
    const gitKey = (name: string) => gitUI('[data-git=' + name + ']');
    const feature = gitUI('[data-git=branch][aria-label="feature/search"]');
    const gitMenu = gitUI('.git-menu');
    const gitFocus = 'fixture.gitHost().shadowRoot.activeElement';
    const pressGit = (key: string) => evaluate(gitFocus +
      '.dispatchEvent(new KeyboardEvent("keydown",{key:' + JSON.stringify(key) + ',bubbles:true,cancelable:true}))');
    async function untilGit(condition: string) {
      for (let i = 0; i < 35; i++) {
        await assistant!.tick();
        if (await evaluate(condition)) return;
        await wait(100);
      }
      assert.fail('No Git state transition');
    }
    // A tick schedules the guarded folder action, it does not await the filesystem write.
    async function expectOpened(directory: string) {
      for (let i = 0; i < 60; i++) {
        const value = await readFile(opened, 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (value === directory) return;
        await wait(50);
      }
      assert.fail('Expected folder was not opened');
    }
    const clickGit = (selector: string) => clickFixture(selector, 'git');
    const ready = feature + '?.disabled === false && !' + gitUI('.git-list') + '.hidden';
    const review = '!' + gitUI('.git-summary') + '.hidden';
    stage = 'git-directory-binding';
    await untilGit(gitKey('branches') + '?.textContent === "main"');
    assert.equal(await evaluate('fixture.gitHost().getBoundingClientRect().bottom < fixture.editor.getBoundingClientRect().top'), true);
    assert.equal(await evaluate(gitKey('folder') + '.textContent'), 'Alpha');
    await evaluate(gitKey('folder') + '.click()');
    await assistant.tick();
    await assert.rejects(readFile(opened));
    await clickGit(gitKey('folder'));
    await assistant.tick();
    await expectOpened(alpha.cwd);
    results.push(stage);
    const nativeTask = (type: 'idle' | 'active') => evaluate('window.dispatchEvent(new MessageEvent("fixture-task-message", ' +
      '{origin:location.origin,source:window,data:' + JSON.stringify({ hostId: 'local', type: 'mcp-notification',
        method: 'thread/status/changed', params: { threadId: threadA, status: { type } } }) + '}))');
    stage = 'git-branch-menu';
    await nativeTask('idle');
    await clickGit(gitKey('branches'));
    await untilGit(ready);
    assert.equal(await within(gitMenu), true);
    assert.equal(await evaluate(gitMenu + '.scrollWidth <= ' + gitMenu + '.clientWidth'), true);
    assert.equal(await evaluate(gitUI('[data-current]') + '.disabled'), true);
    assert.equal(await evaluate(gitUI('[data-occupied]') + '.disabled'), true);
    assert.equal(await evaluate(gitUI('[data-occupied]') + '.textContent.includes("other worktree")'), true);
    assert.equal(await evaluate(gitUI('input,.git-search,[data-git=refresh]')), null);
    assert.equal(await evaluate(gitUI('.git-heading') + '.querySelectorAll("button").length'), 1);
    assert.equal(await evaluate(gitUI('.git-list') + '.childElementCount'), 4);
    assert.equal(await evaluate(gitFocus + ' === ' + gitMenu), true);
    const fix = gitUI('[data-git=branch][aria-label="修复/菜单"]');
    await pressGit('ArrowDown');
    assert.equal(await evaluate(gitFocus + ' === ' + feature), true);
    await pressGit('ArrowDown');
    assert.equal(await evaluate(gitFocus + ' === ' + fix), true);
    await pressGit('ArrowUp');
    assert.equal(await evaluate(gitFocus + ' === ' + feature), true);
    await pressGit('Escape');
    assert.equal(await evaluate(gitMenu + '.hidden'), true);
    await clickGit(gitKey('branches'));
    await untilGit(ready);
    await pressGit('ArrowUp');
    assert.equal(await evaluate(gitFocus + ' === ' + fix), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'git-cancel-and-recheck';
    await clickGit(feature);
    await untilGit(review);
    assert.equal(await evaluate(gitUI('.git-summary') + '.textContent.includes(' + JSON.stringify(alpha.cwd) + ')'), true);
    assert.equal(await evaluate(gitUI('.git-summary') + '.textContent.includes("feature/search")'), true);
    assert.equal(git('branch', '--show-current'), 'main');
    await clickGit(gitKey('cancel'));
    await untilGit(ready);
    assert.equal(git('branch', '--show-current'), 'main');
    await clickGit(feature);
    await untilGit(review);
    await evaluate(gitKey('confirm') + '.click()');
    await assistant.tick();
    assert.equal(git('branch', '--show-current'), 'main');
    const pendingFile = join(alpha.cwd, 'new-file.txt');
    await writeFile(pendingFile, 'preserve');
    await clickGit(gitKey('confirm'));
    await untilGit(gitUI('.git-status') + '.textContent.includes("未跟踪")');
    assert.equal(git('branch', '--show-current'), 'main');
    assert.equal(await readFile(pendingFile, 'utf8'), 'preserve');
    await unlink(pendingFile);
    results.push(stage);
    stage = 'git-structured-task-state';
    await clickGit(gitKey('close'));
    await evaluate('fixture.rail.lastChild.setAttribute("aria-label","停止录音");fixture.rail.setAttribute("aria-busy","true");true');
    await clickGit(gitKey('branches'));
    await untilGit(ready);
    await nativeTask('active');
    await untilGit(gitUI('.git-status') + '.textContent.includes("执行中") && ' + feature + '.disabled');
    assert.equal(git('branch', '--show-current'), 'main');
    await evaluate('fixture.rail.lastChild.removeAttribute("aria-label");fixture.rail.removeAttribute("aria-busy");true');
    await nativeTask('idle');
    await untilGit(ready);
    results.push(stage);
    stage = 'git-confirm-temporary-repository';
    await clickGit(feature);
    await untilGit(review);
    await clickGit(gitKey('confirm'));
    await untilGit(gitKey('branches') + '.textContent === "feature/search" && ' +
      gitUI('.git-status') + '.textContent.includes("已切换")');
    assert.equal(git('branch', '--show-current'), 'feature/search');
    assert.equal(await readFile(featureFile, 'utf8'), 'checked out\n');
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(await draftOkay(), true);
    await clickGit(gitKey('close'));
    assert.equal(await evaluate(gitMenu + '.hidden'), true);
    results.push(stage);
    stage = 'git-compact-and-native-clearance';
    await evaluate('fixture.root.style.width="176px"');
    await assistant.tick();
    assert.equal(await evaluate('fixture.gitHost().hasAttribute("data-mini") && fixture.gitHost().dataset.theme==="dark"'), true);
    assert.equal(await within('fixture.gitHost()'), true);
    await evaluate('fixture.root.style.width="min(540px,95vw)"');
    await assistant.tick();
    assert.equal(await evaluate('fixture.inline() && fixture.gitHost().getBoundingClientRect().bottom < fixture.editor.getBoundingClientRect().top'), true);
    await evaluate('fixture.action.style.left="16px";fixture.action.style.top=(fixture.root.getBoundingClientRect().top-38)+"px";fixture.root.append(fixture.action)');
    await assistant.tick();
    assert.equal(await evaluate('fixture.gitHost().style.visibility'), 'hidden');
    await evaluate('fixture.action.remove()');
    await assistant.tick();
    assert.equal(await evaluate('fixture.gitHost().style.visibility'), 'visible');
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'git-remount-and-cancel-on-navigation';
    await evaluate('fixture.gitHost().remove()');
    await untilGit(gitKey('branches') + '?.textContent === "feature/search"');
    assert.equal(await count(), 1);
    await clickGit(gitKey('branches'));
    const main = gitUI('[data-git=branch][aria-label="main"]');
    // The same thread remains idle across a remount even without another notification.
    await untilGit(main + '?.disabled === false');
    await clickGit(main);
    await untilGit(review);
    await change(threadB);
    await change(threadA);
    assert.equal(await evaluate('fixture.gitHost() === null'), true);
    await untilGit(gitKey('branches') + '?.textContent === "feature/search"');
    assert.equal(await evaluate(gitMenu + '.hidden'), true);
    assert.equal(git('branch', '--show-current'), 'feature/search');
    results.push(stage);

    stage = 'unchanged-composer-keeps-controls';
    await evaluate(`fixture.current = fixture.host();
      fixture.editor.contentEditable = 'true';
      fixture.portal.dataset.aboveComposerConversationId = fixture.portal.dataset.aboveComposerConversationId;
      fixture.external = fixture.portal.cloneNode();
      document.body.append(fixture.external);
      fixture.external.dataset.aboveComposerConversationId = '${threadB}'`);
    assert.equal(await evaluate('fixture.host() === fixture.current'), true);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await evaluate('fixture.host() === fixture.current'), true);
    await evaluate('fixture.external.remove()');
    results.push(stage);

    stage = 'sidebar-changes-before-composer';
    await evaluate(`fixture.row = document.createElement('div');
      fixture.row.dataset.sidebarArchiveThreadId = '${threadB}';
      fixture.row.dataset.appActionSidebarThreadActive = 'false';
      fixture.row.style.cssText = 'position:fixed;top:0;width:40px;height:20px';
      document.body.append(fixture.row)`);
    assert.equal((await assistant.tick()).counts.bound, 1);
    await evaluate('fixture.row.dataset.appActionSidebarThreadActive = "true"');
    assert.equal((await assistant.tick()).counts['ambiguous-thread'], 1);
    assert.equal(await count(), 0);
    assert.equal(await evaluate('fixture.gitHost() === null'), true);
    await change(threadB);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await visibleMetrics(), 'quota');
    await evaluate('fixture.row.hidden = true');
    await change(threadA);
    assert.equal((await assistant.tick()).counts.bound, 1);
    await evaluate('fixture.row.remove()');
    results.push(stage);

    stage = 'new-chat-does-not-reuse-hidden-thread';
    // The new composer has a portal but no conversation ID. The previous
    // thread can stay in the DOM while the draft and attachments change.
    await evaluate(`{
      const old = fixture.old = document.createElement('section');
      old.hidden = true;
      old.dataset.codexComposerRoot = '';
      old.append(fixture.portal.cloneNode());
      document.body.append(old);
      fixture.root.dataset.composerPlacement = 'home';
      delete fixture.portal.dataset.aboveComposerConversationId;
    }`);
    await checkDraft();
    await evaluate(`fixture.editor.append(' with attachment');
      fixture.attachment = document.createElement('img');
      fixture.root.append(fixture.attachment)`);
    await checkDraft();
    assert.equal(await evaluate('fixture.gitHost() === null && fixture.editor.textContent === "test draft with attachment"'), true);
    await evaluate('fixture.attachment.remove(); fixture.editor.lastChild.remove(); fixture.root.dataset.composerPlacement="thread"');
    await checkDraft();
    await evaluate('fixture.old.remove()');
    await change(threadA);
    assert.equal((await assistant.tick()).counts.bound, 1);
    // A reused composer can change placement before the old ID disappears.
    await evaluate('fixture.root.dataset.composerPlacement="home"');
    await checkDraft();
    assert.equal(await draftOkay(), true);
    await evaluate('fixture.root.dataset.composerPlacement="thread"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    results.push(stage);

    stage = 'thread-change';
    await change('');
    await checkDraft();
    const bindStart = performance.now();
    await change(threadB);
    // A quota chip alone does not prove the new session was bound.
    for (let i = 0; i < 65 && !await evaluate('!!fixture.gitHost()'); i++) await wait(15);
    assert.equal(await evaluate('!!fixture.gitHost()'), true);
    latencyMs.simulatedBind = Math.round(performance.now() - bindStart);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await count(), 1);
    assert.equal(await visibleMetrics(), 'quota');
    assert.equal(await evaluate(panel + '.hidden'), true);
    await untilGit('fixture.git("[data-git=folder]")?.textContent === "Bravo"');
    assert.equal(await evaluate('fixture.git("[data-git=branches]").hidden'), true);
    await clickGit(gitKey('folder'));
    await assistant.tick();
    await expectOpened(bravo.cwd);
    assert.equal(git('branch', '--show-current'), 'feature/search');
    results.push(stage);

    stage = 'first-usage-then-first-speed';
    const localTurn = '019cf000-0000-7000-8000-000000000078';
    await appendFile(bravo.file, JSON.stringify({ type: 'event_msg', payload: {
      type: 'task_started', turn_id: localTurn,
    } }) + '\n');
    await appendFile(bravo.file, JSON.stringify(fresh) + '\n');
    assert.deepEqual((await assistant.tick()).readings, { context: 1, speed: 0 });
    assert.equal(await visibleMetrics(), 'context,quota');
    assert.equal(await evaluate(context + '.textContent'), '80%');
    await appendFile(bravo.file, JSON.stringify({ type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'AgentMessage', id: 'initial' },
      started_at_ms: 50, completed_at_ms: 1050, content_token_count: 50,
    } }) + '\n');
    await assistant.tick();
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate(session + '.textContent'), '50.0 tok/s');
    assert.equal(await evaluate(session + '.title.includes("单段估算")'), false);
    await clickFixture(session);
    assert.match(String(await evaluate(panel + '.textContent')), /平均速度≈50\.0 tok\/s滚动峰值≈50\.0 tok\/s最近速度≈50\.0 tok\/s/);
    assert.match(String(await evaluate(panel + '.textContent')), /本轮已用时进行中/);
    assert.equal(await evaluate(ui('.tag') + '.textContent'), '回复片段 · 速度估算');
    assert.doesNotMatch(String(await evaluate(panel + '.textContent')), /单段估算|等待同一模型|满 2 段/);
    assert.equal(await fitsComposer('.session-panel'), true);
    await appendFile(bravo.file, JSON.stringify({ type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'AgentMessage', id: 'first' },
      started_at_ms: 1100, completed_at_ms: 3100, content_token_count: 90,
    } }) + '\n');
    assert.deepEqual((await assistant.tick()).readings, { context: 1, speed: 1 });
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate(session + '.textContent'), '45.0 tok/s');
    assert.equal(await evaluate(ui('.tag') + '.textContent'), '回复片段 · 速度估算');
    assert.equal(await evaluate(session + '.title.includes("单段估算")'), false);
    assert.equal(await fitsComposer('.session-panel'), true);
    assert.equal(await evaluate(chart + '.getAttribute("aria-valuemax")'), '2');
    assert.match(String(await evaluate(panel + '.textContent')), /平均速度≈46\.7 tok\/s滚动峰值≈45\.0 tok\/s/);
    await checkPoint(2, '本段 ≈45.0 tok/s', '滚动 ≈45.0 tok/s', '用时 2.00 秒', '输出 90', '缓存 —', '本轮首 Token —');
    await chartKey('Home');
    await checkPoint(1, '本段 ≈50.0 tok/s', '滚动 —', '输出 50', '缓存 —', '本轮首 Token —');
    assert.equal(await evaluate(sessionTotal + '.textContent'), '—');
    assert.equal(await evaluate(sessionTotal + '.hasAttribute("title")'), false);
    assert.deepEqual(await detailTokens(), [['—', null], ['—', null], ['—', null]]);
    assert.doesNotMatch(String(await evaluate(panel + '.textContent')), /gpt-6|1\.16M|831 ms/);
    await clickFixture(session);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'local-first-turn-without-portal-id';
    await evaluate(`{
      const f = fixture;
      const area = f.area = document.createElement('div');
      area.dataset.appActionTimelineScroll = '';
      const footer = document.createElement('footer');
      footer.dataset.threadScrollFooter = 'true';
      const turn = document.createElement('section');
      turn.dataset.turnKey = 'local';
      turn.style.cssText = 'display:block;width:50px;height:28px';
      const key = f.key = document.createElement('div');
      key.dataset.contentSearchTurnKey = '${localTurn}';
      turn.append(key);
      area.append(turn, footer);
      const row = f.row = document.createElement('div');
      row.dataset.appActionSidebarThreadActive = 'true';
      row.dataset.appActionSidebarThreadKind = 'local';
      row.dataset.appActionSidebarThreadHostId = 'local';
      row.dataset.sidebarArchiveThreadId = '${threadB}';
      row.style.cssText = 'position:fixed;top:0;width:40px;height:20px';
      document.body.append(row, area);
      footer.append(f.root);
      delete f.portal.dataset.aboveComposerConversationId;
    }`);
    await assistant.tick();
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate(session + '.textContent'), '45.0 tok/s');
    assert.equal(await evaluate('fixture.gitHost() === null'), true);
    await evaluate(`fixture.newest = fixture.key.parentNode.cloneNode(false);
      fixture.key.parentNode.after(fixture.newest)`);
    await checkDraft();
    await evaluate('fixture.newest.remove();fixture.key.parentNode.style.display = "none"');
    await checkDraft();
    await evaluate('fixture.key.parentNode.style.display = "block";fixture.row.hidden = true');
    await checkDraft();
    await evaluate('fixture.row.hidden = false');
    assert.deepEqual((await assistant.tick()).readings, { context: 1, speed: 1 });
    await evaluate(`fixture.row.dataset.sidebarArchiveThreadId = "${threadA}"`);
    await checkDraft();
    await evaluate(`fixture.row.dataset.sidebarArchiveThreadId = "${threadB}";fixture.key.dataset.contentSearchTurnKey = "${threadA}"`);
    await checkDraft();
    await evaluate(`fixture.key.dataset.contentSearchTurnKey = "${localTurn}";fixture.root.dataset.composerPlacement="home"`);
    await checkDraft();
    await evaluate('fixture.root.dataset.composerPlacement="thread";fixture.row.dataset.appActionSidebarThreadHostId="remote"');
    await checkDraft();
    await evaluate('document.body.append(fixture.root);fixture.area.remove();fixture.row.remove()');
    await change(threadB);
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'session-snapshot-sync';
    const laterTurn = '019cf000-0000-7000-8000-000000000079';
    const used = { input_tokens: 1000, cached_input_tokens: 750, output_tokens: 50, total_tokens: 1050 };
    const appendSession = async (...rows: unknown[]) => {
      await appendFile(bravo.file, rows.map(row => JSON.stringify(row) + '\n').join(''));
      await assistant!.tick();
    };
    await appendSession(
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: localTurn, time_to_first_token_ms: 3314 } },
      { timestamp: new Date(Date.now() - 5000).toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: laterTurn } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'burst' },
        started_at_ms: 5000, completed_at_ms: 5010, content_token_count: 50 } },
      { type: 'token_usage_record', payload: { response_id: 'test-pending', turn_id: laterTurn, usage: used } },
    );
    await clickFixture(session);
    const sessionBody = async () => String(await evaluate(panel + '.textContent'));
    assert.match(await sessionBody(), /本轮已用时≈/);
    assert.match(await sessionBody(), /速度使用对数刻度/);
    assert.match(await sessionBody(), /累计 Token 和缓存命中率待同步/);
    assert.doesNotMatch(await sessionBody(), /test-pending|burst/);
    await checkPoint(3, '本段 ≈5000.0 tok/s', '滚动 ≈45.0 tok/s', '用时 10 ms', '缓存 75%');
    await appendSession(
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: used, last_token_usage: used } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: laterTurn, duration_ms: 8055, time_to_first_token_ms: 3315 } },
    );
    assert.doesNotMatch(await sessionBody(), /待同步|本轮已用时/);
    assert.match(await sessionBody(), /累计缓存命中率75%/);
    assert.match(await sessionBody(), /最近一轮用时8\.06 秒/);
    // The exact 3314.5 ms mean rounds directly to 3.31 s, never via 3315 ms.
    assert.match(await sessionBody(), /平均首 Token 延迟3\.31 秒/);
    assert.equal(await fitsComposer('.session-panel'), true);
    await clickFixture(session);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'hot-update';
    await writeFile(quotaListener, listenerSource);
    await writeFile(cacheModule, cacheSource);
    await writeFile(uiModule, closed);
    await writeFile(gitModule, gitClosed);
    await writeFile(controller, originalGit);
    const renderer = join(root, 'src/frontend/shell/desktop-renderer.ts');
    const original = await readFile(renderer, 'utf8');
    // The marker is now created before a presentation exists. Check the
    // label inside present(), once the revision and marker are verified.
    const edited = original.replace('if (bound && next.git) {',
      "marker.dataset.testBuild = next.label === 'Bravo' ? 'v2' : 'wrong'; if (bound && next.git) {");
    assert.notEqual(original, edited);
    await writeFile(renderer, edited);
    const accepted = await publish();
    assert.equal(await assistant.update(), 'updated');
    assert.equal(await cache('window.__fixtureRoot.subscribers()'), 0);
    await cache('delete window.__fixtureRoot');
    assert.equal(await assistant.update(), 'unchanged');
    assert.equal((await builds.initial()).request, accepted);
    assert.equal(await count(), 1);
    assert.equal(await revision(), 'v2');
    assert.equal(await evaluate('fixture.gitHost()?.shadowRoot === null'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'bad-worker-kept-old';
    await writeFile(renderer, 'throw new Error("test");');
    await publish();
    assert.equal(await assistant.update(), 'kept');
    assert.equal(await count(), 1);
    assert.equal(await revision(), 'v2');
    results.push(stage);

    stage = 'bad-ui-rollback';
    await writeFile(renderer, edited.replace('const scope = globalThis', 'throw new Error("fixture"); const scope = globalThis'));
    await publish();
    assert.equal(await assistant.update(), 'rolled-back');
    assert.equal((await builds.initial()).request, accepted);
    assert.equal(await count(), 1);
    assert.equal(await revision(), 'v2');
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'stop';
    await assistant.stop();
    assistant = undefined;
    assert.equal(await count(), 0);
    assert.equal(await evaluate('fixture.gitHost() === null'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    await writeFile(renderer, edited);
    // The watcher runs the full project checks on the copied source tree.
    // Retire the scripted account and task sources before publishing it.
    await writeFile(worker, originalWorker);
    await unlink(quotaFixture);
    await writeFile(taskListener, taskSource);
    await checkWatcher(root, connection, revision, count, draftOkay);
    stage = 'lost-connection-cleanup';
    const transient = await connect(connection.port, expectedPath);
    try {
      const page = await desktop(transient.rpc, 1000).attach(target);
      const reading = await page.sample();
      assert.equal(reading.threadId, threadB);
      await page.present({ revision: reading.revision, threadId: threadB, label: 'Bravo',
        git: { seq: 0, scope: 'lease-test', waiting: false, directory: bravo.cwd, folder: 'Bravo', choices: [] } });
      assert.equal(await count(), 1);
      assert.equal(await evaluate('!!fixture.gitHost()'), true);
    } finally { transient.close(); }
    for (let i = 0; i < 40 && await count() !== 0; i++) await wait(100);
    assert.equal(await count(), 0);
    assert.equal(await evaluate('fixture.gitHost() === null'), true);
    assert.equal(await draftOkay(), true);
    assert.deepEqual(await pages.list(), [target]);
    await evaluate('fixture.root.remove(); delete globalThis.fixture');
    results.push(stage);
  } finally {
    await assistant?.stop();
    link.close();
  }
}

try {
  await isolatedCheck();
  console.log(JSON.stringify({ passed: true, checks: results, latencyMs }));
} catch (error) {
  const line = error instanceof Error ? error.stack?.match(/desktop-check\.ts:(\d+):/)?.[1] : undefined;
  console.error('Desktop fixture failed at ' + stage + ' line ' + (line ?? '?') +
    ' (' + (error instanceof Error ? error.name : 'unknown') + ')');
  process.exitCode = 1;
}
