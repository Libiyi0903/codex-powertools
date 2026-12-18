import { mountContext } from '../context/context.js'
import { mountSpeed } from '../speed/speed.js'
import { mountQuota } from '../quota/quota.js'

const selector = '[data-cpt-marker="phase1"]'

// Only bundled, static resources are supplied here. One owner per document.
export function createToolbar(document, { html, css, cards }, send = () => {}) {
  const template = document.createElement('template')
  template.innerHTML = html
  const marker = template.content.querySelector(cards ? '[data-cpt-cards]' : selector)
  let updateContext, updateSpeed, quota
  const style = document.createElement('style')
  style.textContent = css
  if (cards) {
    for (const name of ['context','speed','quota']) {
      const card = document.createElement('template')
      card.innerHTML = cards[name].html
      marker.append(card.content)
      style.textContent += '\n' + cards[name].css
    }
    updateContext = mountContext(marker.querySelector('.cpt-context'))
    updateSpeed = mountSpeed(marker.querySelector('.cpt-speed'))
    quota = mountQuota(marker.querySelector('.cpt-quota'), send)
    for (const card of marker.children) {
      card.addEventListener('toggle', () => {
        if (!card.open) return
        for (const other of marker.children) if (other !== card) other.open = false
        position(card)
      })
    }
    marker.addEventListener('keydown', e => {
      const open = marker.querySelector('details[open]')
      if (e.key === 'Escape' && open) {
        open.open = false
        open.querySelector('summary').focus()
      }
    })
  }

  function position(card) {
    const area = card.querySelector('section')
    const box = card.querySelector('summary').getBoundingClientRect()
    const { innerWidth, innerHeight } = document.defaultView
    const left = Math.min(box.left, innerWidth - area.offsetWidth - 12)
    const above = box.top - area.offsetHeight - 6
    const top = above >= 8 ? above : Math.min(box.bottom + 6, innerHeight - area.offsetHeight - 8)
    area.style.setProperty('--cpt-left', Math.max(8,left) + 'px')
    area.style.setProperty('--cpt-top', Math.max(8,top) + 'px')
  }
  const owner = document.defaultView.crypto.randomUUID()
  marker.dataset.cptOwner = owner
  style.dataset.cptOwner = owner

  // A redraw can clone the nodes before the view hint reaches the helper.
  function removeCopies() {
    for (const node of document.querySelectorAll('[data-cpt-owner="' + owner + '"]')) {
      if (node !== marker && node !== style) node.remove()
    }
  }

  function remove() {
    removeCopies()
    marker.remove()
    style.remove()
  }

  function render(anchor, status, data = {}) {
    if (!anchor?.isConnected || anchor.ownerDocument !== document) {
      remove()
      return
    }
    removeCopies()
    const label = status === 'matched' ? '会话已核对' : status === 'bound' ? '会话已绑定' : '会话不可用'
    if (cards) {
      updateContext(data.context)
      updateSpeed(data.speed)
      quota.render(data.quota)
    } else if (marker.textContent !== label) marker.textContent = label
    if (!style.isConnected) document.head.append(style)
    if (anchor.nextElementSibling !== marker) anchor.after(marker)
    const open = marker.querySelector('details[open]')
    if (open) position(open)
  }

  return { render, remove, dispose() { quota?.dispose(); remove() } }
}
