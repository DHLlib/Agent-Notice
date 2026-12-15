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
  backend: true,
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

const $ = (id) => document.getElementById(id)
const state = {
  port: null,
  reader: null,
  readLoop: null,
  connected: false,
  buffer: '',
  inbox: [],
  pending: [],
  backend: HOST.backend !== false,
  serialDevice: null,
  wifiBusy: false,
  scanning: false,
  config: null,
  scanDevices: [],
  generatedTimer: null,
  healthMisses: 0,
  refreshTimer: null,
}
const session = {
  capability: '',
  csrf: '',
  ready: false,
}

function normalizeDeviceId(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  let hex = ''
  if (/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(raw)) hex = raw.replaceAll(':', '')
  else if (/^[0-9a-f]{2}(?:-[0-9a-f]{2}){5}$/.test(raw)) hex = raw.replaceAll('-', '')
  else if (/^[0-9a-f]{12}$/.test(raw)) hex = raw
  else return ''
  if (/^0{12}$/.test(hex) || /^f{12}$/.test(hex)) return ''
  return hex.match(/../g).join(':')
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function append(parent, ...nodes) {
  for (const node of nodes) {
    if (node) parent.append(node)
  }
  return parent
}

function clear(node) {
  if (node) node.replaceChildren()
}

function setPill(text, kind) {
  const node = $('plugin-state')
  if (!node) return
  node.textContent = text
  node.dataset.state = kind
}

function setSerialState(text, kind = '') {
  const node = $('serial-state')
  node.textContent = text
  if (kind) node.dataset.state = kind
  else delete node.dataset.state
}

function setResult(id, text, kind = '') {
  const node = $(id)
  if (!node) return
  node.textContent = text
  if (kind) node.dataset.kind = kind
  else delete node.dataset.kind
}

function appendLog(text, kind = '') {
  const node = $('log')
  const marker = kind === 'out' ? '→ ' : kind === 'in' ? '← ' : kind === 'error' ? '! ' : kind === 'warn' ? '! ' : '· '
  node.textContent += `${marker}${text}\n`
  if (node.textContent.length > 18000) node.textContent = node.textContent.slice(-12000)
  node.scrollTop = node.scrollHeight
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

function sessionHeader() {
  return { 'X-Passport-Capability': session.capability }
}

function setSessionExpired(message) {
  const hint = $('session-hint')
  if (hint) {
    hint.hidden = false
    hint.textContent = message
  }
  setPill('会话能力无效', 'error')
  for (const id of ['scan', 'notify-submit']) {
    const node = $(id)
    if (node) node.disabled = true
  }
}

async function api(path, options = {}) {
  if (!session.ready) {
    const error = new Error('缺少本次会话能力，请从宿主重新打开配置页')
    error.code = 'CAPABILITY_MISSING'
    throw error
  }
  const method = options.method || 'GET'
  const headers = sessionHeader()
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json'
    headers['X-Passport-CSRF'] = session.csrf
  }
  let response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
      credentials: 'omit',
    })
  } catch {
    const error = new Error('无法连接本地配置服务')
    error.code = 'NETWORK'
    throw error
  }
  const data = await response.json().catch(() => ({}))
  if (response.status === 401 && data.code === 'CAPABILITY_REQUIRED') {
    setSessionExpired('本次配置页会话能力已失效。请从宿主设置/命令重新打开配置页。')
    const error = new Error('会话能力无效或已过期')
    error.code = 'CAPABILITY_REQUIRED'
    throw error
  }
  return { httpStatus: response.status, ...data }
}

// ------------------------------------------------------------------ serial

function setConnectedUi(connected) {
  state.connected = connected
  $('connect').disabled = connected
  $('disconnect').disabled = !connected
  updateWifiButton()
  updateNotifyButton()
  if (!connected) resetSerialDevice()
  setSerialState(connected ? '已连接' : '未连接', connected ? 'ok' : '')
}

