const PREFIX = '@PASSPORT '
const BAUD_RATE = 115200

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

function setDeviceState(text, kind) {
  const el = $('device-state')
  el.textContent = text
  if (kind) el.dataset.state = kind
  else delete el.dataset.state
}

function setSerialState(text, kind = '') {
  const el = $('serial-state')
  el.textContent = text
  if (kind) el.dataset.state = kind
  else delete el.dataset.state
}

function setResult(text, kind = '') {
  const el = $('wifi-result')
  el.textContent = text
  if (kind) el.dataset.kind = kind
  else delete el.dataset.kind
}

function appendLog(text, kind = '') {
  const el = $('log')
  const marker = kind === 'out' ? '> ' : kind === 'in' ? '< ' : kind === 'error' ? '! ' : kind === 'warn' ? '! ' : '- '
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
  setSerialState(connected ? '已连接' : '未连接', connected ? 'ok' : '')
  setDeviceState(connected ? 'USB 已连接' : '未连接', connected ? 'ok' : 'pending')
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
  setResult('')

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
      setDeviceState('设备已识别', 'ok')
    } catch {
      appendLog('串口已打开，但没有收到 @PASSPORT 握手响应。请确认：1) 已刷入 Agent Notice 固件；2) 没有其他程序占用串口；3) 设备已上电。', 'warn')
      setSerialState('已连接 · 未识别固件', 'error')
      setDeviceState('未识别固件', 'error')
    }
  } catch (error) {
    appendLog(`连接串口失败：${error.message}`, 'error')
    setSerialState('未连接')
    setConnectedUi(false)
  } finally {
    button.textContent = '连接设备'
    if (!state.connected) button.disabled = false
  }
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

async function handleWifiSubmit(event) {
  event.preventDefault()
  if (!state.connected) return

  const ssid = $('ssid').value.trim()
  const password = $('password').value
  if (!ssid || !password) {
    setResult('请填写 SSID 和密码。', 'error')
    return
  }

  if (new TextEncoder().encode(ssid).length > 32) {
    setResult('SSID 超过 32 字节；中文 SSID 请控制在约 10 个字以内。', 'error')
    return
  }
  if (new TextEncoder().encode(password).length > 64) {
    setResult('Wi‑Fi 密码超过 64 字节。', 'error')
    return
  }

  const button = $('wifi-submit')
  button.disabled = true
  setResult('正在通过 USB 发送 Wi‑Fi 凭据…', 'busy')
  setDeviceState('正在连接 Wi‑Fi', 'pending')

  try {
    await send({ cmd: 'wifi.set', ssid, password })
    const reply = await waitFor(
      (message) => message && (message.cmd === 'wifi.result' || message.ok !== undefined),
      25000,
      'Wi‑Fi 连接',
    )
    if (reply.ok === true) {
      const ip = reply.ip ? ` · ${reply.ip}` : ''
      setResult(`设备已连接 Wi‑Fi${ip}。现在可以安装任意 Agent 插件。`, 'ok')
      $('password').value = ''
      setDeviceState('已完成配网', 'ok')
      appendLog(`Wi‑Fi 连接成功${ip}`, 'in')
    } else {
      setResult(`配网失败：${reply.error || reply.reason || '设备未返回原因'}`, 'error')
      setDeviceState('配网失败', 'error')
    }
  } catch (error) {
    setResult(`${error.message}。确认固件已实现 wifi.set 命令。`, 'error')
    setDeviceState('配网失败', 'error')
  } finally {
    if (state.connected) button.disabled = false
  }
}

function checkBrowserSupport() {
  const hint = $('browser-hint')
  const messages = []
  if (!('serial' in navigator)) {
    messages.push('当前浏览器不支持 Web Serial，请使用桌面 Chrome 或 Edge。')
  }
  if (!window.isSecureContext) {
    messages.push('Web Serial 需要安全上下文，请从 http://127.0.0.1 或 HTTPS 打开本页。')
  }
  if (!messages.length) return
  hint.hidden = false
  hint.textContent = messages.join(' ')
  $('connect').disabled = true
}

function init() {
  checkBrowserSupport()

  $('connect').addEventListener('click', connect)
  $('disconnect').addEventListener('click', disconnect)
  $('wifi-form').addEventListener('submit', handleWifiSubmit)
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
