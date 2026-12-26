import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkSegmentedControls } from './segmented-control-check.mjs';

// Only a synthetic, offline page. Use the production renderer and the real
// change/click listeners. Manual transport lets the test detect stray requests.
export async function checkLocalOverview({ page, url, panel, openOverview, radarTab, scene, shot, output }) {
  const overview = panel.locator('.overview');
  const cycle = overview.locator('.cycle');
  const time = cycle.getByRole('timer');
  const dial = cycle.locator('.dial svg');
  const filters = overview.locator('.filters');
  const range = filters.locator('.range');
  const period = overview.getByLabel('用量周期');
  const controls = panel.locator('.controls');
  const refresh = overview.locator('.cycle .signal').getByRole('button', { name:'刷新本机统计' });
  const refreshLayout = button => button.evaluate(node => {
    const rect = node.getBoundingClientRect(), icon = node.querySelector('svg').getBoundingClientRect();
    const stamp = node.previousElementSibling.getBoundingClientRect();
    return [rect.width, rect.height, icon.width, icon.height, rect.left - stamp.right,
      rect.top + rect.height / 2 - stamp.top - stamp.height / 2];
  });
  const measures = overview.getByRole('group', { name:'热力图指标' });
  const cells = overview.locator('.local-heat .heat-cell');
  const ticks = overview.locator('.heat-axis span');
  const rows = overview.locator('.health-row');
  const breakdown = overview.locator('.usage-breakdown');
  const distributions = breakdown.locator('.distribution');
  const models = breakdown.locator('.model-row');
  const projects = breakdown.locator('.project-row');
  const projectMetrics = breakdown.getByRole('group', { name:'目录用量指标' });
  const projectTicks = breakdown.locator('.project-axis span');
  const switches = panel.locator('.pill:visible');
  async function checkSwitches() {
    const styles = await switches.evaluateAll(groups => groups.map(group => {
      const track = getComputedStyle(group), slider = getComputedStyle(group,'::before');
      const active = getComputedStyle(group.querySelector('[aria-selected=true],[aria-pressed=true]'));
      return { track:[track.width,track.height,track.backgroundColor,track.border], label:[active.font,active.color],
        slider:[slider.backgroundImage,slider.boxShadow], motion:slider.transitionProperty, duration:slider.transitionDuration };
    }));
    assert.equal(styles.length,3);
    assert.deepEqual(styles[1],styles[0],'heat and navigation switches match');
    assert.deepEqual(styles[2],styles[0],'project and navigation switches match');
    assert.match(styles[0].motion,/translate/);
    assert.notEqual(styles[0].duration,'0s');
  }
  const errors = overview.locator('details.turn-errors');
  const values = overview.locator('.metrics .metric .value');
  const requestsCard = overview.locator('.metrics .metric').first();
  const turnSummary = requestsCard.locator('.value + .detail .turn-summary');
  async function checkReset(known) {
    assert.ok(await cycle.locator('.dialbox').isVisible());
    const label = await cycle.locator('.dial-time').innerText();
    if (known) {
      assert.match(label,/距周限额重置.*2026\/12\/26 19:45 重置/s);
      assert.equal(await time.getAttribute('aria-label'),'5天00时00分');
      assert.equal(await dial.getAttribute('aria-label'),'时间进度 29%');
    } else {
      assert.match(label,/距周限额重置.*—\s*重置时间待确认/s);
      assert.equal(await time.count(),0);
      assert.equal(await dial.getAttribute('aria-label'),'时间进度 —');
      assert.doesNotMatch(label,/2026\/12\/26|5天/);
    }
  }
  const scope = overview.locator('.local-scope');
  const notice = overview.locator('.cycle-notice');
  async function checkCycleVisibility(empty) {
    assert.equal(await notice.isVisible(),empty);
    assert.ok(await period.isVisible() && await refresh.isVisible());
    for (const section of ['.metrics','.local-scope','.usage-heat','.health','.usage-breakdown']) {
      assert.equal(await overview.locator(section).isVisible(),!empty,section);
    }
    assert.equal(await cells.count(),empty ? 0 : 371);
    if (empty) {
      assert.equal(await rows.count(),0);
      assert.equal(await breakdown.textContent(),'');
      assert.equal(await scope.textContent(),'');
    }
  }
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
  assert.equal(await cycle.locator('.signal > span').innerText(),'本机记录');
  assert.equal(await cycle.locator('h2').innerText(),'Codex 用量概览');
  assert.equal(await period.locator('option[value=month]').textContent(),'近 30 日（含今天）');
  await checkReset(true);
  assert.equal(await time.innerText(),'5天00时00分');
  assert.deepEqual(await time.locator('small').allTextContents(),['天','时','分']);
  assert.equal(await range.innerText(),'2026/12/19 19:45 — 2026/12/21 19:45');
  await cycle.screenshot({path:join(output,'cycle-light.png')});
  await showPicker('period-light');
  assert.equal(await period.inputValue(),'cycle');
  await period.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await period.inputValue(),'today');
  assert.match(await turnSummary.innerText(),/轮次结果\s*完成 18\s*失败 0\s*中断 0/);
  await checkReset(true);
  await period.click();
  await period.locator('option[value=week]').click();
  await checkReset(true);
  assert.equal(await period.locator('option:checked').innerText(),'近 7 日（含今天）');
  assert.equal(await range.innerText(),'2026/12/15 00:00 — 2026/12/21 19:45');
  assert.equal(await values.first().innerText(),'621');
  const initial = await values.allTextContents();
  assert.equal(await overview.locator('.activity').count(),0);
  assert.deepEqual(await controls.locator(':scope > button').evaluateAll(buttons =>
    buttons.map(button => button.getAttribute('aria-label'))), ['打开右侧栏']);
  assert.equal(await filters.locator('button').count(),0);
  assert.ok(await refresh.isVisible());
  assert.match(await overview.locator('.cycle .sync-time').innerText(),/19:45 更新/);
  const layout = await refreshLayout(refresh);
  assert.deepEqual(layout,[28,28,15,15,7,0]);
  assert.equal(await page.evaluate(() => __codexPowertoolsBridge.sample().tracker.usageRevision),undefined);
  assert.deepEqual(initial,['621','17.9M','$57.32']);
  assert.equal(await values.nth(1).getAttribute('title'),'17,901,500 Token');
  const cards = await overview.locator('.metrics').innerText();
  const requestText = await requestsCard.innerText();
  assert.match(requestText,/模型请求次数\s*621\s*轮次结果/);
  assert.doesNotMatch(requestText,/已记录响应|重试错误|去重|成功/);
  assert.equal(await overview.locator('.metrics .turn-summary').count(),1);
  assert.match(await turnSummary.innerText(),/轮次结果\s*完成 69\s*失败 1\s*中断 2/);
  assert.equal(requestText.match(/621/g)?.length,1);
  assert.deepEqual(await overview.locator('.metric').evaluateAll(cards =>
    ['h2','.value','.spark'].map(selector =>
      new Set(cards.map(card=>card.querySelector(selector).getBoundingClientRect().top)).size)),[1,1,1]);
  assert.match(await overview.locator('.turn-counts').innerText(),/完成 69\s*失败 1\s*中断 2/);
  assert.match(await values.first().getAttribute('title'),/按有用量记录的响应 ID 去重.*子线程 142.*压缩 14.*自动审核 11.*未提供重试错误次数/);
  assert.match(await requestsCard.locator('.detail').getAttribute('title'),/轮次按结束时间统计/);
  assert.match(cards,/17\.7M 输入 \/ 200K 输出\s*缓存命中 34\.7% \(6\.15M\)/);
  assert.equal(await overview.locator('.metric .detail').nth(1).getAttribute('title'),
    '输入 17,701,500，其中缓存读取 6,149,700。输出 200,000。');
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
  assert.deepEqual(await ticks.allTextContents(),['12/15 00:00','12/16','12/18','12/20','12/21 19:45']);
  assert.deepEqual(await cells.evaluateAll(nodes => {
    const rects = nodes.map(n => n.getBoundingClientRect());
    return [new Set(rects.map(r=>r.x)).size,new Set(rects.map(r=>r.y)).size,
      rects[0].x===rects[6].x,rects[0].y===rects[7].y,
      new Set(nodes.filter(n=>n.dataset.level).map(n=>getComputedStyle(n).backgroundColor)).size];
  }),[53,7,true,true,4]);
  await noRead();
  await page.emulateMedia({ reducedMotion:'no-preference' });
  await checkSwitches();
  await checkSegmentedControls({ page, panel });
  await noRead();
  await capture('overview');
  await breakdown.screenshot({path:join(output,'usage-breakdown.png')});
  assert.deepEqual(await breakdown.locator('h2').allTextContents(),['Token 分布','费用分布','按工作目录统计','模型数据']);
  assert.deepEqual(await breakdown.locator('.split-center strong').allTextContents(),[initial[1],initial[2],initial[1]]);
  assert.deepEqual(await distributions.first().locator('.split-share').allTextContents(),['54.8%','30.0%','15.2%']);
  assert.deepEqual(await distributions.last().locator('.split-share').allTextContents(),['99.3%','0.7%','—']);
  assert.equal(await distributions.last().locator('circle[stroke-dasharray]').count(),2);
  assert.equal(await models.count(),3);
  assert.equal(await breakdown.locator('.model-table ~ *').count(),0,'model card ends at the table');
  assert.deepEqual((await breakdown.locator('.model-table thead th').allTextContents()).slice(-3),
    ['平均首 Token','平均速度','滚动峰值']);
  assert.deepEqual(await models.first().locator('td').allTextContents(),
    ['350','9.81M','34%','$56.93','2.10 秒','≈58.7 tok/s','≈71.8 tok/s']);
  await distributions.first().locator('.split-item').first().press('Enter');
  assert.ok(await models.first().locator('button').evaluate(n=>n.matches(':focus')));
  assert.match(await breakdown.locator('.model-detail:visible').innerText(),
    /其中缓存.*已定价.*首 Token 样本 44 轮.*速度样本 44 段.*单一模型.*正文 Token.*滚动峰值.*中位数/s);
  await models.first().locator('button').click();
  assert.equal(await projects.count(),3);
  const projectRail = projects.first().locator('.project-rail button');
  assert.equal(await projectRail.count(),32);
  await projectRail.first().press('End');
  assert.match(await projects.first().locator('.project-readout').innerText(),/Aurora Web.*Token/);
  await projects.first().locator('.project-toggle').click();
  assert.equal(await projects.first().locator('.project-model:visible').count(),3);
  await breakdown.screenshot({path:join(output,'project-models.png')});
  for (const [metric,total] of [['请求',initial[0]],['费用',initial[2]],['Token',initial[1]]]) {
    await projectMetrics.getByRole('button',{name:metric}).click();
    assert.equal(await breakdown.locator('.project-total strong').innerText(),total);
    await checkReset(true);
    assert.equal(await measures.getByRole('button',{name:'Token'}).getAttribute('aria-pressed'),'true');
    if (metric==='费用') assert.ok(await breakdown.locator('.project-rail [data-state=unpriced]').count()>0);
    await noRead();
  }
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
  assert.match(await overview.locator('.usage-heat .heat-tip').innerText(),/12\/21 19:18.*19:45.*30,425 Token/);

  const rail = rows.first().locator('.health-cell');
  await rail.first().press('ArrowRight');
  assert.equal(await rail.nth(1).getAttribute('tabindex'),'0');
  assert.equal(await overview.locator('.health-readout').innerText(),await rail.nth(1).getAttribute('aria-label'));
  assert.equal(await rail.nth(1).getAttribute('title'),null);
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
      if (!run && key==='month') {
        assert.match(await values.first().getAttribute('title'),/2,727 次请求/);
        assert.equal(await models.first().locator('td').first().innerText(),'1,921');
        assert.equal(await rows.first().locator('.rail-total').innerText(),'1,921 次');
        assert.equal(await projects.first().locator('.split-secondary').innerText(),'1,661 次');
        assert.equal(await projects.first().locator('.project-model').first().locator('span').nth(1).innerText(),'1,173 次');
        assert.match(await turnSummary.innerText(),/完成 303\s*失败 1\s*中断 9/);
        await projectMetrics.getByRole('button',{name:'请求'}).click();
        assert.equal(await breakdown.locator('.project-total strong').innerText(),requests);
        assert.equal(await projects.first().locator('.project-toggle .split-amount').innerText(),'1,661');
        assert.equal(await projects.first().locator('.project-toggle .split-amount').getAttribute('title'),'1,661 次请求');
        await projectMetrics.getByRole('button',{name:'Token'}).click();
      }
      assert.equal(await distributions.first().locator('strong').innerText(),await values.nth(1).innerText(),key);
      assert.equal(await distributions.last().locator('strong').innerText(),await values.nth(2).innerText(),key);
      assert.equal(await cells.count(),371,key);
      await checkReset(true);
      const labels = await ticks.allTextContents();
      assert.deepEqual(await projectTicks.allTextContents(),[labels[0],labels[2],labels[4]],key+' consistent time axes');
      if (key==='24h') {
        assert.equal(await range.innerText(),'2026/12/20 19:45 — 2026/12/21 19:45');
        assert.deepEqual(labels,['12/20 19:45','01:45','07:45','13:45','12/21 19:45']);
      }
      if (key==='today') assert.deepEqual(labels,['00:00','04:56','09:52','14:48','19:45']);
      if (key==='month') assert.deepEqual(labels,['11/22 00:00','11/29','12/06','12/14','12/21 19:45']);
    }
    await noRead();
  }
  for (const samples of Object.values(timings)) assert.ok(samples.every(t => Number.isFinite(t) && t>=0));
  assert.deepEqual(await values.allTextContents(),initial);
  await radarTab.click();
  assert.equal(await refresh.isVisible(),false);
  const sync = panel.locator('.hero .signal').getByRole('button',{name:'同步雷达'});
  assert.ok(await sync.isVisible());
  assert.deepEqual(await refreshLayout(sync),layout);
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
  await page.emulateMedia({ reducedMotion:'reduce' });
  assert.deepEqual(await switches.evaluateAll(groups => groups.map(group =>
    getComputedStyle(group,'::before').transitionDuration)),['0s','0s','0s']);
  const positions = () => switches.evaluateAll(groups => groups.map(group => getComputedStyle(group,'::before').translate));
  const initialPositions = await positions();
  await measures.getByRole('button',{name:'请求'}).click();
  const moved = (await positions()).map((position,i) => position !== initialPositions[i]);
  assert.deepEqual(moved,[false,true,false],'only the heat slider moves with motion reduced');
  await checkWarning(true);
  await measures.getByRole('button',{name:'Token'}).click();
  assert.deepEqual(await positions(),initialPositions);
  await page.emulateMedia({ reducedMotion:'no-preference' });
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
  assert.ok(await notice.isHidden());
  assert.equal(await breakdown.textContent(),'');
  await scene('no-week');
  assert.equal(await period.inputValue(),'cycle');
  await checkReset(false);
  assert.ok(await notice.isHidden());
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.equal(await cells.count(),0);
  await period.selectOption('week');
  await checkReset(false);
  assert.deepEqual(await values.allTextContents(),initial);
  await scene('partial');
  await checkReset(true);
  assert.deepEqual(await values.allTextContents(),initial);
  await checkWarning(false);
  // An expired quota reading cannot erase a valid calendar range or fall
  // back to a calendar deadline. The short quota window is still valid.
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge, view = demo(bridge.sample());
    view.tracker.quota.windows.find(w => w.minutes===10080).resetsAt = Date.now()/1000;
    bridge.present(view);
  });
  await checkReset(false);
  assert.deepEqual(await values.allTextContents(),initial);
  assert.equal(await range.innerText(),'2026/12/15 00:00 — 2026/12/21 19:45');
  await period.selectOption('cycle');
  await checkReset(false);
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  await period.selectOption('week');
  await page.evaluate(() => pulse());
  await checkReset(true);
  // Partial observations must not look like verified zeros, and an unknown
  // model must not produce a synthetic zero-dollar estimate.
  const { summarizeLocal } = await import('../../src/backend/overview/local-usage-model.ts');
  async function presentLocal(sample, resetMs) {
    await page.evaluate(({local, resetMs}) => {
      const bridge = __codexPowertoolsBridge;
      localRevision++;
      const view = demo(bridge.sample());
      if (resetMs) view.tracker.quota.windows.find(w=>w.minutes===10080).resetsAt = resetMs / 1000;
      view.tracker.local = local;
      bridge.present(view);
    }, {local:sample, resetMs});
  }
  async function substitute(responses, partial, coverage = {}, split = false) {
    await presentLocal(summarizeLocal({ responses, turns:[], partial, ...coverage },sampleTime.getTime(),undefined,split));
  }
  // A new cycle can be empty even when there are older records and an unrelated partial file.
  const start = sampleTime.getTime()-156000, resetMs = start+7*86_400_000;
  const before = { at:start-1, model:'gpt-6.3-astra', input:100, cache:0, output:10, writes:0,
    child:false, guardian:false, compaction:false };
  const newCycle = (coverage={}) => presentLocal(summarizeLocal({
    responses:[before], turns:[], partial:true, projectionLag:true, ...coverage,
  },sampleTime.getTime(),resetMs),resetMs);
  await period.selectOption('cycle');
  await newCycle();
  await checkCycleVisibility(true);
  assert.match(await notice.innerText(),/周限额重置后暂无可核验的用量记录/);
  assert.equal(await notice.locator('p').count(),0);
  await capture('empty-cycle');
  await notice.screenshot({path:join(output,'empty-cycle-notice.png')});
  await notice.getByRole('button',{name:'查看近 7 日'}).click();
  assert.equal(await period.inputValue(),'week');
  assert.equal(await values.first().innerText(),'1');
  await checkCycleVisibility(false);
  await noRead();
  await period.selectOption('cycle');
  await newCycle({partial:false,projectionLag:false});
  assert.match(await notice.innerText(),/本轮暂无用量记录/);
  await checkCycleVisibility(true);
  // A turn may fail before the first usage record in the new cycle.
  await newCycle({turns:[{at:start,status:'failed',durationMs:null,error:'服务繁忙',model:null}]});
  assert.ok(await notice.isHidden());
  assert.ok(await requestsCard.isVisible());
  assert.match(await requestsCard.innerText(),/模型请求次数\s*—/);
  assert.match(await turnSummary.innerText(),/完成 0\s*失败 1\s*中断 0/);
  assert.match(await overview.locator('.turn-counts').innerText(),/完成 0\s*失败 1\s*中断 0/);
  await newCycle({pendingUsageAt:[start]});
  await checkCycleVisibility(true);
  assert.match(await notice.innerText(),/待确认/);
  assert.doesNotMatch(await notice.innerText(),/暂无/);
  await newCycle({missingUsageAt:[start]});
  await checkWarning(true);
  assert.ok(await notice.isHidden());
  for (const coverage of [{noFiles:true},{unscoped:true}]) {
    await newCycle({responses:[],...coverage});
    assert.ok(await notice.isHidden());
    assert.match(await scope.innerText(),/暂无可核验的本机会话|缺少账号标记/);
    if (coverage.noFiles) {
      assert.match(await scope.innerText(), /在这台电脑.*Codex.*刷新/);
      assert.doesNotMatch(await overview.innerText(), /本机会话或数据库不可用/);
      assert.deepEqual(await values.allTextContents(), ['—','—','—']);
    }
  }
  await newCycle({responses:[]});
  assert.ok(await notice.isVisible());
  assert.equal(await notice.locator('button').count(),0,'no shortcut to an empty week');
  await period.selectOption('today');
  assert.ok(await notice.isHidden());
  assert.ok(await overview.locator('.metrics').isVisible());
  await period.selectOption('cycle');
  assert.ok(await notice.isVisible());
  await presentLocal({state:'identity'});
  assert.ok(await notice.isHidden());
  await newCycle();
  await newCycle({responses:[before,{...before,at:start}]});
  await checkCycleVisibility(false);
  assert.equal(await values.first().innerText(),'1');
  assert.equal(await rows.count(),1);
  assert.deepEqual(await ticks.allTextContents(),['19:42:24','19:43:03','19:43:42','19:44:21','19:45:00']);
  assert.deepEqual(await projectTicks.allTextContents(),['19:42:24','19:43:42','19:45:00']);
  await newCycle();
  await checkCycleVisibility(true);
  await presentLocal({state:'failed'});
  assert.ok(await notice.isHidden());
  assert.ok(await overview.locator('.usage-heat').isVisible());
  assert.match(await overview.innerText(),/本机统计读取失败/);
  await period.selectOption('week');
  for (const coverage of [{ unscoped:true },{ projectionLag:true },{ noFiles:true }]) {
    await substitute([],true,coverage);
    await checkWarning(false);
    assert.deepEqual(await values.allTextContents(),['—','—','—']);
    assert.doesNotMatch(await overview.locator('.turn-counts').innerText(),/0/);
    assert.match(await turnSummary.innerText(),/完成 —\s*失败 —\s*中断 —/);
  }
  const last = sampleTime.getTime()-1;
  // Older workers may still include per-origin summaries. Always use the combined ranges.
  const mixed = ['desktop','cli','unknown'].map((origin,i) => ({
    origin, at:last-i*86_400_000, model:'custom', input:100*(i+1), output:10,
    cache:0, writes:0, child:false, compaction:false, guardian:false,
  }));
  await substitute(mixed,false,{},true);
  assert.equal(await projects.first().locator('.split-name').first().innerText(),'未归属');
  assert.equal(await distributions.last().locator('strong').innerText(),'—');
  assert.equal(await distributions.last().locator('circle[stroke-dasharray]').count(),0);
  assert.deepEqual((await models.first().locator('td').allTextContents()).slice(-3),['—','—','—']);
  assert.doesNotMatch(await breakdown.locator('.model-detail').first().textContent(), /样本|滚动峰值/);
  assert.deepEqual(await models.first().locator('.missing-value').allTextContents(),['—','—','—','—']);
  assert.deepEqual(await distributions.last().locator('.missing-value').allTextContents(),['—','—','—']);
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
  assert.equal(await breakdown.textContent(),'');
  assert.deepEqual(await values.allTextContents(),['0','0','—']);
  assert.match(await turnSummary.innerText(),/完成 0\s*失败 0\s*中断 0/);
  assert.match(await overview.locator('.metrics').innerText(),/缓存命中 —/);
  await substitute([{ ...mixed[0], input:380_000_000, output:944_000, cache:374_680_000 }],false);
  assert.equal(await values.nth(1).innerText(),'380.94M');
  assert.equal(await values.nth(1).getAttribute('title'),'380,944,000 Token');
  assert.match(await overview.locator('.metrics').innerText(),/380M 输入 \/ 944K 输出\s*缓存命中 98\.6% \(374\.68M\)/);
  await substitute([{ ...mixed[0], input:1_000_000_000, output:1_000, cache:999 }],false);
  assert.equal(await values.nth(1).innerText(),'1B');
  assert.match(await overview.locator('.metrics').innerText(),/1B 输入 \/ 1K 输出\s*缓存命中 <0\.1% \(999\)/);
  for (const [cache, expected] of [[1,'<0.1%'],[9999,'>99.9%'],[10000,'100%']]) {
    await substitute([{ ...mixed[0],input:10000,cache }],false);
    assert.ok((await overview.locator('.metrics').innerText()).includes('缓存命中 ' + expected));
    assert.equal(await models.first().locator('td').nth(2).innerText(),expected);
  }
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
  assert.equal(await distributions.last().locator('strong').innerText(),'$0.00');
  assert.equal(await distributions.last().locator('strong.missing-value').count(),0);
  assert.equal(await distributions.last().locator('circle[stroke-dasharray]').count(),0);
  await projectMetrics.getByRole('button',{name:'费用'}).click();
  assert.equal(await projects.locator('.partial-cost').count(),1);
  assert.match(await projects.locator('.split-amount:has(.partial-cost)').getAttribute('title'),/仅含已定价请求/);
  assert.equal(await projects.locator('.heat-cell').last().getAttribute('data-state'),'partial');
  assert.equal(await cells.last().getAttribute('data-state'),'partial');
  assert.match(await cells.last().getAttribute('aria-label'),/估算 \$0\.00 · 已定价 1 \/ 2/);
  await substitute([{...zero,model:'gpt-6.3-astra'}],false);
  assert.equal(await cells.last().getAttribute('data-state'),'known');
  assert.equal(await cells.first().getAttribute('data-state'),'empty');
  await measures.getByRole('button',{name:'Token'}).click();
  const studios = Array.from({length:10},(_,i)=>({...zero,model:'gpt-model-'+i,project:'Studio '+i,input:10-i}));
  // Studio 9 is last by tokens but first by requests.
  studios.push({...studios[9],input:0});
  await substitute(studios,false);
  assert.equal(await rows.count(),8);
  assert.equal(await models.count(),10);
  assert.equal(await projects.count(),6);
  await breakdown.getByRole('button',{name:'展开全部 10 个目录'}).click();
  assert.equal(await projects.count(),10);
  await projects.last().locator('.project-toggle').click();
  await models.last().locator('button').click();
  const checkDetails = async input => {
    assert.equal(await projects.count(),10);
    assert.equal(await projectMetrics.locator('[aria-pressed=true]').innerText(),'请求');
    assert.equal(await projects.first().locator('.project-toggle .split-name').innerText(),'Studio 9');
    assert.deepEqual(await projects.locator('[aria-expanded=true] .split-name').allTextContents(),['Studio 9']);
    assert.deepEqual(await projects.locator('.project-models:visible .split-name').allTextContents(),['gpt-model-9']);
    assert.deepEqual(await models.locator('[aria-expanded=true] .split-name').allTextContents(),['gpt-model-9']);
    assert.equal(await breakdown.locator('.model-detail:visible span').first().innerText(),'输入 '+input);
  };
  await projectMetrics.getByRole('button',{name:'请求'}).click();
  await checkDetails(1);
  await period.selectOption('month');
  await checkDetails(1);
  const viewport = panel.locator('.scroll');
  const setTop = top => viewport.evaluate((node,top) => { node.scrollTop=top; return node.scrollTop; },top);
  const top = () => viewport.evaluate(node => node.scrollTop);
  assert.equal(await setTop(324),324);
  await radarTab.click();
  await page.evaluate(()=>pulse());
  assert.equal(await setTop(156),156);
  await radarTab.press('ArrowLeft');
  assert.equal(await top(),324,'overview scroll belongs to this opening');
  assert.equal(await period.inputValue(),'month');
  await radarTab.click();
  assert.equal(await top(),156,'radar scroll is independent');
  // Same owner, newer revision. No former totals while withheld, and no
  // permanent clamp to the short loading view when returning to this tab.
  await presentLocal({state:'loading'});
  await radarTab.press('ArrowLeft');
  assert.equal(await projects.count(),0);
  assert.ok(await top()<324);
  await substitute(studios,false);
  assert.equal(await top(),324);
  await checkDetails(1);
  // Fresh data reorder both tables. Only the selection keys should survive.
  await substitute([...studios,{...studios[9],input:200}],false);
  assert.equal(await models.first().locator('.split-name').innerText(),'gpt-model-9');
  await checkDetails(201);
  await breakdown.getByRole('button',{name:'收起目录'}).click();
  assert.equal(await projects.count(),6);
  assert.equal(await projects.first().locator('.project-models').isVisible(),true);
  await period.selectOption('week');
  await scene('offline');
  assert.equal(await breakdown.textContent(),'');
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.equal(await rows.count(),0);
  await page.clock.setFixedTime(new Date(sampleTime.getTime()+3000));
  await scene('identity');
  assert.deepEqual(await values.allTextContents(),['—','—','—']);
  assert.ok(await refresh.isDisabled(),'local statistics require a verified account');
  assert.equal(await errors.count(),0);
  assert.equal(await period.inputValue(),'cycle');
  assert.equal(await top(),0);
  await scene('scheduled');
  assert.equal(await projectMetrics.locator('[aria-pressed=true]').innerText(),'Token');
  assert.equal(await breakdown.locator('[aria-expanded=true]').count(),0);
  await period.selectOption('week');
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
  assert.equal(await turnSummary.count(),0);
  assert.doesNotMatch(await requestsCard.textContent(),/\d/);
  await checkReset(false);
  assert.equal(await period.inputValue(),'cycle','generation changes also forget period preferences');
  assert.equal(await breakdown.textContent(),'');
  assert.equal(await rows.count(),0);
  assert.doesNotMatch(await overview.textContent(),/gpt-6|17,901,500|57\.32|服务繁忙/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#editor').textContent(),'本机统计切换前的草稿');

  // Automatic mock transport, dark mode and narrow main panes.
  await page.goto(url+'?dark');
  await openOverview();
  await rows.first().waitFor();
  await checkSwitches();
  await capture('dark');
  await cycle.screenshot({path:join(output,'cycle-dark.png')});
  await breakdown.screenshot({path:join(output,'usage-breakdown-dark.png')});
  await showPicker('period-dark');
  await page.click('#theme');
  await page.locator('aside').evaluate(n => { n.hidden=true; });
  for (const width of [320,390,480,620,768,900,1040,1440]) {
    await resize(width);
    await period.selectOption('cycle');
    const overflow = await cycle.evaluate(card => [...card.querySelectorAll(
      '.intro,.filters,.range,.dialbox,.dial-time,.timer,.dial'
    )].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    assert.deepEqual(overflow,[],'cycle header clipped at '+width);
    if (width===320 || width===768) await cycle.screenshot({path:join(output,'cycle-'+width+'.png')});
    assert.deepEqual(await refreshLayout(refresh),layout,'refresh stays next to the timestamp at '+width);
    assert.equal((await panel.boundingBox()).width,width);
    if (width === 320) await showPicker('period-narrow');
    const geometry = () => cycle.evaluate(card => {
      const a = card.getBoundingClientRect(), b = card.querySelector('.dial svg').getBoundingClientRect();
      return [a.height,b.left-a.left,b.top-a.top];
    });
    const baseline = await geometry();
    for (const key of ['today','24h','week','month']) {
      await period.selectOption(key);
      assert.deepEqual(await geometry(),baseline,key+' stable header at '+width);
      assert.ok(await time.isVisible() && await range.isVisible());
    }
    for (const axis of [ticks,projectTicks]) {
      assert.ok(await axis.first().isVisible() && await axis.last().isVisible(),'both time endpoints visible at '+width);
    }
    await errors.locator('summary').click();
    const [heatSwitch,projectSwitch] = await overview.locator('.pill').evaluateAll(groups => groups.map(group => {
      const { left, width, height } = group.getBoundingClientRect();
      return [left,width,height];
    }));
    assert.deepEqual(heatSwitch,projectSwitch,'metric switches align at '+width);
    const clipped=await panel.locator('[data-pt-root]').evaluate(root=>[...root.querySelectorAll(
      '.toolbar,.pill,.pill button,.scroll,.cycle,.metric,.health,.health-row,.turn-row,.usage-heat,.local-heat,.turn-error,.local-scope,'+
      '.turn-summary,.heat-axis,.project-axis,.usage-breakdown,.split-chart,.split-item,.project-row,.project-rail,.model-table,.model-row'
    )].filter(node=>node.scrollWidth>node.clientWidth+1).map(node=>node.className));
    assert.deepEqual(clipped,[],'local overview clipped at '+width);
    if (width===390||width===1040) await capture('overview-'+width);
    await errors.locator('summary').click();
    await period.selectOption('week');
  }
  await writeFile(join(output,'render-times.json'),JSON.stringify(timings,null,2)+'\n');
  console.log('Offline local overview verified: combined usage, six ranges, pricing gaps, health, errors, revocation and eight widths.',timings);
}
