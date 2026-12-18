import { contextCard } from '../../contracts/metrics.js'

const integer = new Intl.NumberFormat('zh-CN')
const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits:2 })
const ratio = value => value === null ? '—' : percent.format(value) + '%'

export function mountContext(root) {
  const fields = ['used','capacity','remaining','cached','fresh']
  return function render(input) {
    const card = contextCard(input)
    const ready = card.status === 'ready'
    root.querySelector('[data-value]').textContent = ready ? ratio(card.occupancy)
      : card.status === 'loading' ? '…' : '—'
    for (const field of fields) {
      root.querySelector('[data-' + field + ']').textContent = ready && card[field] !== null
        ? integer.format(card[field]) : '—'
    }
    root.querySelector('[data-hit-rate]').textContent = ready ? ratio(card.hitRate) : '—'
  }
}
