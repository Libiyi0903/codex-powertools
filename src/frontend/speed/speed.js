import { speedCard } from '../../contracts/metrics.js'

const modes = {
  generation:['生成速度','按同一请求的有效流式生成时间计算。'],
  request:['请求均速','按完整请求耗时计算，包含首字等待。'],
  turn:['整轮均速','包含等待和工具调用，可能涉及多次请求。']
}

export function mountSpeed(root) {
  const set = (key, text) => { root.querySelector('[data-' + key + ']').textContent = text }
  return function render(input) {
    const card = speedCard(input)
    if (card.status !== 'ready') {
      set('value', card.status === 'loading' ? '…' : '—')
      for (const key of ['mode','duration','output']) set(key, '—')
      set('note', card.status === 'loading' ? '正在核对计时。' : '暂无可信的输出量和计时。')
      return
    }
    const [mode, note] = modes[card.mode]
    const prefix = card.mode === 'generation' ? '' : mode + ' '
    set('value', prefix + card.value.toFixed(1) + ' tok/s')
    set('mode', mode)
    set('output', card.output.toLocaleString('zh-CN') + ' Token')
    set('duration', (card.elapsedMs / 1000).toLocaleString('zh-CN') + ' 秒')
    set('note', note)
  }
}
