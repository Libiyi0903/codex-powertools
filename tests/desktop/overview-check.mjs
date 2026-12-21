import assert from 'node:assert/strict';

// Uses the same renderer installation and disabled network as tracker-check.
// In manual mode even a single unwanted action remains visible to sample().
export async function checkOverview({ page, url, panel, openOverview, radarTab, scene, shot, frame }) {
  const overview = panel.locator('.overview');
  const period = overview.getByLabel('用量周期');
  const metrics = overview.locator('.metrics .metric .value');
  const cells = overview.locator('.usage-heat .day-cell');
  const dial = overview.locator('.cycle .dial svg');
  const workspaceRefresh = panel.locator('.controls').getByRole('button',{name:'刷新工作空间用量'});
  const scrollTop = () => panel.locator('.scroll').evaluate(n => { n.scrollTop = 0; });
  const resize = async viewport => {
    await page.setViewportSize(viewport);
    // The host repositions the overlay from a ResizeObserver callback.
    await page.waitForFunction(() => {
      const box = document.querySelector('[data-codex-powertools-page]')?.getBoundingClientRect();
      return box && box.right === innerWidth && box.bottom === innerHeight;
    });
    await frame();
  };
  const fitHeight = async () => {
    const viewport = page.viewportSize();
    const extra = await panel.locator('.scroll').evaluate(n => n.scrollHeight - n.clientHeight);
    if (extra > 0) await resize({ ...viewport, height:viewport.height+extra });
    else await frame();
  };
  const idleReading = async () => {
    const result = await page.evaluate(() => {
      const reading = __codexPowertoolsBridge.sample();
      return [reading.tracker?.page, !!reading.tracker?.action, !!reading.refreshQuota,
        reading.tracker?.usageRevision === usageRevision, !!demo(reading).tracker?.usage];
    });
    assert.deepEqual(result, ['overview',false,false,true,false], 'no second payload or quota action');
  };
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:00+08:00'));
  await page.setViewportSize({ width:1440, height:1120 });
  await page.goto(url+'?manual');
  await page.evaluate(() => { install(); pulse(); });
  await page.locator('#editor').fill('概览和雷达共用的草稿');
  await openOverview();
  await page.evaluate(() => pulse());
  assert.doesNotMatch(await overview.innerText(), /当前会话|example\.com|示例数据/);
  assert.equal(await dial.getAttribute('aria-label'), '时间进度 29%'); // 2/7 elapsed, 74% quota remaining
  assert.equal(await period.inputValue(), 'cycle');
  assert.deepEqual(await metrics.allTextContents(), ['—','—','—']);
  await period.selectOption('latest');
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token');
  assert.equal(await cells.count(),7);
  assert.match(await overview.locator('.range').innerText(), /2026-12-14.*2026-12-20/);
  await scene('no-week');
  assert.equal(await dial.getAttribute('aria-label'), '时间进度 —');
  assert.match(await overview.locator('.range').innerText(), /2026-12-14.*2026-12-20/);
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token');
  await scene('scheduled');
  await page.mouse.move(1,1);
  await fitHeight();
  await shot('overview-week');
  // Daily reporting may lag behind the local calendar. Keep a real 7-day
  // interval ending at the newest usable bucket, without skipping gaps.
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    usageRevision++;
    const view = demo(bridge.sample());
    view.tracker.usage.days = view.tracker.usage.days.slice(0,-2);
    bridge.present(view);
  });
  assert.match(await overview.locator('.range').innerText(), /2026-12-12.*2026-12-18.*最新/);
  assert.equal(await cells.last().textContent(), '12/18');
  assert.match(await metrics.nth(1).textContent(), /\d/);
  await period.selectOption('week');
  assert.equal(await cells.last().textContent(), '12/20');
  assert.equal(await overview.locator('.usage-heat .day-cell.missing').count(),2);
  assert.match(await overview.locator('.metric .detail').nth(1).innerText(), /5.*小计.*Token/);
  await period.selectOption('latest');
  await scene('zero');
  await scene('scheduled');
  assert.equal(await cells.last().textContent(), '12/20');
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token');
  await period.selectOption('cycle');
  assert.equal(await overview.getByLabel('账号',{exact:true}).isDisabled(),true);
  assert.equal(await overview.getByLabel('来源',{exact:true}).count(),0);
  assert.deepEqual(await metrics.allTextContents(), ['—','—','—']);
  assert.equal(await cells.count(),0);
  assert.match(await overview.locator('.health').innerText(),/模型健康/);
  assert.equal(await overview.locator('.activity').count(),0);
  assert.equal(await panel.locator('.controls > button:visible').count(),1);
  assert.equal(await workspaceRefresh.isEnabled(),true);
  // Hot attachment can restore the weekly quota before the desktop member.
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    usageRevision++;
    const view = demo(bridge.sample());
    view.tracker.usage = { state: 'identity' };
    bridge.present(view);
  });
  assert.equal(await dial.getAttribute('aria-label'), '时间进度 29%');
  assert.match(await overview.getByLabel('账号',{exact:true}).locator('option:checked').innerText(), /待核验/);
  assert.equal(await workspaceRefresh.isDisabled(),true);
  assert.match(await overview.locator('.metric .detail').nth(1).innerText(), /尚未核实/);
  await page.evaluate(() => { usageRevision++; pulse(); });
  assert.equal(await workspaceRefresh.isEnabled(),true);
  await idleReading();
  await page.mouse.move(1,1);
  await fitHeight();
  await shot('overview');
  await overview.getByRole('button',{name:/查看近 7 日/}).click();
  assert.equal(await period.inputValue(), 'week');
  assert.equal(await cells.count(),7);
  assert.equal(await cells.first().isVisible(),true);
  const [requests,tokens,fees] = await metrics.allTextContents();
  assert.equal(requests,'—');
  assert.equal(fees,'—');
  assert.match(tokens,/\d/);
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token');
  const measures = overview.getByRole('group',{name:'热力图指标'});
  for (const name of ['请求','费用','Token']) {
    const button = measures.getByRole('button',{name});
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'),'true');
    assert.equal(await cells.count(),name==='Token'?7:0);
  }
  await cells.nth(3).focus();
  assert.equal(await overview.locator('.day-readout').innerText(),'2026-12-17 · 0 Token');
  await period.selectOption('month');
  assert.equal(await cells.count(),30);
  assert.match(await cells.last().getAttribute('title'), /2026-12-20/);
  await idleReading();
  await scrollTop();
  await page.mouse.move(1,1);
  await fitHeight();
  await shot('overview-month');
  await period.selectOption('24h');
  assert.deepEqual(await metrics.allTextContents(), ['—','—','—']);
  assert.equal(await cells.count(),0);
  await period.selectOption('today');
  assert.equal(await cells.count(),1);
  assert.equal(await metrics.nth(1).getAttribute('title'),'1,688,832 Token');
  await period.selectOption('week');
  await scene('zero');
  assert.match(await metrics.nth(1).textContent(), /^0/);
  assert.equal(await overview.locator('.day-cell[title$="· 0 Token"]').count(),7);
  await scene('gaps');
  assert.equal(await metrics.nth(1).textContent(),'—');
  assert.match(await overview.locator('.metric .detail').nth(1).innerText(), /5.*小计.*Token/);
  assert.equal(await overview.locator('.usage-heat .day-cell.missing').count(),2);
  assert.equal(await overview.locator('.day-cell[title*="不完整"]').count(),2);
  await scrollTop();
  await page.mouse.move(1,1);
  await shot('overview-gaps');
  await period.selectOption('cycle');
  await scene('no-week');
  assert.equal(await dial.getAttribute('aria-label'),'时间进度 —');
  await period.selectOption('week');
  await scene('identity');
  assert.equal(await cells.count(),0);
  assert.equal(await metrics.nth(1).getAttribute('title'),null);
  await scene('scheduled');
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token');
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    const reading = bridge.sample();
    const older = demo({ ...reading, tracker: { ...reading.tracker, usageRevision:undefined } });
    older.tracker.usageRevision--;
    older.tracker.usage = usageFixture('zero');
    bridge.present(older);
  });
  assert.equal(await metrics.nth(1).getAttribute('title'),'20,308,498 Token',
    'older data from the same login must not replace the latest read');
  await radarTab.click();
  await frame();
  assert.equal(await overview.isVisible(),false);
  await radarTab.press('ArrowLeft');
  assert.equal(await overview.isVisible(),true);
  await idleReading();
  await page.clock.setFixedTime(new Date('2026-12-20T03:04:05+08:00'));
  await workspaceRefresh.click();
  assert.equal(await workspaceRefresh.isDisabled(),true);
  const refresh = await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    const reading = bridge.sample();
    const duplicate = bridge.sample();
    return [reading.tracker.action, !!reading.refreshQuota, !!duplicate.tracker.action];
  });
  assert.deepEqual(refresh,['usage',false,false],'manual refresh only requests one workspace usage read');

  // A late private result cannot resurrect a previous member's data.
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    const reading = bridge.sample();
    const stale = demo({...reading,tracker:{...reading.tracker,usageRevision:undefined}});
    const next = demo(reading);
    next.quotaGeneration = 1;
    next.quota = next.tracker.quota = {state:'identity'};
    next.tracker.personal = next.tracker.usage = next.tracker.usageRevision = undefined;
    bridge.present(next);
    bridge.present(stale);
  });
  assert.equal(await cells.count(),0);
  assert.equal(await metrics.nth(1).getAttribute('title'),null);
  assert.equal(await metrics.nth(1).textContent(),'—');
  await page.keyboard.press('Escape');
  await frame();
  // Manual mode has no worker. The restored footer needs a fresh sample.
  await page.evaluate(() => {
    const bridge = __codexPowertoolsBridge;
    bridge.present({ ...demo(bridge.sample()), quotaGeneration:1 });
  });
  assert.equal(await page.locator('#editor').textContent(),'概览和雷达共用的草稿');
  assert.equal(await page.locator('[data-metric]:visible').count(),3);

  await page.goto(url+'?dark');
  await openOverview();
  await page.mouse.move(1,1);
  await fitHeight();
  await shot('overview-dark');
  await page.click('#theme');
  await period.selectOption('month');
  await scrollTop();
  await page.mouse.move(1,1);
  // Resolve the actual viewport width with the sidebar collapsed, as in a
  // narrow desktop pane. This also verifies the overlay survives a collapse.
  await page.locator('aside').evaluate(node => { node.hidden = true; });
  for (const width of [320,390,480,620,768,900,1040,1440]) {
    await resize({width,height:1100});
    assert.equal((await panel.boundingBox()).width,width);
    const overflow = await panel.locator('[data-pt-root]').evaluate(root =>
      [...root.querySelectorAll('.toolbar,.scroll,.cycle,.metric,.usage-heat,.health')]
        .filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    assert.deepEqual(overflow, [], 'overview clipped at '+width+'px: '+overflow.join(', '));
    if (width===390 || width===1040) {
      await period.selectOption('cycle');
      await fitHeight();
      await shot('overview-'+width);
      await period.selectOption('month');
      await fitHeight();
      await shot('overview-month-'+width);
      if (width===390) {
        await resize({width,height:1100});
        await radarTab.click();
        await frame();
        await shot('radar-390');
        await panel.getByRole('tab',{name:'概览'}).click();
      }
    }
  }
  console.log('Overview controls, daily usage, missing vs zero, revocation, drafts and eight pane widths verified.');
}
