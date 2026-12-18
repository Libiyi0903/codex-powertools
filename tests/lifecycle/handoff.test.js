import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'

const cold = {
  enabled:true, hostVerified:true, entry:'package', event:'cold-start', ready:false,
  cold:true, restarted:false, activeWork:false, draft:false,
  safeToClose:true, handoffReady:true, chain:'cold-1'
}

test('separate Node workers share one simulated handoff grant until their coordinator exits', async t => {
  const claimed = new Set()
  const running = new Set()
  t.after(() => {
    for (const child of running) child.kill()
  })

  function run(state) {
    return new Promise((resolve, reject) => {
      const child = fork(new URL('../fixtures/helper.mjs', import.meta.url), [], {
        execArgv:[], windowsHide:true, timeout:10000, stdio:['ignore','ignore','inherit','ipc']
      })
      running.add(child)
      let result
      child.once('error', reject)
      child.on('message', message => {
        if (typeof message === 'string') {
          result = message
          return
        }
        const chain = message.claim
        const allowed = chain === state.chain && !claimed.has(chain)
        if (allowed) claimed.add(chain)
        child.send({ chain, allowed })
      })
      child.once('close', code => {
        running.delete(child)
        if (code === 0) resolve(result)
        else reject(new Error('Worker did not exit cleanly'))
      })
      child.send(state)
    })
  }

  assert.equal(await run({ ...cold, draft:true }), 'skip')
  assert.equal(claimed.size, 0)
  const race = await Promise.all([run(cold), run(cold)])
  assert.deepEqual(race.sort(), ['mount','skip'])
  assert.equal(await run(cold), 'skip')
  assert.equal(await run({ ...cold, chain:'cold-2' }), 'mount')
  assert.equal(claimed.size, 2)
  assert.equal(running.size, 0)
})
