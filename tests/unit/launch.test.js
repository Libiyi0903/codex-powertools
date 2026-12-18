import test from 'node:test'
import assert from 'node:assert/strict'
import { launchPolicy } from '../../src/adapters/windows/launch-policy.js'
import { simulateHandoff } from '../../src/adapters/windows/restart.js'
import { planShortcut, restoreShortcut } from '../../src/adapters/windows/shortcuts.js'

const cold = Object.freeze({
  enabled:true, hostVerified:true, entry:'package', event:'cold-start', ready:false,
  cold:true, restarted:false, activeWork:false, draft:false,
  safeToClose:true, handoffReady:true, chain:'test-chain'
})
const success = { normalExit:true, reopened:true, successorVerified:true, ready:true }
function coordinator() {
  const claimed = new Set()
  return chain => {
    if (claimed.has(chain)) return false
    claimed.add(chain)
    return true
  }
}

test('already ready mounts, unclear readiness waits, disabled or unknown host skips', () => {
  assert.equal(launchPolicy({ ...cold, ready:true }), 'mount')
  assert.equal(launchPolicy({ ...cold, ready:undefined }), 'wait')
  assert.equal(launchPolicy({ ...cold, enabled:false, ready:true }), 'skip')
  assert.equal(launchPolicy({ ...cold, hostVerified:false, ready:true }), 'skip')
})

test('C2 requires every safety fact, including explicit absence of work and drafts', () => {
  assert.equal(launchPolicy(cold), 'request-normal-restart')
  for (const key of Object.keys(cold).filter(key => typeof cold[key] === 'boolean')) {
    for (const value of [undefined, null, !cold[key], 'false']) {
      assert.notEqual(launchPolicy({ ...cold, [key]:value }), 'request-normal-restart', key)
    }
  }
  for (const event of ['disconnect','refresh','switch','resume',undefined]) {
    assert.equal(launchPolicy({ ...cold, event }), 'skip')
  }
  assert.equal(launchPolicy({ ...cold, entry:'unknown' }), 'skip')
})

test('one simulated attempt shared by old and replacement helper per chain', () => {
  const claim = coordinator()
  assert.equal(simulateHandoff(cold, claim, success), 'mount')
  assert.equal(simulateHandoff({ ...cold }, claim, success), 'skip')
  assert.equal(simulateHandoff({ ...cold, chain:'new' }, claim, success), 'mount')
  assert.equal(simulateHandoff({ ...cold, chain:null }, claim, success), 'skip')
  assert.equal(simulateHandoff(cold, () => undefined, success), 'skip')
})

test('exit refused, failed reopen, unverified successor or missing readiness stop retries', () => {
  for (const [field, result] of [['normalExit','exit-stopped'],['reopened','reopen-failed'],
    ['successorVerified','unavailable'],['ready','unavailable']]) {
    const claim = coordinator()
    assert.equal(simulateHandoff(cold, claim, { ...success, [field]:false }), result)
    assert.equal(simulateHandoff(cold, claim, success), 'skip')
  }
})

const link = { id:'L', valid:true, targetVerified:true, target:'示例 目录/app.exe', args:['--name','含 空格'] }
const port = 12345
const option = '--remote-debugging-port=12345'

test('verified shortcut directs startup with one option and exact argument rollback', () => {
  assert.equal(launchPolicy({ ...cold, entry:'shortcut', valid:true }), 'direct')
  const { action, change } = planShortcut(link, port)
  assert.equal(action, 'append')
  assert.deepEqual(change.after, ['--name','含 空格',option])
  const installed = { ...link, args:change.after }
  assert.equal(planShortcut(installed, port).action, 'keep')
  assert.deepEqual(restoreShortcut(installed, change), link.args)
  assert.equal(restoreShortcut(installed, null), null)
})

test('invalid or unrelated links, ambiguous and conflicting options are left alone', () => {
  assert.equal(launchPolicy({ ...cold, entry:'shortcut', valid:false }), 'skip')
  for (const patch of [{ valid:false },{ targetVerified:false },{ target:'' },{ args:null },
    { args:['--'] },{ args:[option,option] },{ args:['--remote-debugging-port=9'] },
    { args:['--remote-debugging-port','12345'] }]) {
    assert.equal(planShortcut({ ...link, ...patch }, port).action, 'skip')
  }
})

test('restore never overwrites a later edit or a replaced target', () => {
  const { change } = planShortcut(link, port)
  for (const patch of [{ id:'other' }, { target:'updated.exe' }, { args:[...change.after,'--user'] },
    { args:['--name','new',option] }, { valid:false }]) {
    assert.equal(restoreShortcut({ ...link, args:change.after, ...patch }, change), null)
  }
})
