// Offline acceptance of the complete serialized bridge with synthetic bindings.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { extensionSettings } from '../../src/backend/enhancements/preferences.ts';
import { MetricAccumulator } from '../../src/backend/metrics/metrics-model.ts';
import { createTaskCenter } from '../../src/backend/task-center/index.ts';
import { summarizeLocal } from '../../src/backend/overview/local-usage-model.ts';
const require = createRequire(import.meta.url);
const {chromium} = (() => {
  try { return require('playwright'); }
  catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
})();
const browser = await chromium.launch({headless:true,chromiumSandbox:true,
  executablePath:process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const out = 'output/enhancements';
await mkdir(out,{recursive:true});
const now = Date.now();
const scope = {version:1,scope:'demo',generation:1,now};
const center = createTaskCenter(scope);
const task = {source:'local',connected:true,observed:now,started:now-720000,since:now-360000,
  completeSignals:true,canLocate:true,project:'Demo'};
const {view:tasks} = center.update(scope,[
  {...task,key:'t1',state:'approval',title:'检查构建结果',responses:4,tokens:18500},
  {...task,key:'t2',state:'tool',title:'更新使用文档',responses:2,tokens:8400},
  {...task,key:'t3',state:'completed',title:'验证工作区设置',ended:now-60000,responses:3,tokens:5200}]);
const samples = [18000,2000].map((cache,i)=>({id:'id'+i,at:now-60000+i*30000,
  input:20000,cache,model:'Demo',project:'示例项目'}));
const metrics = {...new MetricAccumulator('synthetic').snapshot(),speed:68,
  total:{input:40000,cached:20000,output:300,total:40300},trend:samples.map((s,i)=>({
    speed:64+i*4,output:150,durationMs:2410,cache:100*s.cache/s.input,turnFirstTokenMs:null}))};
const local = summarizeLocal({partial:false,turns:[],responses:samples.map(s=>({
  ...s,output:150,writes:0,child:false,compaction:false,guardian:false}))},now,now+48*3600000);
const extensions = extensionSettings();
const settings = {source:'source',local:true,channel:'main',eligible:false,phase:'idle',activeVersion:'0.5.2',
  watching:false,components:['desktop'],extensions,
  preferences:{revision:2,enabled:true,autoCheckUpdates:false,autoInstallUpdates:false}};
const errors = [];
try {
  const page = await browser.newPage({offline:true,viewport:{width:1280,height:900}});
  page.setDefaultTimeout(3500);
  page.on('pageerror', e=>{errors.push(e.message); console.error(e.message);});
  page.on('request',req=>{if(!req.url().startsWith('file:'))errors.push('unexpected request');});
  const shot = name => page.screenshot({path:join(out,name+'.png'),animations:'disabled'});
  const url = pathToFileURL(resolve('src/resource/previews/usage-overview-and-reset-radar.html')).href;
  for (const variant of ['thread','dark']) {
    await page.goto(url+'?manual&'+variant);
    // First boot the byte-for-byte production installer, including closed
    // roots, and verify its sample/present and clean remount behaviour.
    await page.evaluate(bridgeScript(45000));
    const production = await page.evaluate(data=>{
      const bridge = globalThis.__codexPowertoolsBridge;
      const {revision,threadId,quotaEpoch,ownerRevision} = bridge.sample();
      const result = bridge.present({revision,threadId,quotaEpoch,ownerRevision,quotaGeneration:1,
        label:'Demo',quota:{state:'loading'},metrics:data.metrics,
        enhancements:{version:1,verified:true,flags:data.flags,attention:1}});
      const count = document.querySelectorAll('[data-codex-powertools-nav]').length;
      bridge.dispose();
      return {count,accepted:result.accepted,remaining:document.querySelectorAll('[data-codex-powertools-nav]').length};
    },{flags:extensions.flags,metrics});
    assert.deepEqual(production,{count:1,accepted:true,remaining:0});
    // Expose the test page's shadow roots for Playwright locators only.
    await page.evaluate(bridgeScript(45000).replaceAll("mode: 'closed'", "mode: 'open'"));
    await page.evaluate(data => {
      const {settings,metrics,tasks,local} = data;
      const bridge = globalThis.__codexPowertoolsBridge;
      const quota = {state:'loading'};
      globalThis.presentDemo = (overrides = {}) => {
        const sample = bridge.sample();
        const {revision,threadId,quotaEpoch,ownerRevision,tracker,chatRequest} = sample;
        const enhancements = {version:1,verified:true,flags:settings.extensions.flags,tasks,attention:1,...overrides};
        if (chatRequest) {
          const {seq,kind} = chatRequest;
          enhancements.chat = kind === 'facts' ? {seq,facts:{}} : kind === 'list'
            ? {seq,snapshot:'test',keys:['one','two']}
            : {seq,snapshot:'test',complete:overrides.rejectPartial ? undefined : true,turns:overrides.rejectPartial ?
              [{key:'one',user:'第一轮',assistant:'不得展示'},{key:'two',user:'第二轮',assistant:'不得展示'}] :
              [{key:'two',user:'第二轮',assistant:'demo@example.org'}]};
        }
        const message = {revision,threadId,quotaEpoch,ownerRevision,quotaGeneration:1,quota,enhancements,
          ...(tracker ? {tracker:{serial:tracker.serial,quota,settings,local,localRevision:1}} : {metrics:overrides.syntheticMetrics ?? metrics,label:'Demo'})};
        return {result:bridge.present(message),sample};
      };
    },{settings,metrics,tasks,local});
    const frame = overrides=>page.evaluate(o=>presentDemo(o),overrides);
    const initial = await frame();
    assert.equal(initial.result.accepted,true);
    assert.equal(initial.sample.state,'identified');
    const draft = page.locator('[data-codex-composer-root] [contenteditable=true]').first();
    const original = await draft.innerText();
    const entry = page.locator('[data-codex-powertools-nav]');
    const speed = page.locator('[data-metric=session]');
    await speed.click();
    const session = page.locator('.session-panel');
    await session.waitFor();
    assert.match(await session.innerText(),/累计缓存命中率\s*50%/);
    const plot = session.getByRole('slider');
    assert.equal(await plot.locator('path[stroke="var(--cache-line)"]').count(),1);
    assert.match(await plot.getAttribute('aria-valuetext'),/缓存 10%/);
    await plot.press('ArrowLeft');
    assert.match(await plot.getAttribute('aria-valuetext'),/缓存 90%/);
    assert.equal(await page.locator('[data-pt-cache],[data-pt-cache-mark]').count(),0);
    assert.equal(await page.getByRole('button',{name:/缓存连续异常|缓存持续低位/}).count(),0);
    await shot(variant+'-session');
    await speed.click();
    await frame({syntheticMetrics:new MetricAccumulator('synthetic').snapshot()});
    assert.equal(await speed.isVisible(),false);
    await frame();
    const handoff = page.getByRole('button',{name:'对话导出与任务交接'});
    await handoff.click();
    await page.getByRole('button',{name:'查看生成指令'}).click();
    await page.getByText('已复核，复制生成指令').waitFor();
    await page.getByRole('button',{name:'导出 Markdown',exact:true}).click();
    await page.getByText('读取可见轮次',{exact:true}).click();
    assert.equal((await frame()).sample.chatRequest.kind,'list');
    await page.locator('.turns input').first().uncheck();
    await page.getByText('预览 Markdown',{exact:true}).click();
    assert.equal((await frame()).sample.chatRequest.kind,'facts');
    const read = (await frame()).sample.chatRequest;
    assert.deepEqual(read.keys,['two']);
    const preview = await page.locator('textarea.preview').last().inputValue();
    assert.match(preview,/第二轮/);
    assert.doesNotMatch(preview,/demo@example/);
    await shot(variant+'-handoff');
    await frame({verified:false});
    assert.equal(await page.locator('dialog[open]').count(),0);
    await frame();
    await handoff.click();
    await page.getByRole('button',{name:'导出 Markdown',exact:true}).click();
    await page.getByText('读取可见轮次',{exact:true}).click();
    await frame();
    await page.getByText('预览 Markdown',{exact:true}).click();
    await frame();
    await frame({rejectPartial:true});
    await page.getByText(/未导出任何内容/).waitFor();
    assert.equal(await page.locator('textarea.preview').count(),0);
    await page.keyboard.press('Escape');
    // Only the verified read path may be offered. A revoked or old frame
    // must also remove the previous sheet, badge and any outstanding request.
    await frame({flags:{...extensions.flags,handoff:false}});
    await page.getByRole('button',{name:'导出 Markdown',exact:true}).click();
    assert.equal(await page.getByText('查看生成指令',{exact:true}).count(),0);
    await frame({flags:{...extensions.flags,exportChat:false}});
    assert.equal(await page.locator('dialog[open]').count(),0);
    await page.getByRole('button',{name:'AI 任务交接',exact:true}).click();
    assert.equal(await page.getByText('读取可见轮次',{exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'生成交接稿',exact:true}).count(),0);
    await frame({flags:{...extensions.flags,exportChat:false,handoff:false}});
    assert.equal(await page.locator('dialog[open]').count(),0);
    await frame();
    assert.equal(await handoff.count(),1);
    await handoff.click();
    await frame({version:0});
    assert.equal(await page.locator('dialog[open]').count(),0);
    assert.equal(await handoff.count(),0);
    assert.equal(await entry.getByText('需关注 1',{exact:true}).count(),0);
    await frame({flags:{tasks:true}});
    assert.equal(await handoff.count(),0);
    await frame({flags:{...extensions.flags,sidebar:false}});
    assert.equal(await entry.getByText('需关注 1',{exact:true}).count(),0);
    await frame();
    await entry.click();
    await frame();
    const taskTab = page.getByRole('tab',{name:'任务分析'});
    await taskTab.click();
    assert.equal(await taskTab.evaluate(tab=>tab.matches(':focus-visible')),false);
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    const inset = await taskTab.evaluate(tab=>{
      if (!tab.matches('[aria-selected=true]:focus-visible') || getComputedStyle(tab).outlineStyle === 'none') return 0;
      const range = document.createRange();
      range.selectNodeContents(tab);
      const text = range.getBoundingClientRect(), box = tab.getBoundingClientRect();
      return Math.min(text.left-box.left,box.right-text.right);
    });
    assert.ok(inset >= 12,`wide task tab has only ${inset}px of room around the label`);
    const fitsNarrow = await taskTab.evaluate(tab=>{
      const root = tab.closest('[data-pt-root]'), initial = root.style.width;
      try {
        return [320,220].every(width=>{
          root.style.width = width+'px';
          return tab.parentElement.offsetWidth <= width && [...tab.parentElement.children].every(button=>
            button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight);
        });
      } finally { root.style.width = initial; }
    });
    assert.ok(fitsNarrow,'four task tabs should fit narrow dashboard containers');
    await frame();
    await page.locator('.tc-name').first().waitFor();
    await shot(variant+'-tasks');
    await entry.getByText('需关注 1',{exact:true}).click();
    await frame();
    assert.equal(await page.locator('.tc-name').count(),1);
    assert.equal(await page.locator('.tc-name').first().innerText(),'检查构建结果');
    await page.getByRole('tab',{name:'设置'}).click();
    await frame();
    assert.deepEqual(await page.locator('[id^=pt-ext-][role=switch]').evaluateAll(nodes=>nodes.map(n=>n.id)),
      ['pt-ext-tasks','pt-ext-waiting','pt-ext-sidebar','pt-ext-exportChat','pt-ext-handoff']);
    assert.equal(await page.getByText(/缓存异常检测|缓存异常主动提醒/).count(),0);
    await shot(variant+'-settings');
    await page.locator('#pt-ext-waiting').click();
    assert.equal((await frame()).sample.tracker.action,'pt:ext:waiting:0:0:2');
    await page.getByRole('tab',{name:'概览'}).click();
    await frame();
    await page.getByLabel('用量周期').selectOption('week');
    assert.equal(await page.locator('[data-pt-cache=overview]').count(),0);
    assert.equal(await page.locator('.health + .usage-breakdown .project-usage').count(),1);
    assert.match(await page.locator('.overview .metrics').innerText(),/缓存命中\s*50%/);
    await frame({flags:{...extensions.flags,tasks:false},attention:0});
    assert.equal(await page.getByRole('tab',{name:'任务分析'}).count(),0);
    await entry.click();
    assert.equal(await draft.innerText(),original);
    await page.evaluate(()=>__codexPowertoolsBridge.dispose());
    assert.equal(await entry.count(),0);
  }
  assert.deepEqual(errors,[]);
  console.log('Offline enhanced bridge: cache hit rates, export selection, masking, revocation, tasks, five switches, overview and drafts passed in both themes.');
} finally { await browser.close(); }
