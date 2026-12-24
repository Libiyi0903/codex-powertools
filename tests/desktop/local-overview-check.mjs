import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Only a synthetic, offline page. Use the production renderer and the real
// change/click listeners. Manual transport lets the test detect stray requests.
export async function checkLocalOverview({ page, url, panel, openOverview, radarTab, scene, shot, output }) {
  const overview = panel.locator('.overview');
  const filters = overview.locator('.filters');
  const period = overview.getByLabel('用量周期');
  const controls = panel.locator('.controls');
  const refresh = overview.locator('.filters').getByRole('button', { name:'刷新本机统计' });
  const measures = overview.getByRole('group', { name:'热力图指标' });
  const cells = overview.locator('.local-heat .heat-cell');
  const ticks = overview.locator('.heat-axis span');
  const rows = overview.locator('.health-row');
  const errors = overview.locator('details.turn-errors');
  const values = overview.locator('.metrics .metric .value');
  const scope = overview.locator('.local-scope');
  const warning = scope.locator('.warning');
  async function checkWarning(expected) {
    assert.doesNotMatch(await scope.textContent(),/尚未同步/);
    if (expected) {
      assert.equal(await warning.count(),1);
      assert.ok(await warning.isVisible());
      assert.equal(await warning.innerText(),'部分用量记录未能计入，仅显示已读取小计。');
    } else {
      assert.equal(await warning.count(),0);
      assert.doesNotMatch(await scope.textContent(),/仅显示已读取小计/);
    }
  }
  const frame = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const noRead = async () => {
    const idle = await page.evaluate(() => {
      const reading = __codexPowertoolsBridge.sample(), view = demo(reading);
      return !reading.refreshQuota && !reading.tracker.action && !view.tracker.usage && !view.tracker.local &&
        !reading.tracker.workspace && reading.tracker.localRevision === localRevision;
    });
    assert.equal(idle, true, 'no query, refresh action or duplicate private payload on local display changes');
  };
  const resize = async (width, height = 1100) => {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const box = document.querySelector('[data-codex-powertools-page]')?.getBoundingClientRect();
      return box && box.right === innerWidth && box.bottom === innerHeight;
    });
    await frame();
  };
  const capture = async name => {
    await page.mouse.move(1,1);
    const extra = await panel.locator('.scroll').evaluate(el => {
      el.scrollTop = 0;
      return el.scrollHeight - el.clientHeight;
    });
    const { width, height } = page.viewportSize();
    if (extra > 0) await resize(width, height + extra + 1);
    await shot(name);
    if (extra > 0) await resize(width,height);
  };
  const showPicker = async name => {
    await period.click();
    assert.ok(await period.evaluate(el => el.matches(':open')));
    const { x, y } = await period.boundingBox();
    const options = period.locator('option');
    assert.equal(await options.count(),6);
    const last = await options.last().boundingBox();
    assert.ok(last.x >= 0 && last.x + last.width <= page.viewportSize().width);
    await page.screenshot({path:join(output,name+'.png'),clip:{
      x:x-20,y:y-16,width:Math.min(320,page.viewportSize().width-x+20),height:last.y+last.height-y+46
    }});
    await page.keyboard.press('Escape');
    assert.ok(await panel.isVisible());
    assert.equal(await period.evaluate(el => el.matches(':open')),false);
  };
  const sampleTime = new Date('2026-12-21T19:45:00+08:00');
  await page.clock.setFixedTime(sampleTime);
  await page.setViewportSize({ width:1440, height:1100 });
  await page.goto(url + '?manual');
  await page.evaluate(() => { install(); pulse(); });
  await page.locator('#editor').fill('本机统计切换前的草稿');

  // Measure synchronous render + forced layout in Chromium. No disk scan,
  // transport, Playwright command latency or compositor timing in these samples.
  const timings = { presentMs:[], periodChangeMs:[] };
  for (let i = 0; i < 6; i++) {
    if (i) {
      await page.keyboard.press('Escape');
      assert.equal(await panel.isVisible(), false);
      await page.evaluate(() => pulse());
    }
    await openOverview();
    timings.presentMs.push(await page.evaluate(() => {
      const t = performance.now();
      pulse();
      void document.querySelector('[data-codex-powertools-page]').shadowRoot.querySelector('.scroll').scrollHeight;
      return performance.now() - t;
    }));
    assert.deepEqual(await filters.locator('select:visible').evaluateAll(nodes =>
      nodes.map(el => el.getAttribute('aria-label'))), ['用量周期']);
    assert.equal(await period.inputValue(),'cycle');
    assert.equal(await values.first().innerText(),'306');
    // Reopening after a manual change must also start on the quota window.
    if (i === 4) await period.selectOption('week');
  }
  assert.match(await overview.locator('.dial-time').innerText(),/距周限额重置/);
  await showPicker('period-light');
  assert.equal(await period.inputValue(),'cycle');
  await period.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await period.inputValue(),'today');
  await period.click();
  await period.locator('option[value=week]').click();
  assert.equal(await values.first().innerText(),'621');
  const initial = await values.allTextContents();
  assert.equal(await overview.locator('.activity').count(),0);
  assert.equal(await controls.locator(':scope > button').count(),0);
  assert.equal(await overview.locator('.filters button').count(),1);
  assert.ok(await refresh.isVisible());
  assert.equal(await page.evaluate(() => __codexPowertoolsBridge.sample().tracker.usageRevision),undefined);
  assert.equal(initial[2],'$57.32');
  assert.equal(await values.nth(1).getAttribute('title'),'17,901,500 Token');
  const cards = await overview.locator('.metrics').innerText();
  assert.match(cards,/69 轮成功\s*1 轮失败\s*621 已记录\s*重试错误 —/);
  assert.match(await values.first().getAttribute('title'),/子线程 142.*压缩 14.*自动审核 11/);
  assert.match(cards,/1770\.2万 输入 \/ 20万 输出\s*缓存命中 34\.7% \(615万\)/);
  assert.match(cards,/单次均价 \$0\.109\s*已定价 526 \/ 621 次请求/);
  assert.equal(await overview.locator('.metrics .spark').count(),3);
  assert.equal(await overview.locator('.metrics .metric').last().locator('.spark polyline').count(),2,
    'unknown charges are a gap in the fee sparkline');
  assert.equal(await rows.count(),3);
  assert.deepEqual(await rows.evaluateAll(list => list.map(n => n.querySelectorAll('.health-cell').length)), [32,32,32]);
  assert.ok(await rows.locator('[data-state="recorded"]').count() > 0);
  assert.equal(await rows.locator('[data-state="completed"],[data-state="failed"]').count(),0);
  assert.equal(await overview.locator('.turn-row .health-cell').count(),32);
  assert.equal(await overview.locator('.turn-row [data-state="failed"]').count(),1);
  assert.equal(await overview.locator('.turn-row [data-state="interrupted"]').count(),2);
  assert.equal(await overview.locator('.turn-rate').innerText(),'98.57%','69 / (69 + 1), excluding interruptions');
  assert.doesNotMatch(await overview.innerText(),/含回退前记录|逐日 ·|灰色为无观测|模型成功率|蓝色仅表示/);
  assert.match(await scope.innerText(),/实付金额以账单为准/);
  assert.equal(await overview.locator('.day-readout:visible,.health-readout:visible').count(),0);
  assert.deepEqual(await rows.locator('.rail-total').allTextContents(),['350 次','176 次','95 次']);
  assert.equal(await cells.count(),371);
  assert.deepEqual(await ticks.allTextContents(),['12/15','12/16','12/18','12/20','12/21']);
  assert.deepEqual(await cells.evaluateAll(nodes => {
    const rects = nodes.map(n => n.getBoundingClientRect());
    return [new Set(rects.map(r=>r.x)).size,new Set(rects.map(r=>r.y)).size,
      rects[0].x===rects[6].x,rects[0].y===rects[7].y,
      new Set(nodes.filter(n=>n.dataset.level).map(n=>getComputedStyle(n).backgroundColor)).size];
  }),[53,7,true,true,4]);
  await noRead();
  await capture('overview');
  await overview.locator('.usage-heat').screenshot({path:join(output,'heatmap.png')});
  await period.selectOption('today');
  await overview.locator('.usage-heat').screenshot({path:join(output,'heatmap-today.png')});
  await period.selectOption('week');
  await cells.first().press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  assert.equal(await cells.nth(8).getAttribute('tabindex'),'0');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await cells.first().getAttribute('tabindex'),'0');
  await cells.last().hover();
  assert.match(await overview.locator('.heat-tip').innerText(),/12\/21 19:18.*19:45.*30,425 Token/);

  const rail = rows.first().locator('.health-cell');
  await rail.first().press('ArrowRight');
  assert.equal(await rail.nth(1).getAttribute('tabindex'),'0');
  assert.equal(await overview.locator('.health-readout').innerText(),await rail.nth(1).getAttribute('title'));
  await rail.nth(1).press('End');
  assert.equal(await rail.last().getAttribute('tabindex'),'0');
  await rail.last().press('Home');
  assert.equal(await rail.first().getAttribute('tabindex'),'0');
  await overview.locator('.turn-row [data-state="failed"]').click();
  assert.match(await overview.locator('.health-readout').innerText(),/失败 1/);
  await errors.locator('summary').click();
  assert.equal(await errors.locator('.turn-error:visible').count(),1);
  assert.match(await errors.innerText(),/12[/-]20 16:44/);
  assert.match(await errors.innerText(),/服务繁忙/);
  assert.match(await errors.innerText(),/33\.4 s/);
  assert.doesNotMatch(await errors.innerText(),/gpt-6|custom|resp_|example\.com/);
  await capture('failure-detail');
  for (const metric of ['请求','费用','Token']) {
    const button = measures.getByRole('button',{name:metric, exact:true});
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'true');
    assert.equal(await errors.locator('.turn-error:visible').count(),1,'heat controls retain open details');
    assert.equal(await cells.count(),371);
    assert.equal(await cells.filter({visible:true}).count(),371);
    assert.equal(await overview.locator('.local-heat [data-state="empty"]').count(),299);
    assert.equal(await overview.locator('.local-heat [data-state="unpriced"]').count(), metric==='费用'?11:0);
    await cells.first().press('End');
    const detail = await overview.locator('.day-readout').innerText();
    assert.equal(detail,await cells.last().getAttribute('aria-label'));
    assert.match(detail,metric==='费用'?/估算 \$0\.0029/:metric==='请求'?/2 次请求/:/30,425 Token/);
    if (metric==='费用') await capture('cost-coverage');
  }
  await errors.locator('summary').click();
  assert.equal(await overview.getByRole('button',{name:'刷新工作空间用量'}).count(),0);
  assert.deepEqual(await values.allTextContents(),initial);
  await noRead();
  await period.evaluate(el => {
    let t;
    el.addEventListener('change',() => { t = performance.now(); },true);
    el.addEventListener('change',() => {
      void el.getRootNode().querySelector('.scroll').scrollHeight;
      window.switchTime = performance.now()-t;
    });
  });
  for (let run=0; run<4; run++) {
    for (const [key,requests] of [['month','2,727'],['cycle','306'],['today','159'],
      ['24h','173'],['latest','621'],['week','621']]) {
      await period.selectOption(key);
      timings.periodChangeMs.push(await page.evaluate(() => window.switchTime));
      assert.equal(await values.first().innerText(),requests,key);
      assert.equal(await cells.count(),371,key);
      if (key==='today') assert.deepEqual(await ticks.allTextContents(),['00:00','04:53','09:50','14:47','19:41']);
    }
    await noRead();
  }
  for (const samples of Object.values(timings)) assert.ok(samples.every(t => Number.isFinite(t) && t>=0));
  assert.deepEqual(await values.allTextContents(),initial);
  await radarTab.click();
  assert.equal(await refresh.isVisible(),false);
  assert.ok(await panel.locator('.hero .signal').getByRole('button',{name:'同步雷达'}).isVisible());
  assert.equal(await overview.isVisible(),false);
  await radarTab.press('ArrowLeft');
  await refresh.evaluate(el => el.click());
  await noRead();
  // A lagging projection alone is not evidence of a lost response. A known
  // gap three days ago should affect only the ranges containing that day.
  await scene('local-lag');
  await checkWarning(false);
  assert.deepEqual(await values.allTextContents(),initial);
  await capture('index-lag');
  await scene('local-gap');
  await checkWarning(true);
  assert.deepEqual(await values.allTextContents(),initial);
  await capture('missing-usage');
  for (const [key,hasGap] of [['today',false],['month',true],['24h',false],
    ['latest',true],['cycle',false],['week',true]]) {
    await period.selectOption(key);
    await checkWarning(hasGap);
  }
  await measures.getByRole('button',{name:'请求'}).click();
  await checkWarning(true);
  await measures.getByRole('button',{name:'Token'}).click();
  await noRead();
  // The next local refresh returns a complete snapshot for the same period.
  await refresh.click();
  assert.ok(await refresh.isDisabled());
  assert.deepEqual(await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge, a = bridge.sample();
    scenario.value = 'scheduled';
    if (a.tracker.action==='local') localRevision++;
    bridge.present(demo(a));
    const b = bridge.sample();
    return [a.tracker.action,!!a.refreshQuota,!!b.tracker.action];
  }),['local',false,false]);
  await checkWarning(false);
  assert.deepEqual(await values.allTextContents(),initial);
  await noRead();

  // Scenario switches send summary revisions through the same bridge.
  await period.selectOption('cycle');
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge, view = demo(bridge.sample());
    view.tracker.quota.windows[1].resetsAt++;
    bridge.present(view);
  });
  assert.deepEqual(await values.allTextContents(),['—','—','—'],'old window must not fill a new cycle');
  await scene('no-week');
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.equal(await cells.count(),0);
  await period.selectOption('week');
  await scene('partial');
  assert.deepEqual(await values.allTextContents(),initial);
  await checkWarning(false);
  // Partial observations must not look like verified zeros, and an unknown
  // model must not produce a synthetic zero-dollar estimate.
  const { summarizeLocal } = await import('../../src/backend/overview/local-usage-model.ts');
  async function substitute(responses, partial, coverage = {}, split = false) {
    const sample = summarizeLocal({ responses, turns:[], partial, ...coverage },sampleTime.getTime(),undefined,split);
    await page.evaluate(local => {
      const bridge = __codexPowertoolsBridge;
      localRevision++;
      const view = demo(bridge.sample());
      view.tracker.local = local;
      bridge.present(view);
    }, sample);
  }
  for (const coverage of [{ unscoped:true },{ projectionLag:true },{ noFiles:true }]) {
    await substitute([],true,coverage);
    await checkWarning(false);
    assert.deepEqual(await values.allTextContents(),['—','—','—']);
    assert.doesNotMatch(await overview.locator('.turn-counts').innerText(),/0/);
    assert.doesNotMatch(await overview.locator('.metrics').innerText(),/0 轮|0 已记录/);
  }
  const last = sampleTime.getTime()-1;
  // Older workers may still include per-origin summaries. Always use the combined ranges.
  const mixed = ['desktop','cli','unknown'].map((origin,i) => ({
    origin, at:last-i*86_400_000, model:'custom', input:100*(i+1), output:10,
    cache:0, writes:0, child:false, compaction:false, guardian:false,
  }));
  await substitute(mixed,false,{},true);
  assert.equal(await filters.getByLabel('本机用量来源').count(),0);
  assert.doesNotMatch(await scope.innerText(),/来源未知/);
  assert.deepEqual(await values.allTextContents(),['3','630','—']);
  await period.selectOption('today');
  assert.deepEqual(await values.allTextContents(),['1','110','—']);
  await period.selectOption('week');
  assert.deepEqual(await values.allTextContents(),['3','630','—']);
  await substitute([],false,{ pendingUsageAt:[last] });
  await checkWarning(false);
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  await substitute([],true,{ missingUsageAt:[last], projectionLag:true });
  await checkWarning(true);
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  await substitute([],false);
  await checkWarning(false);
  assert.deepEqual(await values.allTextContents(),['0','0','—']);
  assert.match(await overview.locator('.metrics').innerText(),/缓存命中 —/);
  await substitute([{ at:last, model:'gpt-6.3-astra', input:1000, output:100,
    cache:859, writes:0, child:false, compaction:false, guardian:false }],false);
  assert.match(await overview.locator('.metrics').innerText(),/缓存命中 85\.9% \(859\)/);
  assert.equal(await overview.locator('.unpriced').count(),0);
  assert.match(await overview.locator('.metric').last().innerText(),/单次均价 \$/);
  await substitute([{ at:sampleTime.getTime()-1000, model:'custom', input:40, output:10,
    cache:0, writes:0, child:false, compaction:false, guardian:false }],false);
  assert.deepEqual(await values.allTextContents(),['1','50','—']);
  assert.equal(await overview.locator('.turn-rate').innerText(),'—');
  await measures.getByRole('button',{name:'费用'}).click();
  assert.equal(await cells.last().getAttribute('data-state'),'unpriced');
  const zero = { at:last, input:0, output:0, cache:0, writes:0, child:false, compaction:false, guardian:false };
  await substitute([{...zero,model:'gpt-6.3-astra'},{...zero,model:'custom'}],false);
  assert.equal(await cells.last().getAttribute('data-state'),'partial');
  assert.match(await cells.last().getAttribute('aria-label'),/估算 \$0\.00 · 已定价 1 \/ 2/);
  await substitute([{...zero,model:'gpt-6.3-astra'}],false);
  assert.equal(await cells.last().getAttribute('data-state'),'known');
  assert.equal(await cells.first().getAttribute('data-state'),'empty');
  await measures.getByRole('button',{name:'Token'}).click();
  await scene('offline');
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.equal(await rows.count(),0);
  await page.clock.setFixedTime(new Date(sampleTime.getTime()+3000));
  await scene('identity');
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.ok(await refresh.isDisabled(),'local statistics require a verified account');
  assert.equal(await errors.count(),0);
  await scene('scheduled');
  assert.deepEqual(await values.allTextContents(),initial);
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge, current = bridge.sample();
    const stale = demo({...current,tracker:{...current.tracker,localRevision:undefined,usageRevision:undefined}});
    const replacement = demo(current);
    replacement.quotaGeneration=1;
    replacement.tracker.quota={state:'identity'};
    replacement.tracker.personal=undefined;
    bridge.present(replacement);
    bridge.present(stale);
  });
  assert.deepEqual(await values.allTextContents(),['—','—','—'],'revoked member has no visible local totals');
  assert.equal(await rows.count(),0);
  assert.doesNotMatch(await overview.textContent(),/gpt-6|17,901,500|57\.32|服务繁忙/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#editor').textContent(),'本机统计切换前的草稿');

  // Automatic mock transport, dark mode and narrow main panes.
  await page.goto(url+'?dark');
  await openOverview();
  await rows.first().waitFor();
  await capture('dark');
  await showPicker('period-dark');
  await page.click('#theme');
  await page.locator('aside').evaluate(n => { n.hidden=true; });
  for (const width of [320,390,480,620,768,900,1040,1440]) {
    await resize(width);
    assert.equal((await panel.boundingBox()).width,width);
    if (width === 320) await showPicker('period-narrow');
    await period.selectOption('month');
    await errors.locator('summary').click();
    const clipped=await panel.locator('[data-pt-root]').evaluate(root=>[...root.querySelectorAll(
      '.toolbar,.scroll,.cycle,.metric,.health,.health-row,.turn-row,.usage-heat,.local-heat,.turn-error,.local-scope'
    )].filter(node=>node.scrollWidth>node.clientWidth+1).map(node=>node.className));
    assert.deepEqual(clipped,[],'local overview clipped at '+width);
    if (width===390||width===1040) await capture('overview-'+width);
    await errors.locator('summary').click();
    await period.selectOption('week');
  }
  await writeFile(join(output,'render-times.json'),JSON.stringify(timings,null,2)+'\n');
  console.log('Offline local overview verified: combined usage, six ranges, pricing gaps, health, errors, revocation and eight widths.',timings);
}
