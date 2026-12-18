// Temporary Windows acceptance run. No persistent launcher or shortcut changes.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectPage, pageTargets } from '../src/adapters/desktop/cdp.js'
import { pageSource } from '../src/adapters/desktop/page.js'
import { openQuotaService } from '../src/adapters/app-server/stdio.js'
import { createMetrics } from '../src/bootstrap/metrics.js'
import { createDesktop } from '../src/bootstrap/desktop.js'

function powershell(code) {
  const utf8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ErrorActionPreference="Stop"; '
  return execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',utf8 + code],
    { encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','ignore'], timeout:12000 }).trim()
}

function installed() {
  const data = JSON.parse(powershell(`
    $app=Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    $exe=Join-Path $app.InstallLocation 'app\\ChatGPT.exe'
    $running=@(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue)
    [pscustomobject]@{exe=$exe; running=$running.Count; version=$app.Version.ToString()
      cli=(Join-Path $app.InstallLocation 'app\\resources\\codex.exe')} | ConvertTo-Json -Compress`))
  if (!existsSync(data.exe) || !existsSync(data.cli)) throw Error('package')
  return data
}

function ports(pid) {
  const result = powershell(`
    $items=@(Get-NetTCPConnection -State Listen -OwningProcess ${Number(pid)} -ErrorAction SilentlyContinue)
    foreach ($item in $items) {
      if ($item.LocalAddress -eq '127.0.0.1') { $item.LocalPort }
    }`)
  return result.split(/\s+/).map(Number).filter(p => p > 0)
}

async function run() {
  const app = installed()
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const local = { state:join(home,'state_5.sqlite'), history:join(home,'thread_history_1.sqlite'),
    root:join(home,'sessions') }
  console.log('Codex', app.version, '·', app.running ? '检测到运行中实例' : '可冷启动',
    '·', existsSync(local.state) ? '索引存在' : '未找到索引')
  if (process.argv.includes('--check')) return
  if (app.running) {
    console.log('请保存工作，在托盘或应用菜单完全退出 ChatGPT / Codex 后再运行。未重启。')
    process.exitCode = 2
    return
  }
  const source = await pageSource()
  const client = spawn(app.exe, ['--remote-debugging-address=127.0.0.1','--remote-debugging-port=0'],
    { detached:true, stdio:'ignore' })
  let ended = false
  let stopping = false
  client.on('error', () => { ended = true })
  client.on('exit', () => { ended = true })
  client.unref()
  const input = createInterface({ input:process.stdin })
  const sessions = new Map()
  const observers = new Set()
  let service, desktop, approved = false
  const identity = {
    current:() => approved ? service?.current() : null,
    subscribe(fn) { observers.add(fn); return () => observers.delete(fn) }
  }
  const stop = () => { stopping = true }
  process.on('SIGINT', stop)
  input.on('SIGINT', stop)
  input.on('line', line => {
    const cmd = line.trim().toLowerCase()
    if (cmd === 'q') stop()
    if (cmd === 'y' || cmd === 'n') {
      approved = cmd === 'y' && Boolean(service?.current())
      for (const fn of observers) fn()
    }
  })
  async function drop(id) {
    const item = sessions.get(id)
    sessions.delete(id)
    item.handle.disconnect()
    await item.page.evaluate('window.__powertoolsAcceptance?.stop()').catch(() => {})
    item.page.close()
  }
  try {
    console.log('等待本次启动的客户端就绪。输入 q 回车可卸载本次标记。')
    let port
    const deadline = Date.now() + 45000
    while (!ended && !port && !stopping && Date.now() < deadline) {
      await sleep(1000)
      if (ended) break
      for (const candidate of ports(client.pid)) {
        try {
          const pages = await pageTargets(candidate)
          if (pages.length) { port = candidate; break }
        } catch { /* page not ready */ }
      }
    }
    if (!port || ended || stopping) {
      if (!stopping) {
        console.log(ended ? '启动进程已退出或转交，未连接其他实例。' : '未发现本机调试连接或可识别的 Codex 主页面。')
        process.exitCode = 3
      }
      return
    }
    console.log('本机页面连接就绪。')
    try {
      service = await openQuotaService(app.cli)
      const email = service.current()
      console.log('请核对当前桌面账号与官方服务账号', email.slice(0,2) + '***@' + email.split('@').at(-1))
      console.log('一致请输 y 回车启用额度。跳过则只测会话。切号前输 n 回车停用额度。')
    } catch { console.log('官方额度服务未就绪，继续验证会话。') }
    const metrics = createMetrics({ identity, transport:service, local })
    desktop = createDesktop(null, host => ({
      render(anchor, status, data) { host.data = data },
      remove() { host.data = {} }
    }), metrics)

    let next = 0
    async function inspect(target) {
      let item = sessions.get(target.id)
      if (!item) {
        const page = await connectPage(port, target.id)
        const host = {
          window:target.id, startup:{ enabled:true, hostVerified:true, ready:true },
          state:{}, data:{},
          read() {
            const { mounted, thread } = this.state
            return { composers:mounted ? [{ visible:true, verified:Boolean(thread), thread,
              anchor:{ isConnected:true } }] : [] }
          },
          subscribe(fn) { this.emit = fn; return () => { this.emit = null } }
        }
        host.document = host
        item = { host, page, handle:desktop.connect(host), index:++next }
        sessions.set(target.id, item)
      }
      const { page, host, handle } = item
      const state = await page.evaluate('window.__powertoolsAcceptance?.poll()') ?? await page.evaluate(source)
      if (state.revision !== host.state.revision && host.state.mounted) {
        host.state = {}
        host.emit({ type:'view.changed' })
      }
      host.state = state
      host.emit({ type:'view.changed' })
      if (state.refresh) host.emit({ type:'quota.refresh' })
      if (state.mounted) {
        await handle.update()
        const applied = await page.evaluate('window.__powertoolsAcceptance?.apply(' +
          Number(state.revision) + ',' + JSON.stringify(host.data) + ')')
        if (!applied) return
      }
      const status = !state.mounted ? '等待唯一输入框' : [
        '已挂载', state.thread ? '线程已识别' : '线程不可用',
        '上下文' + (host.data.context?.status === 'ready' ? '已读取' : '暂无'),
        '速度' + (host.data.speed?.status === 'ready' ? '已读取' : '暂无'),
        '额度' + (host.data.quota?.status ?? '未启用')
      ].join(' · ')
      if (status !== item.status) console.log('窗口',item.index,status)
      item.status = status
    }

    while (!stopping && !ended) {
      const pages = await pageTargets(port)
      for (const id of sessions.keys()) {
        if (!pages.some(p => p.id === id)) await drop(id)
      }
      for (const page of pages) {
        try { await inspect(page) } catch {
          if (sessions.has(page.id)) await drop(page.id)
          console.log('页面不可用或已刷新，等待重连。')
        }
      }
      await sleep(1000)
    }
  } finally {
    for (const id of sessions.keys()) await drop(id)
    desktop?.disable()
    await service?.close()
    input.close()
    process.off('SIGINT', stop)
    console.log('验收助手已停止。请完全退出本次客户端，再从原图标打开以关闭临时调试连接。')
  }
}

run().catch(() => {
  console.error('验收未完成。请核对 Windows 应用包、Node 24 和进程状态。')
  process.exitCode = 1
})
