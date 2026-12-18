import { readFile } from 'node:fs/promises'

const source = file => readFile(new URL('../../' + file, import.meta.url), 'utf8')

// Package only local display modules in an isolated closure for the acceptance run.
export async function pageSource() {
  const assets = async name => ({
    html:await source('frontend/' + name + '.html'),
    css:await source('frontend/' + name + '.css')
  })
  const resources = { ...await assets('shell/toolbar'), cards:{} }
  const files = ['contracts/binding','contracts/metrics']
  for (const name of ['context','speed','quota']) {
    resources.cards[name] = await assets(name + '/' + name)
    files.push('frontend/' + name + '/' + name)
  }
  files.push('frontend/shell/toolbar')
  const sources = await Promise.all(files.map(file => source(file + '.js')))
  const code = sources.map(text => {
    const names = [...text.matchAll(/^export (?:function|const) (\w+)/gm)].map(m => m[1]).join(',')
    const body = text.replace(/^import .+$/gm,'').replace(/^export /gm,'')
    return 'const {' + names + '} = (() => {\n' + body + '\nreturn {' + names + '}})()'
  }).join('\n')
  return '(() => {\n' + code + '\nreturn (' + install.toString() + ')(' +
    JSON.stringify(resources) + ', createToolbar)})()'
}

function install(resources, create) {
  const key = '__powertoolsAcceptance'
  window[key]?.stop()
  let refresh = false
  let anchor, thread, revision = Date.now(), lastSeen = Date.now()
  let display = {}
  const bar = create(document, resources, message => {
    if (message.type === 'quota.refresh') refresh = true
  })
  function find() {
    const candidates = [...document.querySelectorAll(
      '.ProseMirror[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea'
    )].filter(node => node.getClientRects().length && !node.closest('[role="dialog"], [hidden], [aria-hidden="true"]'))
    if (candidates.length !== 1) return {}
    const input = candidates[0]
    const point = input.closest('form') ?? input
    // Only an explicit thread route or selected/current element can supply identity.
    const route = /(?:^|\/)(?:local|thread|threads|conversation|c)\/([\da-f-]{36})(?=$|[/?#])/i
    const ids = new Set()
    const selected = document.querySelectorAll(
      '[data-thread-id][aria-current="page"],[data-thread-id][aria-selected="true"],a[aria-current="page"]'
    )
    for (const item of selected) {
      const id = item.getAttribute('data-thread-id') || item.getAttribute('href')?.match(route)?.[1]
      if (id) ids.add(id)
    }
    const composerThread = input.closest('[data-thread-id]')?.dataset.threadId
    if (composerThread) ids.add(composerThread)
    for (const path of [location.pathname, location.hash]) {
      const id = path.match(route)?.[1]
      if (id) ids.add(id)
    }
    const [id] = ids
    const confirmed = ids.size === 1 && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)
    return { point, id:confirmed ? id : null }
  }

  function sync() {
    const { point, id } = find()
    if (anchor === point && thread === id && (!point || point.nextElementSibling?.hasAttribute('data-cpt-cards'))) return
    if (thread !== id || anchor !== point) {
      display = { quota:display.quota }
      revision++
    }
    anchor = point
    thread = id
    if (anchor) bar.render(anchor, '', display)
    else bar.remove()
  }
  function poll() {
    lastSeen = Date.now()
    sync()
    const visible = anchor?.nextElementSibling?.getClientRects().length > 0
    const state = { mounted:Boolean(visible), revision, thread:thread ?? null, refresh }
    refresh = false
    return state
  }
  function apply(expected, data) {
    sync()
    if (!anchor || revision !== expected) return false
    display = data
    bar.render(anchor, '', display)
    return true
  }
  function stop() {
    clearInterval(watch)
    bar.dispose()
    delete window[key]
  }
  const watch = setInterval(() => {
    if (Date.now() - lastSeen > 10000) stop()
    else sync()
  }, 250)
  window[key] = { poll, apply, stop }
  return poll()
}
