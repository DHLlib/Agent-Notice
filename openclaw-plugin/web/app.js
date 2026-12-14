const PREFIX = '@PASSPORT '
const BAUD_RATE = 115200

// 每个宿主由 packages/shared/build.mjs 注入这一份配置；缺省值让页面单独打开也能用。
// 用 meta 读取而不是内联脚本：CSP 是 script-src 'self'，内联脚本不会执行。
const HOST = {
  label: 'AI Passport',
  title: 'AI Passport · 配网',
  eyebrow: 'AI PASSPORT / SETUP',
  lede: '用 USB-C 数据线连接设备，在浏览器里完成配网。Wi‑Fi 密码只在本页和 USB 串口之间传递。',
  notifyTitle: '来自 Agent 的测试',
  flasher: false,
  deviceStatus: false,
  // 独立刷机页没有插件后端，也就没有 /passport/api/* 可用。
  deviceCard: true,
  pluginHealth: true,
  backLink: true,
  flasherUrl: '/passport/flasher/',
  ...(readHostConfig()),
}

function readHostConfig() {
  try {
    const raw = document.querySelector('meta[name="passport-host"]')?.getAttribute('content')
    return raw ? JSON.parse(raw) : {}
  } catch {
    return {}
  }
}

const state = {
  port: null,
  reader: null,
  readLoop: null,
  connected: false,
  buffer: '',
  inbox: [],
  pending: [],
}

const $ = (id) => document.getElementById(id)

function setPill(text, kind) {
  const el = $('plugin-state')
  el.textContent = text
  el.dataset.state = kind
}

function setSerialState(text, kind = '') {
  const el = $('serial-state')
  el.textContent = text
  if (kind) el.dataset.state = kind
  else delete el.dataset.state
}

function setResult(id, text, kind = '') {
  const el = $(id)
  el.textContent = text
  if (kind) el.dataset.kind = kind
  else delete el.dataset.kind
}

function appendLog(text, kind = '') {
  const el = $('log')
  const marker = kind === 'out' ? '→ ' : kind === 'in' ? '← ' : kind === 'error' ? '! ' : kind === 'warn' ? '! ' : '· '
  el.textContent += `${marker}${text}\n`
  if (el.textContent.length > 18000) el.textContent = el.textContent.slice(-12000)
  el.scrollTop = el.scrollHeight
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = /pass(word)?|token|secret|credential/i.test(key) ? '***' : redact(item)
    }
    return out
  }
  return value
}

function formatMessage(message) {
  return JSON.stringify(redact(message))
}

function formatOutgoing(command) {
  if (command.cmd === 'wifi.set') {
    return `{"cmd":"wifi.set","ssid":${JSON.stringify(command.ssid)},"password":"***"}`
  }
  return JSON.stringify(redact(command))
}

function setConnectedUi(connected) {
  state.connected = connected
  $('connect').disabled = connected
  $('disconnect').disabled = !connected
  $('wifi-submit').disabled = !connected
  $('notify-submit').disabled = !connected
  setSerialState(connected ? '已连接' : '未连接', connected ? 'ok' : '')
}

function clearPending(reason) {
  for (const pending of state.pending.splice(0)) {
    clearTimeout(pending.timer)
    pending.reject(new Error(reason))
  }
  state.inbox = []
}

async function send(command) {
  if (!state.port || !state.port.writable) throw new Error('串口未连接')
  const writer = state.port.writable.getWriter()
  try {
    await writer.write(new TextEncoder().encode(`${PREFIX}${JSON.stringify(command)}\n`))
  } finally {
    writer.releaseLock()
  }
  appendLog(formatOutgoing(command), 'out')
}

function waitFor(predicate, timeoutMs, label) {
  const index = state.inbox.findIndex((message) => {
    try {
      return predicate(message)
    } catch {
      return false
    }
  })
  if (index >= 0) return Promise.resolve(state.inbox.splice(index, 1)[0])

  return new Promise((resolve, reject) => {
    const pending = { predicate, resolve, reject, timer: null }
    pending.timer = setTimeout(() => {
      const at = state.pending.indexOf(pending)
      if (at >= 0) state.pending.splice(at, 1)
      reject(new Error(`${label || '等待设备响应'}超时`))
    }, timeoutMs)
    state.pending.push(pending)
  })
}

