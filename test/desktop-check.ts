// For the temporary, otherwise empty Owl profile from isolated-start.ps1 only.
// The editor, portals and files are artificial. No actions on user windows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, cp, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createAssistant } from '../scripts/assistant.ts';
import { project, releases } from '../scripts/releases.ts';
import { Supervisor, workerRuntime } from '../scripts/supervisor.ts';
import { connect } from '../src/transport.ts';
import { desktop } from '../src/desktop.ts';
import { exampleRows, makeSession, threadA, threadB } from './fixtures.ts';
import { makeRepo } from './git-fixtures.ts';
import { fixture } from './composer-fixture.ts';

const results: string[] = [];
const latencyMs: Record<string, number> = {};
let stage = 'profile';

// Real CLI and change watcher, restricted to copies in the temporary profile.
async function checkWatcher(root: string, home: string, port: string, revision: () => Promise<unknown>,
    count: () => Promise<unknown>, draftOkay: () => Promise<unknown>) {
  stage = 'watch-fixture';
  const files = ['scripts', 'tsconfig.json', 'node_modules/typescript', 'node_modules/@types/node', 'node_modules/undici-types'];
  for (const file of files) await cp(join(project, file), join(root, file), { recursive: true });
  await cp(join(project, 'p0'), join(root, 'p0'), {
    recursive: true, filter: path => path === join(project, 'p0') || path.endsWith('.mjs'),
  });
  const env = { ...process.env, CODEX_HOME: home, POWERTOOLS_VERIFIED_PORT: port };
  const child = (entry: string, op: string) => {
    const processHandle = spawn(process.execPath, [join(root, 'scripts', entry), op], {
      cwd: root, env, windowsHide: true, stdio: 'pipe',
    });
    let output = '';
    for (const stream of [processHandle.stdout, processHandle.stderr]) {
      stream.setEncoding('utf8').on('data', line => { output = (output + line).slice(-8000); });
    }
    return {
      processHandle,
      async seen(text: string) {
        for (let i = 0; i < 450 && processHandle.exitCode === null; i++) {
          if (output.includes(text)) return;
          await wait(100);
        }
        throw new Error('Timed out waiting for isolated child');
      },
      async finish(graceful: boolean) {
        if (processHandle.exitCode !== null || processHandle.signalCode) return;
        const exit = once(processHandle, 'exit');
        if (graceful) processHandle.stdin.end('\n');
        else processHandle.kill();
        const timeout = setTimeout(() => processHandle.kill(), 5000);
        try { await exit; } finally { clearTimeout(timeout); }
      },
    };
  };
  const cli = child('cli.ts', 'run');
  const watcher = child('update.ts', '--watch');
  try {
    stage = 'cli-ready';
    await cli.seen('"bound":1');
    await watcher.seen('正在监视');
    assert.equal(await revision(), 'v2');
    stage = 'watch-reject';
    const renderer = join(root, 'src', 'renderer.ts');
    const original = await readFile(renderer, 'utf8');
    await writeFile(renderer, original + '\nconst invalidBuild: string = 1;\n');
    await watcher.seen('未发布本次变更');
    assert.equal(await revision(), 'v2');
    assert.equal(await count(), 1);
    results.push(stage);
    stage = 'watch-publish-apply';
    await writeFile(renderer, original.replace("'v2'", "'v3'"));
    await watcher.seen('已发布');
    await cli.seen('热更新已生效');
    assert.equal(await revision(), 'v3');
    assert.equal(await count(), 1);
    assert.equal(await draftOkay(), true);
    results.push(stage);
  } finally {
    await watcher.finish(false);
    await cli.finish(true);
  }
  assert.equal(cli.processHandle.exitCode, 0);
  assert.equal(await count(), 0);
}


