import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

// Only the helper's own stdio child is used. Login data stays in the official runtime.
export async function openQuotaService(executable) {
  const child = spawn(executable, ['app-server'], { windowsHide:true, stdio:['pipe','pipe','ignore'] })
  const lines = createInterface({ input:child.stdout })
  const pending = new Map()
  let next = 0
  let identity = null
  let closed = false
  const lost = () => {
    closed = true
    for (const { reject } of pending.values()) reject(Error('Official service disconnected'))
    pending.clear()
  }
  child.on('error', lost)
  child.on('close', lost)
  child.stdin.on('error', lost)
  lines.on('line', line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.method === 'account/updated') identity = null
    if (msg.method || !pending.has(msg.id)) return
    const job = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) job.reject(Error('Official request failed'))
    else job.resolve(msg.result)
  })
  const send = data => child.stdin.write(JSON.stringify(data) + '\n')
  async function rpc(method, params) {
    if (closed) throw Error('Official service unavailable')
    const id = ++next
    const job = Promise.withResolvers()
    pending.set(id, job)
    const timer = setTimeout(() => job.reject(Error('Official request timed out')), 15000)
    try {
      send({ id, method, params })
      return await job.promise
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  async function account() {
    const { account } = await rpc('account/read', { refreshToken:false })
    if (account?.type !== 'chatgpt' || !account.email) return null
    return account.email
  }
  async function close() {
    identity = null
    if (child.exitCode !== null || child.signalCode) return
    const done = once(child,'close').catch(() => {})
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 3000)
    await done
    clearTimeout(timer)
  }
  try {
    await rpc('initialize', { clientInfo:{ name:'powertools_test', title:'Powertools', version:'0.1.0' } })
    send({ method:'initialized' })
    identity = await account()
    if (!identity) throw Error('Account unavailable')
    return {
      close,
      current:() => identity,
      async request(method, params, { signal }) {
        if (method !== 'account/rateLimits/read' || signal.aborted || !identity) return null
        const before = await account()
        if (!before || before !== identity) { identity = null; return null }
        const result = await rpc('account/rateLimits/read', {})
        if (signal.aborted || (await account()) !== before || before !== identity) {
          identity = null
          return null
        }
        return { verifiedAccount:identity, result }
      }
    }
  } catch (err) {
    await close()
    throw err
  }
}
