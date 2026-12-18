// Disposable worker. The parent owns the simulated cold chain, not a desktop instance.
import { simulateHandoff } from '../../src/adapters/windows/restart.js'
import { launchPolicy } from '../../src/adapters/windows/launch-policy.js'

process.once('message', state => {
  if (launchPolicy(state) !== 'request-normal-restart') {
    process.send('skip', () => process.disconnect())
    return
  }
  process.once('message', grant => {
    const result = simulateHandoff(state, chain => chain === grant.chain && grant.allowed, {
      normalExit:true, reopened:true, successorVerified:true, ready:true
    })
    process.send(result, () => process.disconnect())
  })
  process.send({ claim:state.chain })
})