async function isolatedCheck() {
  const folder = await realpath(process.argv[2] ?? '');
  assert.match(relative(await realpath(tmpdir()), folder), /^codex-powertools-p0-[\da-f]{32}[\\/]profile$/i);
  const [port, expectedPath] = (await readFile(join(folder, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
  assert.match(expectedPath ?? '', /^\/devtools\/browser\/[a-f\d-]+$/i);
  const root = join(dirname(folder), 'p1-fixture');
  const home = join(root, 'test-home');
  await mkdir(root);
  await cp(join(project, 'src'), join(root, 'src'), { recursive: true });
  // Use tests from the same point in time as the copied renderer. A later
  // edit during the click checks must not change the watcher test suite.
  await cp(join(project, 'test'), join(root, 'test'), { recursive: true });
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
  const uiModule = join(root, 'src', 'metrics-ui.ts');
  const closed = await readFile(uiModule, 'utf8');
  await writeFile(uiModule, closed.replace("mode: 'closed'", "mode: 'open'"));
  const gitModule = join(root, 'src', 'git-ui.ts');
  const gitClosed = await readFile(gitModule, 'utf8');
  await writeFile(gitModule, gitClosed.replace("mode: 'closed'", "mode: 'open'"));
  // Record the bound folder in this disposable profile instead of opening Explorer.
  const controller = join(root, 'src', 'git-controller.ts');
  const originalGit = await readFile(controller, 'utf8');
  const opened = join(home, 'opened-folder.txt');
  const stub = 'async (path: string) => (await import("node:fs/promises")).writeFile(' + JSON.stringify(opened) + ',path)';
  const withSpy = originalGit.replace('open = openDirectory', 'open = ' + stub);
  assert.notEqual(withSpy, originalGit);
  await writeFile(controller, withSpy);
  // In the temporary build only, exercise the real watcher and service with
  // deterministic responses. There is no app-server, login or network here.
  const worker = join(root, 'src', 'worker.ts');
  const originalWorker = await readFile(worker, 'utf8');
  const fixtureNow = Math.floor(Date.now() / 1000);
  const releaseQuota = join(root, 'complete-initial-lookup');
  const releaseOldAccount = join(root, 'release-old-account-response');
  // The empty app can finish connecting while a mouse test is in progress.
  // Give the disposable quota listener its own event name so startup events
  // cannot advance the scripted responses between a click and its assertion.
  const quotaListener = join(root, 'src', 'desktop-quota.ts');
  const listenerSource = await readFile(quotaListener, 'utf8');
  const isolatedListener = listenerSource.replaceAll("'message', receive", "'fixture-account-message', receive");
  assert.notEqual(isolatedListener, listenerSource);
  await writeFile(quotaListener, isolatedListener);
  await writeFile(worker, originalWorker.replace("from './quota-source.ts'", "from './quota-fixture.ts'"));
  await writeFile(join(root, 'src', 'quota-fixture.ts'), `
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createQuotaSource as original } from './quota-source.ts';
import type { QuotaSource, QuotaResult } from './quota.ts';
export function createQuotaSource(home: string, _isolated: boolean, bindingSalt?: string): QuotaSource {
  let index = 0;
  const now = ${fixtureNow};
  const week = { minutes: 10080, remaining: 76, resetsAt: now + 302400 };
  const responses: QuotaResult[] = [
    { state: 'ready', windows: [{ minutes: 300, remaining: 61, resetsAt: now + 3600 }, { ...week, remaining: 35 }] },
    { state: 'ready', windows: [week] },
    { state: 'ready', windows: [{ ...week, remaining: 12 }] }, // delayed old account
    { state: 'ready', windows: [week] }, // new account, same displayed percentage as the old ring
    { state: 'signed-out' }, { state: 'network' },
    { state: 'ready', windows: [{ minutes: 15, remaining: 0, resetsAt: null }] },
  ];
  const gate = ${JSON.stringify(releaseOldAccount)};
  const binding = () => createHash('sha256').update(bindingSalt + (index >= 4 ? ':fixture-second' : ':fixture-only')).digest('hex');
  return { ...original(home, true), binding, async read() {
    const i = index++;
    for (let n = 0; !i && n < 160 && !existsSync(${JSON.stringify(releaseQuota)}); n++)
      await new Promise(resolve => setTimeout(resolve, 25));
    if (i === 2) {
      // Deliberately ignore cancellation so the worker has to reject the
      // stale result even after a different account has been presented.
      for (let n = 0; n < 240 && !existsSync(gate); n++) await new Promise(resolve => setTimeout(resolve, 25));
      await writeFile(gate + '.returned', 'ok');
    } else if (i > 0) await new Promise(resolve => setTimeout(resolve, 150));
    return responses[i] ?? { state: 'no-limits' };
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
    async function evaluate(expression: string) {
      const reply = await link.rpc<{ result: { value: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression, returnByValue: true, contextId: world.executionContextId,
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
        assert.equal(await live.replace(workerRuntime(new URL('../src/worker.ts', import.meta.url), connection)), 'updated');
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
    const nativeLimits = (shortUsed: number, weekUsed: number) => ({
      type: 'mcp-response', requestMethod: 'account/rateLimits/read',
      message: { id: 'fixture-only', result: { accountId: 'fixture-only', rateLimits: {
        limitId: 'codex',
        primary: { windowDurationMins: 300, usedPercent: shortUsed, resetsAt: fixtureNow + 3600 },
        secondary: { windowDurationMins: 10080, usedPercent: weekUsed, resetsAt: fixtureNow + 302400 },
      } } },
    });
    stage = 'quota-cold-desktop-pair';
    assert.equal(await evaluate(quota + '.dataset.state'), 'loading');
    const nativeStart = performance.now();
    await localMessage({ type: 'mcp-response', requestMethod: 'account/read', message: {
      id: 'fixture-account', result: { account: { type: 'chatgpt' }, userId: 'synthetic', requiresOpenaiAuth: true,
        workspaceRouting: { chatgptAccountId: 'fixture-only' } },
    } });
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
    stage = 'draft-quota-details-and-first-binding';
    await clickFixture(quota);
    assert.equal(await within(panel), true);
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
    assert.equal(await evaluate(context + '.textContent'), '53.5%');
    assert.equal(await evaluate(session + '.textContent'), '48.0 tok/s');
    assert.equal(await evaluate(session + '.title.includes("≈48.0 tok/s")'), true);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    const gaps = await evaluate(`(() => {
      const row = [fixture.rail.children[1], ...fixture.ui('.bar').children].map(el => el.getBoundingClientRect());
      return row.slice(1).map((b, i) => b.left - row[i].right);
    })()`) as number[];
    // Fractional display scaling can turn a 6px gap into 6.000008 CSS pixels.
    assert.equal(gaps.length, 3);
    for (const gap of gaps) assert.ok(Math.abs(gap - 6) < 0.05, `Expected a 6px gap, measured ${gap}px`);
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
    assert.equal(await evaluate(panel + '.textContent.includes("138,244 / 258,400")'), true);
    assert.equal(await evaluate(panel + '.textContent.includes("已压缩 1 次")'), true);
    assert.equal(await evaluate('fixture.host().shadowRoot.querySelectorAll(".share").length'), 6);
    assert.equal(await evaluate(panel + '.scrollWidth <= ' + panel + '.clientWidth'), true);
    results.push(stage);
    stage = 'in-place-data-refresh';
    const fresh = { type: 'event_msg', payload: { type: 'token_count', info: {
      model_context_window: 258400, last_token_usage: {
        input_tokens: 207900, cached_input_tokens: 170000, output_tokens: 100, total_tokens: 208000,
      },
    } } };
    await appendFile(alpha.file, JSON.stringify(fresh) + '\n');
    await assistant.tick();
    assert.equal(await evaluate(context + '.textContent'), '80.5%');
    assert.equal(await evaluate(panel + '.textContent.includes("208,000 / 258,400")'), true);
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
    assert.equal(await evaluate('Array.from(' + quota + '.querySelectorAll("circle[data-minutes]"),e=>e.dataset.minutes).join(",")'), '300,10080');
    assert.equal(await evaluate('Array.from(' + panel + '.querySelectorAll(".quota-period [role=meter]"), e => ' +
      'e.getAttribute("aria-label")+e.getAttribute("aria-valuetext")).join(",")'), '5 小时额度剩余61%,每周额度剩余35%');
    assert.equal(await evaluate(panel + '.textContent.split("重置时间").length'), 3);
    assert.equal(await evaluate(panel + '.textContent.includes("7 天匀速参考")'), true);
    assert.equal(await evaluate(panel + '.scrollWidth <= ' + panel + '.clientWidth'), true);
    const clock = ui('.quota-clock') + '.textContent';
    const reading = await evaluate(clock);
    for (let i = 0; i < 20 && await evaluate(clock) === reading; i++) await wait(120);
    assert.notEqual(await evaluate(clock), reading);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-same-account-desktop-response';
    const desktopLimits = nativeLimits(41, 66);
    const passiveStart = performance.now();
    await localMessage(desktopLimits);
    for (let i = 0; i < 50 && await quotaText() !== '59%/34%'; i++) await wait(15);
    assert.equal(await quotaText(), '59%/34%');
    latencyMs.simulatedDesktopResponse = Math.round(performance.now() - passiveStart);
    results.push(stage);
    stage = 'draft-quota-manual-single-week';
    await evaluate('fixture.root.dataset.composerPlacement = "home"');
    await checkDraft();
    assert.equal(await quotaText(), '59%/34%');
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
    for (let i = 0; i < 35 && await quotaText() !== '周76%'; i++) await wait(15);
    assert.equal(await quotaText(), '周76%');
    latencyMs.simulatedRefreshWith150msSource = Math.round(performance.now() - refreshStart);
    assert.deepEqual(await evaluate('fixture.refreshFrame'), {
      state: 'ready', text: '59%/34%', open: true, refreshing: true, disabled: true,
    });
    assert.equal(await evaluate(quota + '.getAttribute("aria-busy")'), 'false');
    assert.equal(await within(panel), true);
    assert.equal(await evaluate(ui('.quota-refresh') + '.textContent.includes("刷新中")'), false);
    assert.equal(await evaluate(quota + '.querySelectorAll("circle[data-minutes]").length'), 1);
    assert.equal(await evaluate(ui('.quota-chip .quota-center') + '.textContent'), '周');
    assert.equal(await evaluate(panel + '.textContent.includes("5 小时")'), false);
    assert.equal(await evaluate(panel + '.textContent.includes("多 26 个百分点")'), true);
    await evaluate('fixture.root.dataset.composerPlacement = "thread"');
    assert.equal((await assistant.tick()).counts.bound, 1);
    assert.equal(await quotaText(), '周76%');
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
    for (let i = 0; i < 50 && await quotaText() !== '周75%'; i++) await wait(15);
    assert.equal(await quotaText(), '周75%');
    latencyMs.simulatedUsageRing = Math.round(performance.now() - nativeChange);
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '75');
    assert.equal(await evaluate(panel + '.textContent.includes("重置时间")'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'manual-refresh-across-account-switch';
    await wait(Math.max(0, 2600 - (performance.now() - refreshStart)));
    await clickFixture(ui('.quota-refresh'));
    for (let i = 0; i < 50 && await evaluate(quota + '.getAttribute("aria-busy")') !== 'true'; i++) await wait(15);
    assert.equal(await evaluate(quota + '.getAttribute("aria-busy")'), 'true');
    await evaluate('fixture.usage.hidden = true');
    await assistant.tick();
    assert.equal(await quotaText(), '周75%');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '75');
    await localMessage({ type: 'mcp-notification', method: 'account/updated', params: { authMode: 'chatgpt' } });
    assert.equal(await quotaText(), '');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]") === null'), true);
    await evaluate(`{
      fixture.usage.setAttribute('aria-description','每周用量：剩余 76%');
      fixture.usage.hidden = false;
      fixture.stale = false;
      fixture.checkAccount = new MutationObserver(() => {
        if (/12%|75%/.test(fixture.ui('[data-metric=quota]').textContent + fixture.ui('.panel').textContent)) fixture.stale = true;
      });
      fixture.checkAccount.observe(fixture.host().shadowRoot, { childList: true, subtree: true, characterData: true });
    }`);
    for (let i = 0; i < 60 && await quotaText() !== '周76%'; i++) await wait(15);
    assert.equal(await quotaText(), '周76%');
    await evaluate('fixture.usage.setAttribute("aria-description","每周用量：剩余 12%")');
    await writeFile(releaseOldAccount, 'go');
    for (let i = 0; i < 60 && !await readFile(releaseOldAccount + '.returned', 'utf8').catch(() => ''); i++) await wait(15);
    assert.equal(await readFile(releaseOldAccount + '.returned', 'utf8'), 'ok');
    await assistant.tick();
    assert.equal(await quotaText(), '周76%');
    assert.equal(await evaluate(panel + '.querySelector("[role=meter]").getAttribute("aria-valuenow")'), '76');
    assert.equal(await evaluate('fixture.checkAccount.disconnect(); fixture.stale'), false);
    results.push(stage);
    stage = 'quota-logout-offline-and-zero';
    await setIdentity('guest');
    assert.equal(await evaluate(quota + '.dataset.state'), 'signed-out');
    assert.equal(await evaluate(panel + '.textContent.includes("未登录")'), true);
    assert.equal(await evaluate(panel + '.textContent.includes("75%")'), false);
    await evaluate('fixture.usage.remove()');
    await setIdentity('offline');
    assert.equal(await evaluate(quota + '.dataset.state'), 'network');
    assert.equal(await evaluate(panel + '.textContent.includes("检查网络")'), true);
    await setIdentity('other-user-15');
    assert.equal(await quotaText(), '15分0%');
    assert.equal(await evaluate(panel + '.textContent.includes("匀速参考")'), false);
    assert.equal(await evaluate(panel + '.textContent.includes("未提供重置时间")'), true);
    assert.equal(await evaluate(context + '.textContent'), '80.5%');
    assert.equal(await evaluate(session + '.textContent'), '48.0 tok/s');
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'quota-desktop-login-and-late-response';
    await localMessage({ type: 'mcp-notification', method: 'account/updated', params: { authMode: 'chatgpt' } });
    assert.equal(await evaluate(quota + '.dataset.state'), 'loading');
    await localMessage(desktopLimits);
    for (let i = 0; i < 50 && await evaluate(quota + '.dataset.state') === 'loading'; i++) await wait(15);
    assert.equal(await evaluate(quota + '.dataset.state'), 'no-limits');
    assert.equal(await evaluate(context + '.textContent'), '80.5%');
    assert.equal(await draftOkay(), true);
    results.push(stage);
    stage = 'session-chart';
    await clickFixture(session);
    assert.equal(await within(panel), true);
    assert.equal(await evaluate(panel + '.getBoundingClientRect().bottom < fixture.editor.getBoundingClientRect().top'), true);
    assert.equal(await evaluate(panel + '.textContent.includes("≈1.65 秒") && ' + panel + '.textContent.includes("831 ms")'), true);
    assert.equal(await evaluate('fixture.host().shadowRoot.querySelectorAll(".chart circle").length'), 32);
    await evaluate(ui('.chart') + '.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))');
    assert.equal(await evaluate(ui('.chart') + '.getAttribute("aria-valuenow")'), '15');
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
    assert.equal(narrow.counts.bound, 1);
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    await clickFixture(session);
    assert.equal(await within(panel), true);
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
    const gitMenu = gitUI('.git-menu'), find = gitUI('input');
    async function untilGit(condition: string) {
      for (let i = 0; i < 35; i++) {
        await assistant!.tick();
        if (await evaluate(condition)) return;
        await wait(100);
      }
      assert.fail('No Git state transition');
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
    assert.equal(await readFile(opened, 'utf8'), alpha.cwd);
    results.push(stage);
    stage = 'git-branch-menu';
    await clickGit(gitKey('branches'));
    await untilGit(ready);
    assert.equal(await within(gitMenu), true);
    assert.equal(await evaluate(gitMenu + '.scrollWidth <= ' + gitMenu + '.clientWidth'), true);
    assert.equal(await evaluate(gitUI('[data-current]') + '.disabled'), true);
    assert.equal(await evaluate(gitUI('[data-occupied]') + '.disabled'), true);
    assert.equal(await evaluate(gitUI('[data-occupied]') + '.textContent.includes("other worktree")'), true);
    const search = (value: string) => evaluate(find + '.value = ' + JSON.stringify(value) + ';' +
      find + '.dispatchEvent(new Event("input",{bubbles:true}))');
    await search('other worktree');
    assert.equal(await evaluate(gitUI('.git-list') + '.childElementCount'), 1);
    assert.equal(await evaluate(gitUI('[data-occupied]') + '.disabled'), true);
    await search('SEARCH');
    assert.equal(await evaluate(gitUI('.git-list') + '.childElementCount'), 1);
    assert.equal(await evaluate(feature + '.disabled'), false);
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
    stage = 'git-composer-busy';
    await evaluate('fixture.rail.lastChild.setAttribute("aria-label","停止生成")');
    await clickGit(gitKey('refresh'));
    await untilGit(gitUI('.git-status') + '.textContent.includes("执行中") && ' + feature + '.disabled');
    assert.equal(git('branch', '--show-current'), 'main');
    await evaluate('fixture.rail.lastChild.removeAttribute("aria-label")');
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
    assert.equal(await readFile(opened, 'utf8'), bravo.cwd);
    assert.equal(git('branch', '--show-current'), 'feature/search');
    results.push(stage);

    stage = 'first-usage-then-first-speed';
    await appendFile(bravo.file, JSON.stringify(fresh) + '\n');
    await assistant.tick();
    assert.equal(await visibleMetrics(), 'context,quota');
    assert.equal(await evaluate(context + '.textContent'), '80.5%');
    await appendFile(bravo.file, JSON.stringify({ type: 'event_msg', payload: {
      type: 'item_completed', item: { type: 'AgentMessage', id: 'first' },
      started_at_ms: 100, completed_at_ms: 2100, content_token_count: 90,
    } }) + '\n');
    await assistant.tick();
    assert.equal(await visibleMetrics(), 'context,session,quota');
    assert.equal(await evaluate(session + '.textContent'), '45.0 tok/s');
    assert.equal(await evaluate('fixture.inline() && fixture.nativeIntact()'), true);
    assert.equal(await draftOkay(), true);
    results.push(stage);

    stage = 'hot-update';
    await writeFile(quotaListener, listenerSource);
    await writeFile(uiModule, closed);
    await writeFile(gitModule, gitClosed);
    await writeFile(controller, originalGit);
    const renderer = join(root, 'src', 'renderer.ts');
    const original = await readFile(renderer, 'utf8');
    const edited = original.replace("marker.dataset.codexPowertools = 'p1';",
      "marker.dataset.codexPowertools = 'p1'; marker.dataset.testBuild = next.label === 'Bravo' ? 'v2' : 'wrong';");
    assert.notEqual(original, edited);
    await writeFile(renderer, edited);
    const accepted = await publish();
    assert.equal(await assistant.update(), 'updated');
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
    await checkWatcher(root, home, String(port), revision, count, draftOkay);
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
