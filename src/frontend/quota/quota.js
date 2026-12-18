import { quotaCard } from '../../contracts/metrics.js'

const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits:2 })
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle:'short', timeStyle:'medium' })

function period(minutes) {
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天'
  if (minutes % 60 === 0) return minutes / 60 + ' 小时'
  return minutes + ' 分钟'
}

function countdown(ms) {
  if (ms === null) return '—'
  if (ms === 0) return '已到期'
  const seconds = Math.ceil(ms / 1000)
  const days = Math.floor(seconds / 86400)
  const parts = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
  return (days ? days + ' 天 ' : '') + parts.map(n => String(n).padStart(2, '0')).join(':')
}

export function mountQuota(root, send) {
  const refresh = root.querySelector('[data-refresh]')
  const summary = root.querySelector('[data-value]')
  const status = root.querySelector('[data-status]')
  const list = root.querySelector('[data-windows]')
  const template = root.querySelector('template')
  const onRefresh = () => send({ type:'quota.refresh' })
  refresh.addEventListener('click', onRefresh)

  function render(input) {
    const card = quotaCard(input)
    const windows = card.windows || []
    const stale = card.status === 'stale'
    refresh.disabled = card.status === 'loading'
    status.textContent = windows.length ? (stale ? '已过期 · 采样于 ' : '更新于 ') + date.format(card.sampledAt)
      : refresh.disabled ? '正在刷新' : '暂无可核实的额度'
    summary.textContent = windows.length ? (stale ? '已过期 ' : '') +
      windows.map(w => period(w.minutes) + ' ' + percent.format(w.remaining) + '%').join(' · ')
      : refresh.disabled ? '…' : '—'

    // Refresh numbers in place on clock ticks. Remove obsolete windows on switch.
    while (list.childElementCount > windows.length) list.lastElementChild.remove()
    windows.forEach((w, index) => {
      if (!list.children[index]) list.append(template.content.cloneNode(true))
      const item = list.children[index]
      const field = name => item.querySelector('[data-' + name + ']')
      field('period').textContent = period(w.minutes) + ' · 剩余 ' + percent.format(w.remaining) + '%'
      field('reset').textContent = w.resetMs === null ? '—' : date.format(w.resetMs)
      field('left').textContent = countdown(w.leftMs)
      item.querySelector('.cpt-quota-bar span').style.width = w.remaining + '%'
      const line = item.querySelector('.cpt-quota-bar i')
      const pace = field('pace')
      line.hidden = pace.hidden = stale || w.reference === null || w.delta === null
      line.style.left = line.hidden ? '' : w.reference + '%'
      const delta = Math.abs(Number(w.delta?.toFixed(2)))
      pace.textContent = pace.hidden ? '' : delta === 0 ? '与匀速参考持平'
        : '比匀速' + (w.delta < 0 ? '少 ' : '多 ') + percent.format(delta) + ' 个百分点'
    })
  }
  return { render, dispose() {
    refresh.removeEventListener('click', onRefresh)
    render(null)
  } }
}