function handleMessage(message) {
  appendLog(formatMessage(message), 'in')
  const index = state.pending.findIndex((pending) => {
    try {
      return pending.predicate(message)
    } catch {
      return false
    }
  })
  if (index >= 0) {
    const [pending] = state.pending.splice(index, 1)
    clearTimeout(pending.timer)
    pending.resolve(message)
    return
  }
  state.inbox.push(message)
  if (state.inbox.length > 20) state.inbox.shift()
}

function handleLine(line) {
  const clean = line.replace(/\r$/, '')
  if (!clean) return
  const marker = clean.indexOf(PREFIX)
  if (marker < 0) {
    appendLog(clean.slice(0, 300))
    return
  }
  // The firmware console shares this port, so startup logs can precede the
  // protocol marker on the same line (for example: "...size@PASSPORT {...}").
  if (marker > 0) appendLog(clean.slice(0, marker).slice(-300))
  const raw = clean.slice(marker + PREFIX.length)
  try {
    handleMessage(JSON.parse(raw))
  } catch {
    appendLog(`无法解析设备响应：${raw.slice(0, 200)}`, 'error')
  }
}

async function readLoop(port) {
  const decoder = new TextDecoder()
  const reader = port.readable.getReader()
  state.reader = reader
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      state.buffer += decoder.decode(value, { stream: true })
      let newline = state.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = state.buffer.slice(0, newline)
        state.buffer = state.buffer.slice(newline + 1)
        handleLine(line)
        newline = state.buffer.indexOf('\n')
      }
    }
  } catch (error) {
    if (state.connected) appendLog(`串口读取中断：${error.message}`, 'error')
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // already released
    }
    if (state.port === port) {
      state.port = null
      state.reader = null
      setConnectedUi(false)
      clearPending('串口连接已断开')
      appendLog('设备连接已断开', 'warn')
      try {
        await port.close()
      } catch {
        // port may already be closed
      }
    }
  }
}

async function connect() {
  if (!('serial' in navigator)) {
    appendLog('当前浏览器不支持 Web Serial，请使用桌面 Chrome 或 Edge。', 'error')
    return
  }
  if (state.connected) return

  const button = $('connect')
  button.disabled = true
  button.textContent = '连接中…'
  setSerialState('请求串口…')
  setResult('wifi-result', '')
  setResult('notify-result', '')

  try {
    const port = await navigator.serial.requestPort()
    await port.open({ baudRate: BAUD_RATE })
    state.port = port
    state.buffer = ''
    state.inbox = []
    state.pending = []
    setConnectedUi(true)
    setSerialState('已连接', 'ok')
    appendLog('串口已打开，发送 ping 检查固件协议。', 'out')
    state.readLoop = readLoop(port)

    await send({ cmd: 'ping' })
    try {
      const info = await waitFor(
        (message) => message && (message.cmd === 'pong' || message.device !== undefined || message.firmware !== undefined || message.ok === true),
        3000,
        '设备握手',
      )
      const name = info.device || 'AI Passport'
      const version = info.firmware || info.version
      appendLog(`${name}${version ? ` · ${version}` : ''} 已响应`, 'in')
      setSerialState(`已连接 · ${name}`, 'ok')
      await syncDeviceAddress()
    } catch {
      appendLog('串口已打开，但没有收到 @PASSPORT 握手响应。请确认：1) 已刷入本分支固件；2) 设备停留在 Agent Link 页面；3) 没有其他程序占用串口。', 'warn')
      setSerialState('已连接 · 未识别固件', 'error')
    }
  } catch (error) {
    appendLog(`连接串口失败：${error.message}`, 'error')
    setSerialState('未连接', '')
    setConnectedUi(false)
  } finally {
    button.textContent = '连接设备'
    if (!state.connected) button.disabled = false
  }
}

