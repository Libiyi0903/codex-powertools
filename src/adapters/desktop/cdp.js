// Connect exclusively to page targets on the launcher's verified loopback port.
export function isDesktopPage(p) {
  return p.type === 'page' && /^[a-f0-9]+$/i.test(p.id)
    && (/^app:\/\/(?:-|codex|localhost)\//i.test(p.url)
      || /^file:\/\/\/.*\/resources\/app\.asar\/.*index\.html/i.test(p.url))
}

export async function pageTargets(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list',
    { redirect:'error', signal:AbortSignal.timeout(1800) })
  const pages = await response.json()
  return pages.filter(isDesktopPage)
}

export async function connectPage(port, id) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/devtools/page/' + id)
  const pending = new Map()
  let sequence = 0
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.close(); reject(Error('Page timeout')) }, 3000)
    socket.onopen = () => { clearTimeout(timeout); resolve() }
    socket.onerror = () => { clearTimeout(timeout); reject(Error('Page connection failed')) }
  })
  socket.onmessage = event => {
    const msg = JSON.parse(event.data)
    const job = pending.get(msg.id)
    if (!job) return
    if (msg.error || msg.result?.exceptionDetails) job.reject(Error('Page evaluation failed'))
    else job.resolve(msg.result?.result?.value)
  }
  socket.onclose = () => {
    for (const job of pending.values()) job.reject(Error('Page closed'))
  }
  async function evaluate(expression) {
    const id = ++sequence
    const job = Promise.withResolvers()
    const timeout = setTimeout(() => job.reject(Error('No page response')), 3000)
    pending.set(id, job)
    try {
      socket.send(JSON.stringify({ id, method:'Runtime.evaluate', params:{ expression, returnByValue:true } }))
      return await job.promise
    } finally {
      clearTimeout(timeout)
      pending.delete(id)
    }
  }
  return { evaluate, close:() => socket.close() }
}
