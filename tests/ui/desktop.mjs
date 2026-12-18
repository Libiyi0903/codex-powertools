// Run separately with Playwright available to Node. No existing browser profile is used.
import { test, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'

const { chromium } = createRequire(import.meta.url)('playwright')
const origin = 'https://fixture.invalid'
const marker = '[data-cpt-marker="phase1"]'
const shell = name => readFile(new URL('../../src/frontend/shell/toolbar.' + name, import.meta.url), 'utf8')
const resources = { html:await shell('html'), css:await shell('css') }
const fixture = '<!doctype html><meta charset="utf-8"><main><textarea aria-label="输入"></textarea></main>'
let browser, page, errors

before(async () => {
  browser = await chromium.launch({ headless:true, executablePath:process.env.CPT_BROWSER || undefined })
  console.log('Offline simulated DOM, browser', browser.version())
})
after(async () => { await browser?.close() })

beforeEach(async () => {
  errors = []
  page = await browser.newPage({ serviceWorkers:'block' })
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin === origin && url.pathname === '/') {
      return route.fulfill({ contentType:'text/html', body:fixture })
    }
    if (url.origin === origin && /^\/src\/[a-z-]+(?:\/[a-z-]+)*\.js$/.test(url.pathname)) {
      return route.fulfill({ contentType:'text/javascript', path:'.' + url.pathname })
    }
    errors.push('Unexpected page request')
    return route.abort()
  })
  await page.goto(origin)
  await page.evaluate(async assets => {
    const { createDesktop } = await import('/src/bootstrap/desktop.js')
    const app = createDesktop(assets)
    const listeners = new Set()
    const host = {
      document, window:'W', thread:'A', startup:{enabled:true, hostVerified:true, ready:true},
      read() {
        return { composers:[{ anchor:document.querySelector('textarea'), visible:true,
          verified:true, thread:this.thread }] }
      },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) }
    }
    const emit = () => listeners.forEach(fn => fn({ type:'view.changed' }))
    document.querySelector('textarea').focus()
    window.demo = { app, host, listeners, emit, session:app.connect(host) }
  }, resources)
})
afterEach(async () => {
  await page?.close()
  assert.deepEqual(errors, [])
})

test('one adjacent marker, with no raw identity or payload rendered', async () => {
  assert.equal(await page.locator('textarea + ' + marker).count(), 1)
  assert.equal(await page.locator(marker).innerText(), '会话已绑定')
  await page.evaluate(() => {
    const { host, session, emit } = window.demo
    host.thread = 'SYNTHETIC_PRIVATE_ID'
    emit()
    session.deliver({ ...session.view(), type:'usage', version:1, text:'SYNTHETIC_BODY' })
  })
  assert.equal(await page.locator(marker).innerText(), '会话已核对')
  assert.doesNotMatch(await page.content(), /SYNTHETIC_/)
  await page.evaluate(() => { window.demo.host.thread = null; window.demo.emit() })
  assert.equal(await page.locator(marker).innerText(), '会话不可用')
})

test('redraw and repeated hints leave a single adjacent marker and stylesheet', async () => {
  await page.evaluate(() => {
    const main = document.querySelector('main')
    main.replaceWith(main.cloneNode(true))
    for (let i = 0; i < 5; i++) window.demo.emit()
  })
  assert.equal(await page.locator(marker).count(), 1)
  assert.equal(await page.locator('textarea + ' + marker).count(), 1)
  assert.equal(await page.locator('style').count(), 1)
})

test('focus, Enter, Shift+Enter and synthetic composition and paste events remain available', async () => {
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'TEXTAREA')
  await page.keyboard.insertText('中文')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('abc')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('textarea').inputValue(), '中文\nabc\n')
  const intact = await page.evaluate(() => {
    const target = document.activeElement
    const events = ['compositionstart','compositionupdate','compositionend','paste']
    const seen = []
    for (const name of events) {
      document.addEventListener(name, () => seen.push(name), { once:true })
      const EventType = name === 'paste' ? ClipboardEvent : CompositionEvent
      if (!target.dispatchEvent(new EventType(name, { bubbles:true, cancelable:true }))) return false
    }
    window.demo.emit()
    return seen.join() === events.join() && target === document.activeElement
  })
  assert.ok(intact)
})

test('narrow light and dark simulated views keep the marker visible and noninteractive', async () => {
  await page.setViewportSize({ width:320, height:480 })
  for (const mode of ['dark','light']) {
    await page.evaluate(value => { document.documentElement.style.colorScheme = value }, mode)
    assert.ok(await page.locator(marker).isVisible())
    assert.ok(await page.locator(marker).evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && el.tabIndex < 0
        && getComputedStyle(el).pointerEvents === 'none'
        && getComputedStyle(document.querySelector('textarea')).pointerEvents !== 'none'
    }))
  }
})

test('disable immediately after a cloned redraw also removes the stale copy', async () => {
  await page.evaluate(() => {
    const main = document.querySelector('main')
    main.replaceWith(main.cloneNode(true))
    document.head.append(document.querySelector('style').cloneNode(true))
    const unrelated = document.createElement('span')
    unrelated.dataset.cptOwner = 'different-owner'
    document.body.append(unrelated)
    window.demo.app.disable()
  })
  assert.equal(await page.locator('[data-cpt-owner="different-owner"]').count(), 1)
  assert.equal(await page.locator(marker).count(), 0)
  assert.equal(await page.locator('style').count(), 0)
})

test('disconnect, disable, late callbacks and re-enable release owned DOM and subscriptions', async () => {
  const counts = await page.evaluate(() => {
    const { app, host, session, listeners } = window.demo
    const [late] = listeners
    session.disconnect()
    const count = () => [listeners.size, document.querySelectorAll('[data-cpt-marker]').length,
      document.querySelectorAll('style').length]
    const results = [count()]
    app.connect(host)
    results.push(count())
    app.disable()
    late({ type:'component.ready' })
    results.push(count())
    app.enable()
    app.connect(host)
    app.connect(host)
    results.push(count())
    app.disable()
    results.push(count())
    return results
  })
  assert.deepEqual(counts, [[0,0,0],[1,1,1],[0,0,0],[1,1,1],[0,0,0]])
})
