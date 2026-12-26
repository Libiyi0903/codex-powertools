import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { bridgeScript } from '../../src/adapters/desktop/desktop-page-bridge.ts';
import { sessionHandoffFactorySource } from '../../src/backend/session-handoff/session.ts';
import { mountSessionHandoff } from '../../src/frontend/session-handoff/panel.ts';

const install = `const create = ${sessionHandoffFactorySource()}; const mount = (${mountSessionHandoff.toString()});`;
test('serialized entry points are standalone and no private channel is attached to regular polling', () => {
  assert.equal(runInNewContext(install + 'typeof mount + ":" + typeof create;'), 'function:function');
  assert.doesNotMatch(install, /innerHTML|localStorage|sessionStorage|indexedDB|console\.|readText|execCommand|createObjectURL|fetch\(/);
});

// Optional, like tests/desktop/split-check.mjs. Uses a temporary blank offline profile and fake sinks.
// No clipboard, file picker, application account, native IPC or AI calls are exercised here.
test('offline Chromium · manual mode, review, keyboard, narrow panel, binding cleanup and single confirmation',
  { skip: process.env.HANDOFF_OFFLINE_BROWSER !== '1' }, async t => {
    const require = createRequire(import.meta.url);
    const { chromium } = (() => {
      try { return require('playwright'); }
      catch { return require(join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')); }
    })();
    const executablePath = process.env.CHROME_PATH || [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Bin/chrome.exe'),
    ].find(path => existsSync(path));
    const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
      args: ['--disable-background-networking', '--no-first-run'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 760 }, colorScheme: 'dark' });
    page.setDefaultTimeout(3200);
    let errors = 0, network = 0;
    page.on('pageerror', () => errors++);
    page.on('request', () => network++);
    await page.setContent('<!doctype html><style>:root{color-scheme:light dark}</style><input id="native" value="draft"><main></main>');
    await page.evaluate(bridgeScript(30000));
    await page.addScriptTag({ content: install + `
      const root = document.querySelector('main');
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function(init) {
        return attach.call(this, root.contains(this) || !this.isConnected ? {mode:'open'} : init);
      };
      const counts = {copy:0, save:0, create:0, send:0, fill:0};
      const sinks = {
        copy:async text => { if(text.includes('MOCK_SENTINEL')) throw Error('unsafe output'); counts.copy++; return 'done'; },
        save:async text => { counts.save++; return 'cancelled'; }
      };
      const manual = create();
      const first = mount(root, manual, sinks);
      const source = {version:1, scope:'space-member', generation:1, window:'w1', pane:'p1', project:'example', thread:'source'};
      const route = {scope:source.scope, generation:1, window:'w2', pane:'p2', project:'example', route:'r',
        workspaceLabel:'示例工作空间', projectLabel:'示例项目'};
      const target = {...route,draft:'draft'};
      let text = '', invalidate;
      const fake = {
        capabilities:{prefill:true,send:true}, current:()=>source, onInvalidate:fn=>{invalidate=fn;return ()=>{}},
        claim:()=>true, settle:()=>{},
        destination: async req=>({...req,route}),
        create: async req=>{counts.create++;return {...req,target,state:'created'}},
        inspect: async (req,to,expected)=>({...req,target,exact:text===expected,stamp:'a',attachments:0,queued:0,typing:false,idle:true}),
        fill: async (req,to,stamp,value)=>{text=value;counts.fill++;return {...req,target,state:'written'}},
        send: async req=>{counts.send++;return {...req,target,state:'started',matched:true,thread:'target',turn:'new'}}
      };
    ` });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const check = page.getByRole('checkbox', { name: '我已逐项复核' });
    const readCounts = () => page.evaluate('({...counts})');
    const noOverflow = async () => assert.ok(await page.evaluate(() =>
      document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await noOverflow();
    await button('查看生成指令').evaluate((node: HTMLButtonElement) => node.click());
    assert.equal(await button('已复核，复制生成指令').count(), 0);
    await button('查看生成指令').click();
    await button('已复核，复制生成指令').click();
    await page.getByLabel('粘贴原会话的交接稿').fill('manual token=MOCK_SENTINEL');
    await button('导入并复查').click();
    assert.equal(await button('复制交接内容').isEnabled(), false);
    const editor = page.getByRole('textbox', { name: '交接稿', exact: true });
    assert.doesNotMatch(await editor.inputValue(), /MOCK_SENTINEL/);
    await check.click();
    await editor.fill('edited <img src=x onerror=alert(1)> secret=MOCK_SENTINEL');
    assert.equal(await button('复制交接内容').isEnabled(), false);
    await page.getByLabel('用途').press('ArrowDown');
    await page.getByLabel('用途').press('ArrowDown');
    assert.equal(await page.getByLabel('用途').inputValue(), 'external');
    assert.match(await editor.inputValue(), /edited/);
    assert.doesNotMatch(await editor.inputValue(), /manual|MOCK_SENTINEL/);
    await check.click();
    await button('复制交接内容').click();
    await button('导出 Markdown').click();
    const raw = ['PT-第二轮', 'SESSION_TOKEN=MOCK_Q', 'someone@example.test', 'alice.bob+tag@corp.internal',
      'dev@sub.local', 'ops@10.1.2.3', 'C:\\Users\\someone\\hidden\\demo.ts', 'https://git.internal/dev/repo'].join('\n');
    for (const user of ['first', 'second']) {
      await page.getByLabel('用户消息').fill(user);
      await page.getByLabel('最终回复').fill(user === 'first' ? 'answer' : raw);
      await button('添加一轮').click();
    }
    await page.getByRole('checkbox', { name: '第 1 轮' }).click();
    await button('预览 Markdown').click();
    const preview = page.getByLabel('Markdown 预览');
    const markdown = await preview.inputValue();
    assert.match(markdown, /second/);
    assert.match(markdown, /https:\/\/git\.internal\/dev\/repo/);
    assert.doesNotMatch(markdown, /first|@|someone|MOCK_Q/);
    await page.getByLabel('用途').press('ArrowDown');
    assert.equal(await page.getByLabel('用途').inputValue(), 'external');
    const switched = await preview.inputValue();
    assert.doesNotMatch(switched, /@|someone|git\.internal|MOCK_Q/);
    assert.equal(switched.match(/〔身份〕/g)?.length, 4);
    assert.equal(await page.getByText(/本次已隐藏.*身份/).isVisible(), true);
    await button('预览 Markdown').click();
    assert.equal(await preview.inputValue(), switched);
    assert.equal(await page.getByText(/本次已隐藏.*身份/).isVisible(), true);
    await preview.fill(raw);
    await button('复查编辑').click();
    assert.equal(await preview.inputValue(), 'PT-第二轮\n〔凭据〕\n〔身份〕\n〔身份〕\n〔身份〕\n〔身份〕\n〔路径〕\n〔链接〕');
    assert.equal(await page.getByText(/本次已隐藏.*身份/).isVisible(), true);
    await check.click();
    await button('另存为…').click();
    assert.match(await page.getByRole('status').textContent(), /已取消/);
    await noOverflow();
    await button('关闭并放弃').click();
    assert.equal(await page.locator('main > *').count(), 0);
    assert.deepEqual(await readCounts(), { copy: 2, save: 1, create: 0, send: 0, fill: 0 });

    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate('mount(root,create(fake),sinks);true');
    await page.getByLabel('粘贴原会话的交接稿').fill('执行样本');
    await button('导入并复查').click();
    await check.click();
    await button('创建并开始执行…').click();
    const dialog = page.getByRole('dialog');
    assert.ok(await dialog.isVisible());
    assert.ok(await dialog.getByText('示例项目', { exact: false }).isVisible());
    assert.equal(await dialog.getByRole('button', { name: '取消' }).evaluate((n: HTMLElement) => n.matches(':focus')), true);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
    assert.equal((await readCounts()).create, 0);
    await button('创建新对话（仅预填）').click();
    assert.equal((await readCounts()).send, 0);
    await button('开始执行…').click();
    await noOverflow();
    await button('确认发送并开始执行').press('Enter');
    assert.deepEqual(await readCounts(), { copy: 2, save: 1, create: 1, send: 1, fill: 1 });
    await page.evaluate('invalidate()');
    assert.equal(await page.locator('main > *').count(), 0);
    assert.equal(await page.locator('#native').inputValue(), 'draft');
    assert.equal(errors, 0);
    assert.equal(network, 0);
  });
