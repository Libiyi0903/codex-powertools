import assert from 'node:assert/strict';

export async function checkSegmentedControls({ page, panel }) {
  const tabs = panel.getByRole('tablist', { name:'Powertools 视图' });
  const heat = panel.getByRole('group', { name:'热力图指标' });
  const projects = panel.getByRole('group', { name:'目录用量指标' });
  const announcements = panel.getByRole('group', { name:'公告类型' });
  const slider = group => group.evaluate(node => getComputedStyle(node,'::before').translate);
  const settle = group => group.evaluate(async node => {
    await Promise.allSettled(node.getAnimations({ subtree:true }).map(animation => animation.finished));
  });

  // Pause on the click itself so the assertion doesn't depend on the machine's frame rate.
  await heat.evaluate(node => node.addEventListener('click', () => {
    for (const a of node.getAnimations({ subtree:true })) a.pause();
  }, { once:true }));
  await heat.getByText('请求').click();
  const widths = await heat.evaluate(node => {
    const animations = node.getAnimations({ subtree:true });
    const sizes = [];
    for (let frame = 0; frame <= 10; frame++) {
      for (const a of animations) a.currentTime = a.effect.getComputedTiming().duration * frame / 10;
      sizes.push(new DOMMatrix(getComputedStyle(node,'::before').transform).a);
    }
    for (const a of animations) a.finish();
    return sizes;
  });
  assert.ok(Math.max(...widths)>1 && Math.min(...widths)<1,'glass stretches and rebounds on click');
  assert.equal(widths.at(-1),1);
  await heat.getByText('Token').click();

  async function drag(group, label, { cancel = false } = {}) {
    await group.scrollIntoViewIfNeeded();
    await settle(group);
    const selected = group.locator('button:is([aria-pressed=true],[aria-selected=true])');
    const original = await selected.innerText();
    const start = await selected.boundingBox();
    const end = await group.getByText(label, { exact:true }).boundingBox();
    const initial = await slider(group);
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    try {
      await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps:5 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      assert.notEqual(await slider(group),initial,'slider follows the held mouse toward ' + label);
      assert.equal(await selected.innerText(),original,'drag previews without committing');
      if (cancel) await page.keyboard.press('Escape');
    } finally {
      await page.mouse.up();
    }
    assert.ok(await panel.isVisible(),'drag cancellation must not dismiss the dashboard');
    assert.equal(await selected.innerText(),cancel ? original : label);
    if (cancel) {
      await settle(group);
      assert.equal(await slider(group),initial);
    }
  }

  await drag(heat,'请求',{ cancel:true });
  await drag(heat,'费用');
  assert.ok(await panel.locator('.local-heat [data-state=unpriced]').count() > 0);
  await drag(heat,'Token');
  await page.emulateMedia({ reducedMotion:'reduce' });
  try {
    await drag(projects,'请求');
    assert.equal(await panel.locator('.project-total .split-center span').innerText(),'请求');
    await drag(projects,'Token');
  } finally {
    await page.emulateMedia({ reducedMotion:'no-preference' });
  }
  await drag(tabs,'重置雷达');
  await drag(announcements,'重置卡');
  assert.ok(await panel.locator('.timeline .post.banked').count() > 0);
  assert.equal(await panel.locator('.timeline .post:not(.banked)').count(),0);
  await drag(announcements,'全部');
  await drag(tabs,'概览');
  await settle(tabs);
}