// 配置页的后端只活到插件被卸载为止。后端一没，本页再握着串口就只是占坑：
// 用户换到别家宿主的配置页时会打不开设备，而且页面上看不出原因。
// 所以连续几次健康检查失败就主动断开并说明情况。
let healthMisses = 0

function startBackendWatchdog() {
  if (!HOST.pluginHealth) return
  setInterval(async () => {
    try {
      const response = await fetch('/passport/api/health', { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      healthMisses = 0
    } catch {
      healthMisses += 1
      if (healthMisses !== 3) return
      healthMisses = 0
      setPill('插件已停止', 'error')
      if (state.connected) {
        appendLog('配置页后端已停止（插件可能已卸载），已主动断开串口，其他页面可以重新连接设备。', 'error')
        await disconnect()
      } else {
        appendLog('配置页后端已停止（插件可能已卸载），可以关闭本页了。', 'error')
      }
    }
  }, 5000)
}

async function disconnect() {
  const port = state.port
  state.port = null
  state.connected = false
  setConnectedUi(false)
  clearPending('已断开连接')

  try {
    await state.reader?.cancel()
  } catch {
    // ignore
  }
  try {
    await state.readLoop
  } catch {
    // ignore
  }
  try {
    await port?.close()
  } catch {
    // ignore
  }

  state.reader = null
  state.readLoop = null
  appendLog('已断开串口', 'warn')
}

async function saveDeviceConfig(ip) {
  if (!ip) return ''
  const deviceUrl = `http://${ip}:8080`
  try {
    const response = await fetch('/passport/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceUrl, token: '' }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
    appendLog(`设备地址已保存到插件：${deviceUrl}`, 'in')
    applyDeviceState(true, deviceUrl)
    if (HOST.deviceStatus) checkDeviceStatus()
    return deviceUrl
  } catch (error) {
    appendLog(`保存设备地址失败：${error.message}`, 'warn')
    return ''
  }
}

function normalizeDeviceInput(value) {
  const raw = String(value ?? '').trim()
  if (!raw) throw new Error('请先填写设备地址，例如 http://192.168.3.78:8080')
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
  if (hasScheme && !/^https?:\/\//i.test(raw)) {
    throw new Error('设备地址只支持 http:// 或 https://')
  }
  let url
  try {
    url = new URL(hasScheme ? raw : `http://${raw}`)
  } catch {
    throw new Error('设备地址格式不对，例如 http://192.168.3.78:8080')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('设备地址只支持 http:// 或 https://')
  }
  if (!url.hostname) throw new Error('设备地址缺少主机名，例如 http://192.168.3.78:8080')
  if (!url.port && url.protocol === 'http:') url.port = '8080'
  url.hash = ''
  url.search = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

function applyDeviceState(configured, deviceUrl) {
  const mark = $('device-state')
  mark.textContent = configured ? '已保存' : '未保存'
  if (configured) mark.dataset.state = 'ok'
  else delete mark.dataset.state
  $('device-url').value = configured ? deviceUrl || '' : ''
}

async function loadDeviceConfig() {
  try {
    const response = await fetch('/passport/api/config', { cache: 'no-store' })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
    applyDeviceState(Boolean(data.configured), data.deviceUrl || '')
  } catch (error) {
    const mark = $('device-state')
    mark.textContent = '读取失败'
    mark.dataset.state = 'error'
    setResult('device-result', `读取设备地址失败：${error.message}`, 'error')
  }
}

async function handleDeviceSubmit(event) {
  event.preventDefault()
  let deviceUrl
  try {
    deviceUrl = normalizeDeviceInput($('device-url').value)
  } catch (error) {
    setResult('device-result', error.message, 'error')
    return
  }

  const button = $('device-submit')
  button.disabled = true
  setResult('device-result', '正在保存…', 'busy')
  try {
    const response = await fetch('/passport/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceUrl, token: '' }),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
    const saved = data.deviceUrl || deviceUrl
    applyDeviceState(true, saved)
    setResult('device-result', `已保存 ${saved}。会话状态会在 5 秒内推到设备；仍不上屏时检查 IP 与 Wi‑Fi 是否同一网段。`, 'ok')
    appendLog(`设备地址已保存：${saved}`, 'in')
    if (HOST.deviceStatus) checkDeviceStatus()
  } catch (error) {
    setResult('device-result', `保存失败：${error.message}`, 'error')
    appendLog(`保存设备地址失败：${error.message}`, 'warn')
  } finally {
    button.disabled = false
  }
}

async function handleDeviceClear() {
  const button = $('device-clear')
  button.disabled = true
  setResult('device-result', '正在清除…', 'busy')
  try {
    const response = await fetch('/passport/api/clear', { method: 'POST' })
    const data = await response.json().catch(() => ({}))
    if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
    applyDeviceState(false, '')
    setResult('device-result', '设备地址已清除，插件已停止推送。', 'ok')
    appendLog('设备地址已清除', 'warn')
    if (HOST.deviceStatus) checkDeviceStatus()
  } catch (error) {
    setResult('device-result', `清除失败：${error.message}`, 'error')
    appendLog(`清除设备地址失败：${error.message}`, 'warn')
  } finally {
    button.disabled = false
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Opening the USB CDC port resets the chip, so Wi-Fi is still associating for
// the first ten-odd seconds. Keep polling instead of reading once.
const DEVICE_ADDRESS_TIMEOUT_MS = 30000

async function syncDeviceAddress() {
  if (!state.connected) return
  const deadline = Date.now() + DEVICE_ADDRESS_TIMEOUT_MS
  let lastError = ''
  let attempt = 0

  setResult('device-result', '正在通过串口读取设备地址…', 'busy')
  while (state.connected && Date.now() < deadline) {
    attempt += 1
    try {
      await send({ cmd: 'wifi.status' })
      const reply = await waitFor(
        (message) => message && message.ok !== undefined && message.ip !== undefined,
        4000,
        '读取设备地址',
      )
      if (reply.connected && reply.ip) {
        const deviceUrl = `http://${reply.ip}:8080`
        const response = await fetch('/passport/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceUrl, token: '' }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
        const saved = data.deviceUrl || deviceUrl
        applyDeviceState(true, saved)
        setResult('device-result', `已从设备读取并保存 ${saved}，不需要手填。`, 'ok')
        appendLog(`设备地址已从串口读取：${saved}`, 'in')
        return
      }
      lastError = '设备还没连上 Wi‑Fi'
      setResult('device-result', '设备刚上电，正在等它连上 Wi‑Fi…（最长 30 秒）', 'busy')
    } catch (error) {
      lastError = error.message
    }
    await sleep(attempt === 1 ? 800 : 1500)
  }

  if (!state.connected) return
  setResult(
    'device-result',
    `没能自动读取地址（${lastError || '超时'}）。可以完成上面的 Wi‑Fi 配网，或手动填写。`,
    'error',
  )
  appendLog(`自动读取设备地址失败：${lastError || '超时'}`, 'warn')
}

async function handleWifiSubmit(event) {
  event.preventDefault()
  if (!state.connected) return

  const ssid = $('ssid').value.trim()
  const password = $('password').value
  if (!ssid || !password) {
    setResult('wifi-result', '请填写 SSID 和密码。', 'error')
    return
  }

  if (new TextEncoder().encode(ssid).length > 32) {
    setResult('wifi-result', 'SSID 超过 32 字节；中文 SSID 请控制在约 10 个字以内。', 'error')
    return
  }
  if (new TextEncoder().encode(password).length > 64) {
    setResult('wifi-result', 'Wi‑Fi 密码超过 64 字节。', 'error')
    return
  }

  const button = $('wifi-submit')
  button.disabled = true
  setResult('wifi-result', '正在通过 USB 发送 Wi‑Fi 凭据…', 'busy')

  try {
    await send({ cmd: 'wifi.set', ssid, password })
    const reply = await waitFor(
      (message) => message && (message.cmd === 'wifi.result' || message.ok !== undefined),
      25000,
      'Wi‑Fi 连接',
    )
    if (reply.ok === true) {
      const ip = reply.ip ? `：${reply.ip}` : ''
      const saved = await saveDeviceConfig(reply.ip)
      setResult('wifi-result', `设备已连接 Wi‑Fi${ip}${saved ? '；已保存到插件' : ''}`, saved ? 'ok' : 'busy')
      $('password').value = ''
      appendLog(`Wi‑Fi 连接成功${ip}`, 'in')
    } else {
      setResult('wifi-result', `配网失败：${reply.error || reply.reason || '设备未返回原因'}`, 'error')
    }
  } catch (error) {
    setResult('wifi-result', `${error.message}。确认固件已实现 wifi.set 命令。`, 'error')
  } finally {
    if (state.connected) button.disabled = false
  }
}

async function handleNotifySubmit(event) {
  event.preventDefault()
  if (!state.connected) return

  const title = $('notify-title').value.trim() || 'AI Passport'
  const summary = $('notify-summary').value.trim()
  const button = $('notify-submit')
  button.disabled = true
  setResult('notify-result', '正在发送…', 'busy')

  try {
    await send({ cmd: 'notify', title, summary, status: 'success' })
    const reply = await waitFor((message) => message && message.ok !== undefined, 5000, '通知发送')
    if (reply.ok === true) setResult('notify-result', '设备已接收测试通知。', 'ok')
    else setResult('notify-result', `设备拒绝：${reply.error || '未知原因'}`, 'error')
  } catch (error) {
    setResult('notify-result', `${error.message}。确认固件已实现 notify 命令。`, 'error')
  } finally {
    if (state.connected) button.disabled = false
  }
}

function checkBrowserSupport() {
  const hint = $('browser-hint')
  const messages = []
  if (!('serial' in navigator)) messages.push('当前浏览器不支持 Web Serial，请使用桌面 Chrome 或 Edge。')
  if (!window.isSecureContext) messages.push('当前页面不是安全上下文，请通过 http://127.0.0.1 打开。')
  const host = location.hostname.replace(/^\[|\]$/g, '')
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    messages.push(`Web Serial 需要在本机地址打开；当前是 ${location.hostname}。`)
  }
  if (!messages.length) return
  hint.hidden = false
  hint.textContent = messages.join(' ')
  $('connect').disabled = true
}

async function checkPluginHealth() {
  try {
    const response = await fetch('/passport/api/health', { cache: 'no-store' })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = await response.json()
    setPill('插件已加载', 'ok')
    appendLog(`插件路由正常 · v${data.version || '?'}`, 'in')
    if (data.configured) {
      appendLog(`已保存设备：${data.deviceUrl}`, 'in')
    } else {
      appendLog('尚未保存设备地址；在「设备地址」里填写后才会推送会话状态。', 'in')
    }
  } catch (error) {
    setPill('插件路由不可用', 'error')
    appendLog(`插件健康检查失败：${error.message}`, 'error')
  }
}

let lastDeviceStatusKey = ''

function setDeviceStatus(el, key, className, text, logLine, logKind) {
  if (lastDeviceStatusKey === key) return
  lastDeviceStatusKey = key
  el.className = className
  el.textContent = text
  if (logLine) appendLog(logLine, logKind)
}

// Kimi Code / Claude Code 的设置服务器提供 /passport/api/device，
// 可以在页面上直接显示「设备是否已联网」。DSH 没有该端点，因此由配置关闭。
async function checkDeviceStatus() {
  const el = $('device-status')
  if (!el) return
  el.hidden = false
  try {
    const response = await fetch('/passport/api/device', { cache: 'no-store' })
    const data = await response.json()
    if (!response.ok || !data.ok) throw new Error(`HTTP ${response.status}`)
    if (!data.configured) {
      // 首次打开时 config.json 可能还没由后台发现写入；页面稍后会重查。
      setDeviceStatus(
        el,
        'not-configured',
        'hint hint-warn',
        '设备还没有保存地址。请用 USB 连接设备完成配网，或在下方填写设备地址。',
      )
      return
    }
    if (data.online) {
      setDeviceStatus(
        el,
        `online:${data.deviceUrl}:${data.firmware || ''}`,
        'hint hint-ok',
        `设备已在局域网在线${data.firmware ? ` · 固件 ${data.firmware}` : ''}。不需要 USB 配网。`,
        `设备在线：${data.deviceUrl}`,
        'in',
      )
    } else {
      setDeviceStatus(
        el,
        `offline:${data.deviceUrl}`,
        'hint hint-warn',
        `设备已配置，但当前无法访问 ${data.deviceUrl}。请检查 Wi‑Fi 或设备电源。`,
        `设备离线：${data.deviceUrl}`,
        'warn',
      )
    }
  } catch (error) {
    setDeviceStatus(el, `error:${error.message}`, 'hint hint-warn', `设备状态检测失败：${error.message}`)
  }
}

// 把宿主差异收敛到这里：标题、眉标、说明、测试通知默认值、可选卡片。
function applyHostConfig() {
  document.title = HOST.title
  const eyebrow = $('eyebrow')
  if (eyebrow) eyebrow.textContent = HOST.eyebrow
  const lede = $('lede')
  if (lede && HOST.lede) lede.textContent = HOST.lede
  const notify = $('notify-title')
  if (notify && HOST.notifyTitle) notify.value = HOST.notifyTitle
  const flasher = $('flasher-hint')
  if (flasher) flasher.hidden = !HOST.flasher
  const flasherLink = $('flasher-link')
  if (flasherLink && HOST.flasherUrl) flasherLink.href = HOST.flasherUrl
  // 没有插件后端的页面（独立刷机页）不显示设备地址卡片，也不显示插件状态药丸。
  const deviceCard = $('device-card')
  if (deviceCard) deviceCard.hidden = !HOST.deviceCard
  const pill = $('plugin-state')
  if (pill) pill.hidden = !HOST.pluginHealth
  // 独立页没有「返回宿主」的概念，整条链接连同分隔符一起藏掉。
  if (!HOST.backLink) {
    for (const id of ['back-to-dsh', 'back-sep']) {
      const node = $(id)
      if (node) node.hidden = true
    }
  }
  // 卡片被隐藏后步骤序号会跳号（02 → 04），按可见卡片重新编号。
  let step = 0
  for (const node of document.querySelectorAll('.card .step')) {
    if (node.closest('.card')?.hidden) continue
    step += 1
    node.textContent = String(step).padStart(2, '0')
  }
  // 页面里还有几处文案带宿主名，统一在这里替换，避免又多一份手写副本。
  for (const node of document.querySelectorAll('.host-label')) node.textContent = HOST.label
}

function init() {
  applyHostConfig()
  checkBrowserSupport()
  if (HOST.pluginHealth) checkPluginHealth()
  if (HOST.pluginHealth) startBackendWatchdog()
  if (HOST.deviceCard) loadDeviceConfig()
  if (HOST.deviceStatus) {
    checkDeviceStatus()
    // 后台发现或串口保存可能晚于页面首次加载，定期重查让提示自动更新。
    window.setInterval(checkDeviceStatus, 5000)
  }

  $('connect').addEventListener('click', connect)
  $('disconnect').addEventListener('click', disconnect)
  $('wifi-form').addEventListener('submit', handleWifiSubmit)
  $('device-form').addEventListener('submit', handleDeviceSubmit)
  $('device-clear').addEventListener('click', handleDeviceClear)
  $('notify-form').addEventListener('submit', handleNotifySubmit)
  $('toggle-password').addEventListener('click', () => {
    const input = $('password')
    const show = input.type === 'password'
    input.type = show ? 'text' : 'password'
    $('toggle-password').textContent = show ? '隐藏' : '显示'
    $('toggle-password').setAttribute('aria-label', show ? '隐藏密码' : '显示密码')
  })
  $('clear-log').addEventListener('click', () => {
    $('log').textContent = ''
  })
  $('back-to-dsh')?.addEventListener('click', (event) => {
    event.preventDefault()
    if (history.length > 1) history.back()
  })

  navigator.serial?.addEventListener('disconnect', (event) => {
    if (event.port === state.port) {
      appendLog('USB 设备已拔出', 'warn')
      disconnect()
    }
  })

  window.addEventListener('beforeunload', () => {
    state.port?.close().catch(() => {})
  })
}

init()
