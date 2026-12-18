import { pageSource } from '../../src/adapters/desktop/page.js'
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { createContext } from '../../src/backend/context/controller.js'
import { resolveSpeed } from '../../src/backend/speed/controller.js'
import { quotaView } from '../../src/backend/quota/view.js'

const { chromium } = createRequire(import.meta.url)('playwright')
let browser
before(async () => {
  browser = await chromium.launch({ headless:true, executablePath:process.env.CPT_BROWSER || undefined })
})
after(async () => { await browser?.close() })

async function fixture(t, name, data, colorScheme = 'light') {
  const page = await browser.newPage({ serviceWorkers:'block', colorScheme,
    viewport:{ width:320, height:520 } })
  const errors = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on('pageerror', e => errors.push(e.message))
  const origin = 'https://fixture.invalid'
  const path = '/src/frontend/' + name + '/' + name
  const source = file => readFile(new URL('../..' + file, import.meta.url), 'utf8')
  const html = await source(path + '.html')
  const css = await source(path + '.css')
  const allowed = [path + '.js', '/src/contracts/metrics.js', '/src/contracts/binding.js']
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.href === origin + '/') {
      return route.fulfill({ contentType:'text/html', body:'<!doctype html><meta charset="utf-8">' +
        '<style>body{margin:16px;position:absolute;bottom:0}' + css + '</style>' + html })
    }
    if (url.origin === origin && allowed.includes(url.pathname)) {
      return route.fulfill({ contentType:'text/javascript', body:await source(url.pathname) })
    }
    errors.push('Unexpected request')
    await route.abort()
  })
  await page.goto(origin)
  await page.evaluate(async ({ path, name, data }) => {
    const module = await import(path + '.js')
    const mount = module['mount' + name[0].toUpperCase() + name.slice(1)]
    window.events = []
    const card = mount(document.querySelector('details'), event => window.events.push(event))
    window.update = typeof card === 'function' ? card : card.render
    window.dispose = card.dispose
    window.update(data)
  }, { path, name, data })
  const summary = page.locator('summary')
  await summary.focus()
  await page.keyboard.press('Enter')
  assert.ok(await page.locator('section').isVisible())
  const bounds = await page.locator('section').boundingBox()
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 0)
  return page
}

const now = Date.UTC(2026, 11, 18)
const weekly = { minutes:10080, used:60, resetMs:now + 3.5 * 86400000 }
const quota = (...windows) => quotaView({ sampledAt:now, windows }, now)

test('context opens and closes by keyboard, invalid data removes the previous reading', async t => {
  const data = createContext('A').update({ type:'token_count', thread:'A', info:{
    model_context_window:200000,
    last_token_usage:{ total_tokens:80000, input_tokens:60000, cached_input_tokens:45000 }
  } })
  const page = await fixture(t, 'context', data)
  assert.equal(await page.locator('summary').innerText(), '40%')
  assert.deepEqual(await page.locator('dd').allTextContents(),
    ['80,000','200,000','120,000','45,000','75%','15,000'])
  await page.evaluate(() => window.update({ status:'unavailable' }))
  assert.equal(await page.locator('summary').innerText(), '—')
  assert.ok((await page.locator('dd').allTextContents()).every(n => n === '—'))
  await page.keyboard.press('Space')
  assert.equal(await page.locator('section').isVisible(), false)
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY')
})

test('speed shows time basis, retains decimal precision and clears on loss of timing', async t => {
  const scope = { thread:'A', turn:'T' }
  const data = resolveSpeed({ scope, turn:{ ...scope, finalOutput:500 },
    clock:{ ...scope, durationMs:10000, status:'completed' } })
  const page = await fixture(t, 'speed', data, 'dark')
  assert.equal(await page.locator('summary').innerText(), '整轮均速 50.0 tok/s')
  assert.match(await page.locator('[data-note]').innerText(), /等待和工具/)
  await page.evaluate(() => window.update(null))
  assert.equal(await page.locator('summary').innerText(), '—')
  assert.doesNotMatch(await page.locator('body').innerText(), /500|整轮均速/)
})

