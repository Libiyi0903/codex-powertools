import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DesktopQuietPeriod } from '../../src/backend/maintenance/idle-update.ts';
import { createTaskCenter, type Observation, type TaskView } from '../../src/backend/task-center/index.ts';
import { mountTaskCenter } from '../../src/frontend/task-center/index.ts';
import { tempdir } from '../fixtures/metrics-fixtures.ts';

const scope = {version:1,scope:'private-scope',generation:2,now:310000} as const;
const parent: Observation = {key:'secret-turn',source:'local',state:'running',observed:scope.now,
  since:0,started:0,connected:true,completeSignals:true,canLocate:true,title:'构建检查',project:'示例',
  plan:{done:1,total:2},tokens:100,responses:1};
const child: Observation = {...parent,key:'secret-child',title:'核对引用',state:'approval',
  source:'dot',parent:parent.key,canLocate:false,tokens:40};
const other: Observation = {...parent,key:'secret-other',title:'<em>测试</em>',project:'C:\\private\\folder',
  tokens:undefined,responses:undefined,canLocate:false};

test('the isolated page receives no binding, task, response, tool or storage keys', () => {
  const center = createTaskCenter(scope);
  const {view} = center.update(scope,[{...parent,proof:{
    tools:[{id:'secret-command',start:0,end:500}],usage:[{id:'secret-response',input:95,output:5}]}},
    child,{...other,title:'<img onerror=fail>'}]);
  assert.doesNotMatch(JSON.stringify(view),/secret-|private|expires|durationMs/);
  assert.equal(view.rows[1]?.project,'未归属');
  const source = mountTaskCenter.toString();
  assert.doesNotMatch(source,/innerHTML|fetch\(|setInterval\(|localStorage|sessionStorage|postMessage\(/);
  assert.equal(typeof runInNewContext('(' + source + ')'),'function');
});

test('new task snapshots, scoped deltas, withdrawal and disposal never participate in update authorization', () => {
  const baseline = new DesktopQuietPeriod(), parallel = new DesktopQuietPeriod();
  const center = createTaskCenter(scope);
  for (let t = 0; t <= 80000; t += 5000) {
    const reading = {state: t === 40000 ? 'busy' as const : 'idle' as const,generation:1};
    baseline.observe(reading,t);
    const at = scope.now + t;
    const current = {...scope,now:at};
    const {view} = center.update(current,[{...parent,observed:at},{...child,observed:at}],{mode:'delta'});
    assert.equal(view.sidebarCount,1);
    parallel.observe(reading,t);
    assert.deepEqual([parallel.ready(t),parallel.elapsed],[baseline.ready(t),baseline.elapsed]);
    if (t === 30000) assert.ok(parallel.ready(t));
  }
  const now = {...scope,now:scope.now + 80000};
  const before = center.update(now,[],{mode:'delta'}).view;
  const handle = before.rows[0]!.children[0]!.handle;
  assert.deepEqual(center.resolve(now,handle),{key:parent.key,source:'local'});
  assert.equal(center.update(now,[],{enabled:false}).view.status,'off');
  assert.equal(center.resolve(now,handle),null);
  assert.equal(center.update(now,[parent]).view.rows.length,0);
  assert.equal(parallel.elapsed,baseline.elapsed);
});

test('late results from a prior workspace or member cannot populate another binding', () => {
  for (const current of [{...scope,scope:'new-workspace'},{...scope,scope:'new-member'},{...scope,generation:9}]) {
    const old = createTaskCenter(scope);
    const handle = old.update(scope,[parent]).view.rows[0]!.handle;
    old.dispose();
    const next = createTaskCenter(current);
    assert.equal(next.resolve(current,handle),null);
    const {view} = next.update(current,[{...parent,proof:{binding:scope}},child]);
    assert.equal(view.rows.length,1);
    assert.equal(view.rows[0]?.relation,'uncertain');
    assert.equal(view.totals.excluded,1);
    assert.equal(view.sidebarCount,0);
    assert.equal(old.update(scope,[parent,child]).view.status,'identity');
  }
});

// This function is evaluated in a fresh offline document by --dump-dom. No
// CDP port, existing browser profile, app, real account, or fixture server.
async function verifyPage(mount: typeof mountTaskCenter, view: TaskView, quiet: TaskView, off: TaskView) {
  const check = (ok: unknown, label: string) => { if (!ok) throw new Error(label); };
  const draft = document.querySelector('textarea')!;
  const root = document.querySelector('main')!;
  const sidebar = document.querySelector('aside')!;
  const find = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const button = (selector: string) => find<HTMLButtonElement>(selector);
  const filter = (name: string) => find<HTMLSelectElement>('select[aria-label="' + name + '"]');
  let opens = 0;
  const lookups: string[] = [];
  const ui = mount(root,{openAttention(){ opens++; },locate(handle){lookups.push(handle);return false;}});
  draft.focus();
  ui.update(quiet,sidebar);
  check(!sidebar.children.length && document.activeElement === draft,'no idle badge or focus theft');
  ui.update(view,sidebar);
  check(sidebar.textContent === '需关注 1' && sidebar.children.length === 1,'one alert');
  check(root.innerText.includes('2 窗口') && root.innerText.includes('3 窗格') &&
    root.innerText.includes('部分可见'),'coverage');
  check(!root.querySelector('img') && root.textContent!.includes('<img onerror=fail>'),'text only');
  const arrow = button('.tc-arrow');
  arrow.focus();
  arrow.click();
  check(arrow.getAttribute('aria-expanded') === 'true' && !lookups.length,'arrow never locates');
  check(root.innerText.includes('含子任务') && root.innerText.includes('140') &&
    root.innerText.includes('计划内完成 1 / 2'),'details');
  ui.update({...view,rows:[...view.rows].reverse()},sidebar);
  check(document.activeElement === arrow && arrow.getAttribute('aria-expanded') === 'true','updated focus');
  const first = button('.tc-name');
  first.click();
  await Promise.resolve();
  check(lookups.length === 1 && lookups[0] === view.rows[0]!.handle && root.innerText.includes('未能安全定位'),'safe action');
  button('.tc-children .tc-name').click();
  check(lookups[1] === view.rows[0]!.children[0]!.handle,'parent fallback with child handle');
  filter('来源').value = 'dot';
  filter('来源').dispatchEvent(new Event('change'));
  check(root.querySelectorAll('.tc-list>.tc-entry').length === 1,'filter descendant');
  (sidebar.firstElementChild as HTMLElement).click();
  check(opens === 1 && filter('范围').value === 'attention' && filter('来源').value === 'all','attention filter');
  for (const width of [930,580,300]) for (const dark of [true,false]) {
    root.classList.toggle('dark',dark);
    root.style.width = width + 'px';
    check(root.scrollWidth <= root.clientWidth && find('.pt-tasks').scrollWidth <= width,'layout-' + width);
    for (const row of root.querySelectorAll<HTMLElement>('.tc-grid')) {
      check(row.scrollWidth <= row.clientWidth,'row overflow-' + width);
    }
    check(getComputedStyle(find('.pt-tasks')).color !== getComputedStyle(find('.tc-entry')).backgroundColor,'contrast');
  }
  sidebar.hidden = true;
  ui.update(view,sidebar);
  check(!sidebar.children.length,'collapsed');
  sidebar.hidden = false;
  sidebar.style.width = '45px';
  ui.update(view,sidebar);
  check(!sidebar.children.length,'narrow');
  const replacement = document.createElement('aside');
  sidebar.replaceWith(replacement);
  ui.update(view,replacement);
  check(replacement.children.length === 1,'rebuilt');
  ui.update(quiet,replacement);
  check(!replacement.children.length,'withdrawn');
  ui.update({...view,status:'identity'},replacement);
  check(root.textContent === '身份待核实' && !replacement.children.length,'cleared');
  ui.update(view,replacement);
  ui.update(off,replacement);
  check(!root.children.length && !replacement.children.length,'disabled');
  ui.dispose();
  ui.update(view,replacement);
  check(!root.children.length && draft.value === '未发送的草稿','late update');
  const next = mount(root);
  next.update(view,replacement);
  check(button('.tc-name').disabled && !replacement.children.length,'no callbacks');
  next.dispose();
}

// Opt in with a local Chrome executable. An independent temporary profile
// is mandatory even on developer machines with an existing Chrome session.
const chrome = process.env.PT_TASK_CENTER_CHROME;
if (chrome) test('offline browser mounts the exact serialized page with light/dark, narrow, keyboard and teardown checks', async t => {
  const dir = await tempdir(t);
  const fixture = join(dir,'page.html');
  const shell = await readFile(new URL('../../src/frontend/shell/dashboard-shell.css',import.meta.url),'utf8');
  const {view} = createTaskCenter(scope).update(scope,[parent,child,{...other,title:'<img onerror=fail>'}],
    {coverage:{local:{status:'verified',observed:scope.now,windows:2,panes:3}}});
  const quiet = createTaskCenter(scope).update(scope,[parent]).view;
  const off = createTaskCenter(scope).update(scope,[],{enabled:false}).view;
  const data = JSON.stringify([view,quiet,off]).replaceAll('<','\\u003c');
  const html = '<!doctype html><meta charset="utf-8"><style>' + shell +
    '</style><textarea>未发送的草稿</textarea><aside></aside><main data-pt-root></main><script>(' +
    verifyPage.toString() + ')(' + mountTaskCenter.toString() + ',...' + data + ')' +
    '.then(()=>document.body.textContent="PASS",e=>document.body.textContent="FAIL "+e.message)</script>';
  await writeFile(fixture,html);
  const result = execFileSync(chrome,['--headless','--no-first-run','--no-default-browser-check','--disable-sync',
    '--disable-extensions','--disable-background-networking','--disable-component-update','--disable-gpu',
    '--host-resolver-rules=MAP * ~NOTFOUND','--user-data-dir=' + join(dir,'profile'),
    '--dump-dom',pathToFileURL(fixture).href],{encoding:'utf8',timeout:30000,windowsHide:true,stdio:'pipe'});
  assert.ok(result.includes('<body>PASS</body>'),result.match(/FAIL [^<]*/)?.[0] ?? 'page did not finish');
});