function updateNotifyButton() {
  const button = $('notify-submit')
  if (!button) return
  if (state.backend) button.disabled = !session.ready
  else button.disabled = !state.connected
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

function resetTokenSelection() {
  const checkbox = $('token-generate')
  if (checkbox) checkbox.checked = false
  for (const radio of document.querySelectorAll('input[name="token-action"]')) radio.checked = false
  const current = $('current-token')
  if (current) current.value = ''
  const field = $('current-token-field')
  if (field) field.hidden = true
  for (const id of ['token-none', 'token-set', 'token-error']) {
    const node = $(id)
    if (node) node.hidden = true
  }
}

function resetSerialDevice() {
  state.serialDevice = null
  const section = $('token-section')
  if (section) section.hidden = true
  resetTokenSelection()
  const summary = $('serial-summary')
  if (summary) summary.hidden = true
  const hint = $('serial-required-hint')
  if (hint) hint.hidden = false
}

function normalizeTokenState(value) {
  return value === 'none' || value === 'set' || value === 'error' ? value : 'unknown'
}

function parseSerialInfo(info) {
  const deviceId = normalizeDeviceId(info.deviceId)
  const apiVersion = Number(info.apiVersion)
  const tokenState = normalizeTokenState(info.tokenState)
  const tokenRequired = typeof info.tokenRequired === 'boolean' ? info.tokenRequired : null
  const supported = apiVersion === 2 && Boolean(deviceId) && tokenState !== 'unknown' && tokenRequired !== null
  return {
    name: info.device || 'AI Passport',
    firmware: info.firmware || info.version || '',
    deviceId,
    apiVersion,
    tokenState,
    tokenRequired,
    supported,
  }
}

function renderTokenSection(device) {
  const section = $('token-section')
  if (!section) return
  resetTokenSelection()
  if (!state.backend || !device.supported) {
    section.hidden = true
    return
  }
  section.hidden = false
  const note = $('token-note')
  if (device.tokenState === 'none') {
    $('token-none').hidden = false
    if (note) note.textContent = '设备当前没有 token。勾选生成会创建一个新的配对 token；不勾选则保持开放访问。'
  } else if (device.tokenState === 'set') {
    $('token-set').hidden = false
    if (note) note.textContent = '设备当前已有 token。所有未选择的 token 操作都不会提交。'
  } else {
    $('token-error').hidden = false
    if (note) note.textContent = '设备 token 读取失败时不能把它当作开放设备。'
  }
}

function currentTokenAction() {
  const device = state.serialDevice
  if (!state.backend || !device || !device.supported) return null
  if (device.tokenState === 'none') return $('token-generate').checked ? 'generate' : 'open'
  const radio = document.querySelector('input[name="token-action"]:checked')
  if (!radio) return null
  if (radio.value === 'keep' && !$('current-token').value.trim()) return null
  return radio.value
}

function updateWifiButton() {
  const button = $('wifi-submit')
  if (!button) return
  let enabled = state.connected && Boolean(state.serialDevice) && !state.wifiBusy
  if (enabled && state.backend) {
    enabled = enabled && session.ready && state.serialDevice.supported && Boolean(currentTokenAction())
  }
  if (enabled && !state.backend) enabled = true
  button.disabled = !enabled
  const hint = $('serial-required-hint')
  if (hint) hint.hidden = Boolean(state.connected && state.serialDevice)
}

function handleSerialInfo(info) {
  const device = parseSerialInfo(info)
  state.serialDevice = device
  const summary = $('serial-summary')
  if (summary) {
    summary.hidden = false
    const idText = device.deviceId || '未提供 deviceId'
    if (device.supported) {
      summary.textContent = `${device.name}${device.firmware ? ` · 固件 ${device.firmware}` : ''} · deviceId ${idText} · ${device.tokenRequired ? '需要 token' : '无需 token'}（${device.tokenState}）`
    } else if (state.backend) {
      summary.textContent = `${device.name}${device.firmware ? ` · 固件 ${device.firmware}` : ''}：固件不支持新配对协议（需要 apiVersion 2、deviceId、tokenState、tokenRequired）。请先升级固件；旧固件不能用于本配网流程。`
    } else {
      summary.textContent = `${device.name}${device.firmware ? ` · 固件 ${device.firmware}` : ''}（此独立页面仅提供 USB 配网，不保存设备配置或修改 token）`
    }
  }
  setSerialState(device.supported ? `已识别 · ${device.name}` : `已连接 · ${device.name}`, device.supported ? 'ok' : 'error')
  renderTokenSection(device)
  updateWifiButton()
  if (state.backend && device.supported) {
    appendLog(`设备身份：${device.deviceId}，token ${device.tokenRequired ? '已启用' : '未启用'}`, 'in')
  }
  if (state.backend) refreshConfig()
}

async function connect() {
  if (!('serial' in navigator)) {
    appendLog('当前浏览器不支持 Web Serial，请使用桌面 Chrome 或 Edge。', 'error')
    return
  }
  if (state.connected) return
  const button = $('connect')
  button.disabled = true
  button.textContent = '识别中…'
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
    appendLog('串口已打开；发送 ping 校验固件协议。', 'out')
    state.readLoop = readLoop(port)
    await send({ cmd: 'ping' })
    try {
      const info = await waitFor(
        (message) => message && (message.device !== undefined || message.firmware !== undefined || message.cmd === 'pong'),
        3000,
        '设备握手',
      )
      handleSerialInfo(info)
    } catch {
      appendLog('串口已打开，但没有收到 @PASSPORT 握手响应。请确认已刷入本分支固件、设备停留在 Agent Link 页面，且没有其他程序占用串口。', 'warn')
      setSerialState('已连接 · 未识别固件', 'error')
    }
  } catch (error) {
    appendLog(`连接串口失败：${error.message}`, 'error')
    setSerialState('未连接', '')
    setConnectedUi(false)
  } finally {
    button.textContent = '识别 COM'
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

async function serialCommand(command, label, timeoutMs = 5000) {
  await send(command)
  const reply = await waitFor((message) => message && message.ok !== undefined, timeoutMs, label)
  if (reply.ok !== true) {
    throw new Error(`${label}失败：${reply.error || reply.reason || '设备拒绝'}`)
  }
  return reply
}

function formatTestResult(test) {
  if (!test || !test.attempted) return '未发送测试通知。'
  if (test.accepted) {
    return `测试通知已入队（HTTP ${test.status || 202}）；只表示已入队，不代表屏幕一定已经显示。`
  }
  if (test.kind === 'queue-full') return '测试通知未被接受：设备返回 HTTP 503（队列满或暂时无法入队）。'
  if (test.kind === 'unauthorized') return '测试通知未被接受：token 被拒绝（HTTP 401）。'
  return `测试通知请求失败（${test.kind || '结果不确定'}${test.status ? ` · HTTP ${test.status}` : ''}）；不会自动重试。`
}

function showGeneratedToken(token) {
  const card = $('generated-token-card')
  const value = $('generated-token')
  if (!card || !value || !token) return
  value.textContent = token
  card.hidden = false
  if (state.generatedTimer) clearTimeout(state.generatedTimer)
  state.generatedTimer = setTimeout(() => hideGeneratedToken(), 120_000)
}

function hideGeneratedToken() {
  const card = $('generated-token-card')
  const value = $('generated-token')
  if (value) value.textContent = ''
  if (card) card.hidden = true
  if (state.generatedTimer) {
    clearTimeout(state.generatedTimer)
    state.generatedTimer = null
  }
}

async function copyText(text, resultId) {
  try {
    await navigator.clipboard.writeText(text)
    if (resultId) setResult(resultId, '已复制。', 'ok')
    return true
  } catch {
    if (resultId) setResult(resultId, '复制失败，请手动选择文本复制。', 'error')
    return false
  }
}

async function handleWifiSubmit(event) {
  event.preventDefault()
  if (!state.connected) return
  const device = state.serialDevice
  if (!device) {
    setResult('wifi-result', '请先点击【识别 COM】并通过串口校验。', 'error')
    return
  }
  if (state.backend) {
    if (!session.ready) {
      setResult('wifi-result', '缺少本次配置页会话能力，请从宿主重新打开配置页。', 'error')
      return
    }
    if (!device.supported) {
      setResult('wifi-result', '固件不支持新配对协议，请先升级固件。', 'error')
      return
    }
  }
  const action = state.backend ? currentTokenAction() : null
  if (state.backend && !action) {
    setResult('wifi-result', '请先显式选择设备 token 操作（保留/重新生成/清除），或为开放设备选择是否生成 token。', 'error')
    return
  }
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
  const keepTokenValue = action === 'keep' ? $('current-token').value.trim() : ''

  state.wifiBusy = true
  updateWifiButton()
  setResult('wifi-result', '正在通过 USB 发送 Wi‑Fi 凭据…', 'busy')

  try {
    await send({ cmd: 'wifi.set', ssid, password })
    const reply = await waitFor(
      (message) => message && (message.cmd === 'wifi.result' || (message.ok !== undefined && (message.ip !== undefined || message.error !== undefined))),
      25000,
      'Wi‑Fi 连接',
    )
    if (reply.ok !== true || !reply.ip) {
      setResult('wifi-result', `配网失败：${reply.error || reply.reason || '设备未返回原因'}`, 'error')
      return
    }
    const ip = String(reply.ip).trim()
    $('password').value = ''
    appendLog(`Wi‑Fi 连接成功：${ip}`, 'in')
    if (!state.backend) {
      setResult('wifi-result', `设备已连接 Wi‑Fi：${ip}。此独立页面不保存设备配置；请在宿主配网页完成配对。`, 'ok')
      return
    }

    setResult('wifi-result', '正在建立一次性 USB 配网会话并写入 token 操作…', 'busy')
    const intent = await api('/passport/api/provision/intent', {
      method: 'POST',
      body: {
        deviceId: device.deviceId,
        tokenAction: action,
        currentToken: keepTokenValue || undefined,
        ip,
      },
    })
    if (!intent.ok) {
      setResult('wifi-result', `配网会话未建立：${intent.error || intent.code || '服务端拒绝'}`, 'error')
      appendLog(`配网 intent 失败：${intent.error || intent.code || 'unknown'}`, 'warn')
      return
    }
    if (action === 'generate' || action === 'regenerate') {
      if (!intent.token) throw new Error('服务端没有返回新 token')
      showGeneratedToken(intent.token)
      await serialCommand({ cmd: 'config.set', token: intent.token }, 'token 写入')
    } else if (action === 'clear') {
      await serialCommand({ cmd: 'token.clear' }, 'token 清除')
    }

    setResult('wifi-result', '正在验证设备并提交本机配置…', 'busy')
    const complete = await api('/passport/api/provision/complete', {
      method: 'POST',
      body: { txId: intent.txId, ip },
    })
    if (!complete.ok) {
      const detail = complete.state ? `（${complete.state}）` : ''
      setResult(
        'wifi-result',
        `设备已连接 Wi‑Fi，但配对未完成${detail}：${complete.error || complete.code || '验证失败'}。待完成事务已保留，请在页面“待完成配网”中重新验证；不会自动重新生成 token。`,
        'error',
      )
      appendLog(`配网完成失败：${complete.error || complete.code || 'unknown'}`, 'warn')
      refreshConfig()
      return
    }
    const testText = formatTestResult(complete.test)
    setResult(
      'wifi-result',
      `配对成功：已鉴权并保存到共享配置（${complete.deviceUrl}）。${testText}`,
      'ok',
    )
    appendLog(`配对成功：${complete.deviceId} @ ${complete.deviceUrl}`, 'in')
    appendLog(testText, complete.test?.accepted ? 'in' : 'warn')
    if (action === 'keep') {
      $('current-token').value = ''
      appendLog('已使用输入的现有 token 验证并保存。', 'in')
    }
    refreshConfig()
  } catch (error) {
    setResult('wifi-result', `配网中断：${error.message}。设备 token 的待完成记录不会自动删除。`, 'error')
    appendLog(`配网中断：${error.message}`, 'warn')
    refreshConfig()
  } finally {
    state.wifiBusy = false
    updateWifiButton()
  }
}

// --------------------------------------------------------------- backend UI

const STATE_LABELS = {
  unconfigured: '未配置设备',
  resolving: '正在解析',
  'device-offline': '设备离线',
  'auth-ok': '已配对，鉴权正常',
  'token-required': '设备需要 token',
  'token-invalid': '同一设备但 token 不一致',
  'device-open': '设备已开放（本地仍存有 token）',
  ambiguous: '设备身份存在歧义',
  'config-corrupt': '配置文件损坏或版本不支持',
  'token-storage-error': '设备 token 读取失败',
  'firmware-unsupported': '固件不支持新协议',
  pending: '有未完成配网事务',
  migration: '有待确认的旧配置',
}

function stateLabel(value) {
  return STATE_LABELS[value] || value || '未知'
}

function tokenBadge(text, kind = '') {
  return el('span', `badge ${kind}`.trim(), text)
}

function renderConfig(data) {
  state.config = data
  const pairing = data.pairing || {}
  const pairingNode = $('pairing-state')
  if (pairingNode) {
    pairingNode.textContent = stateLabel(pairing.state)
    pairingNode.dataset.state = pairing.state === 'auth-ok' ? 'ok' : pairing.state === 'config-corrupt' ? 'error' : ''
  }
  const summary = $('config-summary')
  clear(summary)
  if (summary) {
    if (data.environment && data.environment.ok === false) {
      append(summary, el('div', 'hint hint-warn', `本机共享配网不支持当前环境：${data.environment.reason || '不支持'}`))
    }
    if (data.preparing) {
      append(summary, el('div', 'hint hint-warn', '正在后台迁移旧配置并核对未完成配网…'))
    }
    const override = data.config?.override
    if (override && override.mode === 'complete') {
      append(summary, el('div', 'hint', `环境变量覆盖（完整 URL+token 绑定）：${override.deviceUrl} · ${override.hasToken ? '已显式提供 token' : 'token 为空'}。环境变量覆盖时不会读写共享当前设备。`))
    } else if (override && override.mode === 'incomplete') {
      append(summary, el('div', 'hint hint-warn', `环境变量覆盖不完整（${override.kind}）：${override.reason}。宿主不会使用半截覆盖；请同时设置 AGENT_NOTICE_DEVICE_URL 与 AGENT_NOTICE_TOKEN，或取消这两个环境变量。`))
    }
    if (Array.isArray(data.migration?.pendingAdapters) && data.migration.pendingAdapters.includes('dsh')) {
      append(summary, el('div', 'hint hint-warn', 'DSH 的旧凭据只能由 DSH 插件启动后的适配器补交；在 DSH 首次启动前不会静默丢失，DSH 启动后会继续迁移或提示确认。'))
    }
    if (data.issue) {
      const issue = data.issue
      const text = issue.kind === 'token-invalid'
        ? `设备 token 无效（token-invalid${issue.status ? ` HTTP ${issue.status}` : ''}）：${issue.deviceUrl || issue.deviceId || ''} 拒绝了本地 token。配置未清除；请在下方重新配对或通过 USB 重新生成/清除 token。`
        : `设备问题（${issue.kind || 'unknown'}）：${issue.deviceUrl || issue.deviceId || ''}。请检查配对。`
      append(summary, el('div', 'hint hint-warn', text))
    }
    const cfg = data.config || {}
    if (cfg.status === 'corrupt' || cfg.status === 'unsupported-version' || cfg.status === 'io-error') {
      append(summary, el('div', '', `共享配置状态：${cfg.status}${cfg.error ? `（${cfg.error}）` : ''}。不会自动覆盖，请先修复或重新配对。`))
    } else if (cfg.active) {
      const sourceLabel = cfg.active.source === 'env' ? '环境变量覆盖' : '共享配置'
      append(summary,
        el('div', '', `当前设备（${sourceLabel}）：${cfg.active.deviceId || cfg.activeDeviceId || '（环境变量覆盖）'}`),
        el('div', '', `地址：${cfg.active.deviceUrl}`),
        el('div', '', `token：${cfg.active.hasToken ? '已保存（不在此处显示）' : '未保存'}`),
      )
    } else {
      append(summary, el('div', '', '当前没有活动设备。请通过【识别 COM】或【网络扫描】完成配对。'))
    }
    append(summary,
      el('div', '', `共享配置：${cfg.path || data.configPath || ''}`),
      el('div', '', `协议版本 ${data.protocolVersion || '?'} · 服务版本 ${data.version || '?'} · 宿主 ${data.host || HOST.label}`),
    )
    if (pairing.reason) append(summary, el('div', '', `原因：${pairing.reason}`))
  }

  const saved = $('saved-devices')
  clear(saved)
  if (saved) {
    const devices = data.config?.devices || []
    if (devices.length === 0) {
      append(saved, el('p', 'hint', '还没有已保存的设备。'))
    }
    for (const device of devices) {
      const row = el('div', 'device-row')
      const title = el('div', 'device-title')
      append(title, el('span', '', device.deviceId))
      if (device.active) append(title, tokenBadge('当前设备', 'badge-active'))
      if (device.hasToken) append(title, tokenBadge('已保存 token', 'badge-ok'))
      else append(title, tokenBadge('无 token', 'badge-warn'))
      append(row, title)
      append(row, el('div', '', `${device.deviceUrl}${device.firmware ? ` · 固件 ${device.firmware}` : ''}`))
      if (device.lastSeenAt) append(row, el('div', '', `上次看到：${device.lastSeenAt}`))
      if (device.hasToken) {
        const revealRow = el('div', 'row')
        const button = el('button', 'ghost small', '查看已保存 token')
        button.type = 'button'
        button.addEventListener('click', () => revealToken(device.deviceId, row, 'saved', button))
        append(revealRow, button)
        append(row, revealRow)
      }
      append(saved, row)
    }
  }

  // migration
  const migration = data.migration || {}
  const candidates = migration.candidates || []
  const migrationCard = $('migration-card')
  if (migrationCard) migrationCard.hidden = candidates.length === 0
  if (candidates.length > 0) {
    const list = $('migration-list')
    clear(list)
    for (const candidate of candidates) {
      const row = el('div', 'device-row')
      const title = el('div', 'device-title')
      append(title, el('span', '', candidate.deviceId || candidate.deviceUrl))
      append(title, tokenBadge(candidate.weak ? '弱身份' : '身份已确认', candidate.weak ? 'badge-warn' : 'badge-ok'))
      append(title, tokenBadge(candidate.status, 'badge-warn'))
      append(row, title)
      append(row, el('div', '', `来源：${candidate.host}/${candidate.source}`))
      append(row, el('div', '', `地址：${candidate.deviceUrl}`))
      if (candidate.reason) append(row, el('div', '', `原因：${candidate.reason}`))
      if (candidate.tokenPresent) append(row, el('div', '', '旧配置包含 token（不会显示在页面）。'))
      const actions = el('div', 'row')
      const confirm = el('button', 'primary small', '确认使用此旧配置')
      confirm.type = 'button'
      confirm.addEventListener('click', async () => {
        confirm.disabled = true
        try {
          const result = await api('/passport/api/migration/confirm', { method: 'POST', body: { candidateId: candidate.id } })
          setResult('migration-result', result.ok ? '已导入旧配置。' : `未能导入：${result.status || result.error || '验证失败'}${result.reason ? `（${result.reason}）` : ''}`, result.ok ? 'ok' : 'error')
          await refreshConfig()
        } catch (error) {
          setResult('migration-result', error.message, 'error')
        } finally {
          confirm.disabled = false
        }
      })
      const dismiss = el('button', 'ghost small', '忽略')
      dismiss.type = 'button'
      dismiss.addEventListener('click', async () => {
        dismiss.disabled = true
        try {
          await api('/passport/api/migration/dismiss', { method: 'POST', body: { candidateId: candidate.id } })
          await refreshConfig()
        } catch (error) {
          setResult('migration-result', error.message, 'error')
        } finally {
          dismiss.disabled = false
        }
      })
      append(actions, confirm, dismiss)
      append(row, actions)
      append(list, row)
    }
  }

  // pending transactions
  const pending = data.pending || []
  const pendingCard = $('pending-card')
  if (pendingCard) pendingCard.hidden = pending.length === 0
  if (pending.length > 0) {
    const list = $('pending-list')
    clear(list)
    for (const entry of pending) {
      const row = el('div', 'device-row')
      const title = el('div', 'device-title')
      append(title, el('span', '', entry.deviceId))
      append(title, tokenBadge(entry.phase === 'intent' ? '尚未确认写入' : '设备可能已写入', entry.phase === 'intent' ? 'badge-warn' : 'badge-error'))
      append(title, tokenBadge(entry.tokenAction || entry.operation, 'badge-warn'))
      append(row, title)
      append(row, el('div', '', `事务：${entry.txId} · 阶段：${entry.phase}`))
      if (entry.deviceUrl) append(row, el('div', '', `地址：${entry.deviceUrl}`))
      if (entry.hasPendingToken) append(row, el('div', '', '事务中保存了一个 token（不显示在页面）。'))
      const actions = el('div', 'row')
      if (entry.hasPendingToken) {
        const reveal = el('button', 'ghost small', '查看待提交 token')
        reveal.type = 'button'
        reveal.addEventListener('click', () => revealToken(entry.deviceId, row, 'pending', reveal))
        append(actions, reveal)
      }
      if (entry.deviceUrl) {
        const retry = el('button', 'primary small', '重新验证并提交')
        retry.type = 'button'
        retry.addEventListener('click', async () => {
          retry.disabled = true
          try {
            const result = await api('/passport/api/provision/complete', { method: 'POST', body: { txId: entry.txId } })
            if (result.ok) {
              setResult('pending-result', `提交成功：已更新 ${result.deviceUrl}。${formatTestResult(result.test)}`, 'ok')
            } else {
              setResult('pending-result', `仍未完成：${result.error || result.state || '验证失败'}。设备端 token 记录已保留。`, 'error')
            }
            await refreshConfig()
          } catch (error) {
            setResult('pending-result', error.message, 'error')
          } finally {
            retry.disabled = false
          }
        })
        append(actions, retry)
      }
      if (entry.phase === 'intent') {
        const cancel = el('button', 'ghost small', '取消事务')
        cancel.type = 'button'
        cancel.addEventListener('click', async () => {
          if (!window.confirm('只有在确认设备端尚未写入任何 token 时才取消。取消会删除待提交记录；如果已经写入，请先通过 USB 重新验证，不要取消。')) return
          cancel.disabled = true
          try {
            const result = await api('/passport/api/provision/cancel', { method: 'POST', body: { txId: entry.txId, confirm: true } })
            setResult('pending-result', result.ok ? '事务已取消。' : `取消失败：${result.error || '状态不允许取消'}`, result.ok ? 'ok' : 'error')
            await refreshConfig()
          } catch (error) {
            setResult('pending-result', error.message, 'error')
          } finally {
            cancel.disabled = false
          }
        })
        append(actions, cancel)
      }
      append(row, actions)
      append(list, row)
    }
  }

  const pill = $('plugin-state')
  if (pill && pairing.state) {
    setPill(pairing.state === 'auth-ok' ? '已配对' : stateLabel(pairing.state), pairing.state === 'auth-ok' ? 'ok' : pairing.state === 'config-corrupt' ? 'error' : 'pending')
  }
}

async function refreshConfig() {
  if (!state.backend || !session.ready) return
  try {
    const data = await api('/passport/api/config')
    if (data.ok) {
      renderConfig(data)
      if (data.preparing && !state.refreshTimer) {
        state.refreshTimer = setTimeout(() => {
          state.refreshTimer = null
          refreshConfig()
        }, 1000)
      }
    }
  } catch (error) {
    appendLog(`读取共享配置失败：${error.message}`, 'warn')
  }
}

async function revealToken(deviceId, container, scope, button) {
  if (button) button.disabled = true
  try {
    const grant = await api('/passport/api/token/reveal', { method: 'POST', body: { deviceId, scope } })
    if (!grant.ok) throw new Error(grant.error || '无法创建查看授权')
    const result = await api('/passport/api/token/reveal', {
      method: 'POST',
      body: { deviceId, scope, grantId: grant.grantId },
    })
    if (!result.ok) throw new Error(result.error || '无法读取 token')
    const box = el('div', 'token-box')
    const value = el('code', 'token-value', result.token)
    const copy = el('button', 'ghost small', '复制')
    copy.type = 'button'
    copy.addEventListener('click', () => copyText(result.token, 'scan-result'))
    const hide = el('button', 'ghost small', '隐藏')
    hide.type = 'button'
    const remove = () => {
      value.textContent = ''
      box.remove()
      if (button) button.disabled = false
    }
    hide.addEventListener('click', remove)
    append(box, value, copy, hide)
    container.append(box)
    appendLog('已临时显示 token（不会写入日志；15 秒后自动隐藏）', 'warn')
    setTimeout(remove, 15_000)
  } catch (error) {
    appendLog(`查看 token 失败：${error.message}`, 'warn')
    if (button) button.disabled = false
  }
}

function tokenStateText(device) {
  if (!device.supported) return '未知（旧固件）'
  if (device.tokenState === 'error') return 'token 读取错误'
  if (device.tokenRequired === false) return '免 token'
  if (device.tokenRequired === true) return '需要 token'
  return '未知'
}

function tokenStateBadge(device) {
  if (!device.supported) return tokenBadge('未知（旧固件）', 'badge-warn')
  if (device.tokenState === 'error') return tokenBadge('token 读取错误', 'badge-error')
  if (device.tokenRequired === false) return tokenBadge('免 token', 'badge-ok')
  if (device.tokenRequired === true) return tokenBadge('需要 token', 'badge-warn')
  return tokenBadge('未知', '')
}

function renderScanList() {
  const list = $('scan-list')
  clear(list)
  for (const device of state.scanDevices) {
    const row = el('div', 'device-row')
    const title = el('div', 'device-title')
    append(title, el('span', '', device.deviceId || '未知设备（旧固件）'))
    if (device.active) append(title, tokenBadge('当前设备', 'badge-active'))
    if (device.saved) append(title, tokenBadge('已保存', 'badge-ok'))
    append(title, tokenStateBadge(device))
    append(title, el('span', '', `固件 ${device.firmware || '未知'} · ${device.deviceUrl}`))
    append(row, title)
    if (!device.supported) {
      append(row, el('div', 'hint hint-warn', `旧固件或缺少能力字段：${device.reason || '请先升级固件'}。不能用于网络配对。`))
      append(list, row)
      continue
    }
    if (device.tokenState === 'error') {
      append(row, el('div', 'hint hint-warn', '设备 token 存储读取失败，不能当成免 token；请连接 USB 通过【识别 COM】修复，不能在此配对。'))
      append(list, row)
      continue
    }
    if (device.tokenRequired && device.hasSavedToken) {
      append(row, el('div', 'hint', '本机已保存此设备的 token；服务端会在内部代配对，不会把 token 返回给页面。'))
    }
    let input = null
    if (device.tokenRequired) {
      input = el('input')
      input.type = 'password'
      input.autocomplete = 'off'
      input.spellcheck = false
      input.placeholder = device.hasSavedToken ? '手动输入 token（留空则使用本地已保存 token）' : '输入设备 token（必填）'
      input.setAttribute('aria-label', `${device.deviceId} 的 token`)
      append(row, input)
    }
    const actions = el('div', 'row')
    const pairButton = el('button', 'primary small', device.tokenRequired ? (device.hasSavedToken ? '使用本地 token 配对' : '输入 token 配对') : '配对（免 token）')
    pairButton.type = 'button'
    pairButton.addEventListener('click', () => pairCandidate(device, input, pairButton))
    append(actions, pairButton)
    append(row, actions)
    append(list, row)
  }
}

async function pairCandidate(device, input, button, acceptOpen = false) {
  if (!session.ready) {
    setResult('scan-result', '缺少本次配置页会话能力，请从宿主重新打开配置页。', 'error')
    return
  }
  if (button) button.disabled = true
  setResult('scan-result', `正在验证 ${device.deviceId || device.deviceUrl}…`, 'busy')
  const body = { deviceId: device.deviceId, makeActive: Boolean($('make-active')?.checked) }
  if (input && input.value.trim()) body.token = input.value.trim()
  if (acceptOpen) body.acceptOpen = true
  try {
    const result = await api('/passport/api/pair', { method: 'POST', body })
    if (!result.ok && result.state === 'device-open' && !acceptOpen) {
      const ok = window.confirm('设备当前未启用 token，但本机仍保存着它的旧 token。接受开放模式并清除本地 token 吗？这会降低局域网访问安全性。')
      if (ok) {
        if (button) button.disabled = false
        await pairCandidate(device, input, button, true)
        return
      }
    }
    if (result.ok) {
      const testText = formatTestResult(result.test)
      setResult('scan-result', `配对成功：设备 ${result.deviceId} 已鉴权并保存到共享配置。${testText}`, 'ok')
      appendLog(`网络配对成功：${result.deviceId} @ ${result.deviceUrl}`, 'in')
      appendLog(testText, result.test?.accepted ? 'in' : 'warn')
      if (input) input.value = ''
      device.saved = true
      device.active = result.active
      device.hasSavedToken = result.hasToken
      renderScanList()
      refreshConfig()
    } else {
      setResult('scan-result', `配对失败：${stateLabel(result.state)}${result.error ? `（${result.error}）` : ''}。本地配置未被修改，可修正后重试。`, 'error')
      appendLog(`网络配对失败：${result.state || 'unknown'}${result.error ? ` - ${result.error}` : ''}`, 'warn')
    }
  } catch (error) {
    setResult('scan-result', `配对请求失败：${error.message}`, 'error')
  } finally {
    if (button) button.disabled = false
  }
}

async function handleScan() {
  if (state.scanning) return
  const button = $('scan')
  button.disabled = true
  state.scanning = true
  setResult('scan-result', '正在扫描本机物理网卡所在的 IPv4 /24…', 'busy')
  $('scan-state').textContent = '扫描中…'
  try {
    const data = await api('/passport/api/scan', { method: 'POST', body: {} })
    if (!data.ok) throw new Error(data.error || data.code || '扫描失败')
    state.scanDevices = data.devices || []
    renderScanList()
    const warning = $('scan-warning')
    if (warning) {
      warning.hidden = !(data.warnings || []).length
      warning.textContent = (data.warnings || []).join(' ')
    }
    $('scan-state').textContent = `找到 ${state.scanDevices.length} 台`
    setResult(
      'scan-result',
      state.scanDevices.length
        ? `已扫描 ${data.scanned}/${data.total} 个地址，找到 ${state.scanDevices.length} 台 AI Passport。请选中一台并在需要时输入 token；不会自动切换当前设备。`
        : `已扫描 ${data.scanned}/${data.total} 个地址，没有找到 AI Passport。请确认设备已连上同一局域网；文件存在时仍可通过【识别 COM】重新配网。`,
      state.scanDevices.length ? 'ok' : 'busy',
    )
  } catch (error) {
    setResult('scan-result', `扫描失败：${error.message}`, 'error')
    $('scan-state').textContent = '扫描失败'
  } finally {
    state.scanning = false
    button.disabled = false
  }
}

async function handleNotifySubmit(event) {
  event.preventDefault()
  const title = $('notify-title').value.trim() || 'AI Passport'
  const summary = $('notify-summary').value.trim()
  if (state.backend) {
    const button = $('notify-submit')
    button.disabled = true
    setResult('notify-result', '正在通过 setup-server 发送一次测试通知…', 'busy')
    try {
      const result = await api('/passport/api/test', { method: 'POST', body: { title, summary } })
      if (!result.ok) {
        setResult('notify-result', `测试通知失败：${stateLabel(result.state)}${result.error ? `（${result.error}）` : ''}`, 'error')
      } else {
        const text = formatTestResult(result.test)
        setResult('notify-result', text, result.test?.accepted ? 'ok' : 'error')
        appendLog(text, result.test?.accepted ? 'in' : 'warn')
      }
    } catch (error) {
      setResult('notify-result', error.message, 'error')
    } finally {
      updateNotifyButton()
    }
    return
  }
  if (!state.connected) return
  const button = $('notify-submit')
  button.disabled = true
  setResult('notify-result', '正在发送…', 'busy')
  try {
    await send({ cmd: 'notify', title, summary, status: 'success' })
    const reply = await waitFor((message) => message && message.ok !== undefined, 5000, '通知发送')
    if (reply.ok === true) setResult('notify-result', '设备已接受测试通知（入队）。', 'ok')
    else setResult('notify-result', `设备拒绝：${reply.error || '未知原因'}`, 'error')
  } catch (error) {
    setResult('notify-result', `${error.message}。确认固件已实现 notify 命令。`, 'error')
  } finally {
    updateNotifyButton()
  }
}

// -------------------------------------------------------------- page setup

function readSession() {
  let capability = ''
  try {
    const params = new URLSearchParams(location.hash.replace(/^#/, ''))
    capability = params.get('cap') || ''
  } catch {
    capability = ''
  }
  session.capability = capability
  if (capability) {
    try { history.replaceState(null, '', `${location.pathname}${location.search}`) } catch {}
  }
  const csrfMeta = document.querySelector('meta[name="passport-csrf"]')?.getAttribute('content') || ''
  session.csrf = csrfMeta && csrfMeta !== '__CSRF_TOKEN__' ? csrfMeta : ''
  session.ready = Boolean(session.capability && session.csrf)
  if (state.backend && !session.ready) {
    const hint = $('session-hint')
    if (hint) {
      hint.hidden = false
      hint.textContent = '本页缺少一次性的会话能力。请从宿主设置/命令重新打开配置页；不要直接访问基础 URL 或从日志里复制地址。'
    }
  }
}

function startBackendWatchdog() {
  if (!state.backend) return
  setInterval(async () => {
    if (!session.ready) return
    try {
      const data = await api('/passport/api/health')
      if (!data.ok) throw new Error('health not ok')
      state.healthMisses = 0
      if (data.protocolVersion) {
        const protocol = Number(data.protocolVersion)
        if (protocol !== 2) {
          setPill('协议版本不兼容', 'error')
        } else if (data.state && data.state.state === 'auth-ok') {
          setPill('已配对', 'ok')
        } else if (data.state && data.state.state) {
          setPill(stateLabel(data.state.state), data.state.state === 'config-corrupt' ? 'error' : 'pending')
        }
      }
    } catch (error) {
      if (error?.code === 'CAPABILITY_REQUIRED' || error?.code === 'CAPABILITY_MISSING') return
      state.healthMisses += 1
      if (state.healthMisses !== 3) return
      state.healthMisses = 0
      setPill('服务已停止', 'error')
      if (state.connected) {
        appendLog('配置页后端已停止（插件可能已卸载或服务已退出），已主动断开串口，其他页面可以重新连接设备。', 'error')
        await disconnect()
      } else {
        appendLog('配置页后端已停止（插件可能已卸载或服务已退出），可以关闭本页了。', 'error')
      }
    }
  }, 5000)
}

async function initialBackendLoad() {
  if (!state.backend || !session.ready) return
  try {
    const data = await api('/passport/api/health')
    if (data.ok) {
      setPill('服务已加载', 'ok')
      appendLog(`setup-server 协议 v${data.protocolVersion || '?'} · 宿主 ${data.host || HOST.label} · 插件 ${data.version || '?'}`, 'in')
    }
    await refreshConfig()
  } catch (error) {
    setPill('服务不可用', 'error')
    appendLog(`setup-server 健康检查失败：${error.message}`, 'error')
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
  if (!state.backend) {
    for (const id of ['network-card', 'device-card', 'migration-card', 'pending-card', 'generated-token-card', 'token-section']) {
      const node = $(id)
      if (node) node.hidden = true
    }
    const pill = $('plugin-state')
    if (pill) pill.hidden = true
  }
  if (HOST.backLink === false) {
    for (const id of ['back-to-dsh', 'back-sep']) {
      const node = $(id)
      if (node) node.hidden = true
    }
  }
  let step = 0
  for (const node of document.querySelectorAll('.card .step')) {
    if (node.closest('.card')?.hidden) continue
    step += 1
    node.textContent = String(step).padStart(2, '0')
  }
  for (const node of document.querySelectorAll('.host-label')) node.textContent = HOST.label
}

function init() {
  state.backend = HOST.backend !== false
  readSession()
  applyHostConfig()
  checkBrowserSupport()
  updateNotifyButton()
  updateWifiButton()
  if (state.backend) {
    initialBackendLoad()
    startBackendWatchdog()
  }

  $('connect').addEventListener('click', connect)
  $('disconnect').addEventListener('click', disconnect)
  $('wifi-form').addEventListener('submit', handleWifiSubmit)
  $('notify-form').addEventListener('submit', handleNotifySubmit)
  $('scan')?.addEventListener('click', handleScan)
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
  $('generated-token-copy')?.addEventListener('click', () => {
    const value = $('generated-token').textContent
    if (value) copyText(value, 'wifi-result')
  })
  $('generated-token-hide')?.addEventListener('click', hideGeneratedToken)
  $('token-generate')?.addEventListener('change', () => updateWifiButton())
  for (const radio of document.querySelectorAll('input[name="token-action"]')) {
    radio.addEventListener('change', () => {
      const field = $('current-token-field')
      if (field) field.hidden = !(radio.checked && radio.value === 'keep')
      updateWifiButton()
    })
  }
  $('current-token')?.addEventListener('input', () => updateWifiButton())

  navigator.serial?.addEventListener('disconnect', (event) => {
    if (event.port === state.port) {
      appendLog('USB 设备已拔出', 'warn')
      disconnect()
    }
  })
  window.addEventListener('beforeunload', () => {
    state.port?.close().catch(() => {})
    hideGeneratedToken()
  })
}

init()