test('weekly reference, countdown and scoped refresh intent survive clock ticks', async t => {
  const page = await fixture(t, 'quota', quota(weekly))
  assert.equal(await page.locator('article').count(), 1)
  assert.equal(await page.locator('[data-pace]').innerText(), '比匀速少 10 个百分点')
  assert.equal(await page.locator('[data-left]').innerText(), '3 天 12:00:00')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await page.evaluate(card => window.update(card), quotaView({ sampledAt:now, windows:[weekly] }, now + 1000))
  assert.equal(await page.locator('[data-left]').innerText(), '3 天 11:59:59')
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON')
  await page.evaluate(() => window.dispose())
  await page.locator('button').click()
  assert.deepEqual(await page.evaluate(() => window.events), [{ type:'quota.refresh' }])
})

test('two, one and zero windows replace old data without phantom periods', async t => {
  const short = { minutes:300, used:100, resetMs:null }
  const page = await fixture(t, 'quota', quota(weekly, short), 'dark')
  assert.equal(await page.locator('article').count(), 2)
  assert.equal(await page.locator('summary').innerText(), '5 小时 0% · 7 天 40%')
  await page.evaluate(card => window.update(card), quota(short))
  assert.equal(await page.locator('article').count(), 1)
  assert.equal(await page.locator('[data-pace]').isVisible(), false)
  assert.equal(await page.locator('[data-left]').innerText(), '—')
  await page.evaluate(() => window.update({ status:'loading' }))
  assert.equal(await page.locator('article').count(), 0)
  assert.ok(await page.locator('button').isDisabled())
  assert.doesNotMatch(await page.locator('body').innerText(), /40%|5 小时/)
})

test('combined acceptance toolbar: mount, refresh, switch, reject old data and detach', async t => {
  const page = await browser.newPage({ viewport:{ width:420, height:580 } })
  t.after(() => page.close())
  await page.route('**/*', route => route.fulfill({ contentType:'text/html',
    body:'<!doctype html><body style="margin-top:440px"><form><textarea></textarea></form>' }))
  await page.goto('https://fixture.invalid/local/11111111-1111-1111-1111-111111111111')
  await page.locator('textarea').focus()
  const state = await page.evaluate(await pageSource())
  assert.ok(state.mounted && state.thread)
  const cards = page.locator('[data-cpt-cards] summary')
  assert.equal(await cards.count(), 3)
  const context = createContext(state.thread).update({ type:'token_count', thread:state.thread,
    info:{ model_context_window:200, last_token_usage:{ total_tokens:80 } } })
  const input = { rev:state.revision, data:{ context, quota:quota(weekly) } }
  const apply = () => page.evaluate(({ rev,data }) => window.__powertoolsAcceptance.apply(rev,data), input)
  assert.ok(await apply())
  assert.deepEqual(await cards.allTextContents().then(parts => parts.map(s => s.trim())), ['40%','—','7 天 40%'])
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA')
  await cards.last().click()
  await page.locator('[data-refresh]').click({ timeout:3000 })
  assert.ok(await page.evaluate(() => window.__powertoolsAcceptance.poll().refresh))
  await page.evaluate(() => history.pushState({}, '', '/new'))
  assert.equal(await apply(), false)
  assert.equal(await cards.first().innerText(), '—')
  await page.evaluate(() => window.__powertoolsAcceptance.stop())
  assert.equal(await cards.count(), 0)
  assert.equal(await page.locator('[data-cpt-owner]').count(), 0)
})

test('stale quota is visibly marked and no longer gives a pace recommendation', async t => {
  const card = quotaView({ windows:[weekly], sampledAt:now, failed:true }, now)
  const page = await fixture(t, 'quota', card)
  assert.match(await page.locator('summary').innerText(), /已过期/)
  assert.match(await page.locator('[data-status]').innerText(), /采样于/)
  assert.equal(await page.locator('[data-pace]').isVisible(), false)
})
