import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { dirname, join, basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { buildSnapshot, createBoardState, pruneBoard } from './shared/board.mjs'
import { countStates, createBoardPusher, normalizeDeviceUrl } from './shared/protocol.mjs'
import { readPluginVersion } from './shared/version.mjs'

const packageDir = dirname(fileURLToPath(import.meta.url))
const assetDir = join(packageDir, 'web')
const flasherDir = join(packageDir, 'flasher')
// 版本号只从 package.json 读，别在代码里再抄一份——抄了就会和清单对不上。
const VERSION = readPluginVersion(packageDir, ['package.json'])
const DEVICE_KEY = 'passport-dsh/device'
const DEVICE_TIMEOUT_MS = 3500
const TITLE_MAX_BYTES = 64
const SUMMARY_MAX_BYTES = 300
const SESSION_LABEL_MAX = 11
const PROJECT_LABEL_MAX = 14
const BOARD_MAX_SESSIONS = 8
const BOARD_PUSH_DELAY_MS = 80
const BOARD_HEARTBEAT_MS = 5000
const BOARD_RETENTION_MS = 15 * 60 * 1000
let lastBoard = null

const ASSETS = new Map([
  ['/passport/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/passport/style.css', { file: 'style.css', type: 'text/css; charset=utf-8' }],
])

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'serial=(self)',
}

function send(res, status, type, body) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value))
}

function requestPath(req) {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    return '/'
  }
}

function requestOrigin(req) {
  return typeof req.headers.origin === 'string' ? req.headers.origin : ''
}

function sameOrigin(req, expectedOrigin) {
  const origin = requestOrigin(req)
  if (!origin) return true
  try {
    const left = new URL(origin)
    const right = new URL(expectedOrigin)
    if (left.origin === right.origin) return true
    const loopback = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1'
    return left.port === right.port && loopback(left.hostname) && loopback(right.hostname)
  } catch {
    return false
  }
}

function openInBrowser(url) {
  if (process.env.AGENT_NOTICE_NO_OPEN === '1') return false
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
    return true
  } catch {
    return false
  }
}

function clampText(text, maxBytes) {
  let out = ''
  for (const ch of String(text ?? '')) {
    const next = out + ch
    if (Buffer.byteLength(next, 'utf8') > maxBytes) break
    out = next
  }
  return out
}

function deviceHeaders(device) {
  const headers = { 'Content-Type': 'application/json' }
  if (device?.token) headers['X-Passport-Token'] = device.token
  return headers
}

async function requestDevice(device, path, options = {}, timeoutMs = DEVICE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${device.deviceUrl}${path}`, {
      ...options,
      signal: controller.signal,
    })
    const text = await response.text()
    let body = null
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = { raw: text }
      }
    }
    if (!response.ok) {
      throw new Error(`device HTTP ${response.status}: ${body?.error || text || response.statusText}`)
    }
    return body ?? {}
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('device request timed out')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function loadDevice(ctx) {
  const record = await ctx.credentials.readRecord(DEVICE_KEY)
  const payload = record?.payload
  if (!payload || typeof payload.deviceUrl !== 'string' || !payload.deviceUrl) return null
  return {
    deviceUrl: normalizeDeviceUrl(payload.deviceUrl),
    token: typeof payload.token === 'string' ? payload.token : '',
  }
}

async function saveDevice(ctx, deviceUrl, token) {
  const normalized = normalizeDeviceUrl(deviceUrl)
  await ctx.credentials.modifyRecord(DEVICE_KEY, async () => ({
    kind: 'grant',
    payload: { deviceUrl: normalized, token: String(token ?? '') },
  }))
  return normalized
}

async function clearDevice(ctx) {
  await ctx.credentials.deleteRecord(DEVICE_KEY)
}

async function sendNotification(ctx, { title, summary, status = 'success' }) {
  const device = await loadDevice(ctx)
  if (!device) throw new Error('Passport is not configured. Open /passport and save the device first.')

  const payload = {
    v: 1,
    id: randomUUID(),
    event: 'agent.task.completed',
    status: ['success', 'error', 'info'].includes(status) ? status : 'success',
    title: clampText(title || 'DSH', TITLE_MAX_BYTES),
    summary: clampText(summary || '', SUMMARY_MAX_BYTES),
    completed_at: new Date().toISOString(),
  }

  const body = await requestDevice(device, '/api/v1/notify', {
    method: 'POST',
    headers: deviceHeaders(device),
    body: JSON.stringify(payload),
  })
  return { deviceUrl: device.deviceUrl, device: body }
}

async function readDeviceStatus(ctx) {
  const device = await loadDevice(ctx)
  if (!device) throw new Error('Passport is not configured. Open /passport and save the device first.')
  const body = await requestDevice(device, '/api/v1/status', {
    method: 'GET',
    headers: deviceHeaders(device),
  })
  return { deviceUrl: device.deviceUrl, device: body }
}

async function readJsonBody(req, limit = 4096) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (Buffer.byteLength(body, 'utf8') > limit) throw new Error('request body too large')
  }
  if (!body.trim()) return {}
  return JSON.parse(body)
}

function clampChars(text, maxChars) {
  return Array.from(String(text ?? '')).slice(0, maxChars).join('')
}

function firstUserLabel(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  const text = content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  if (!text) return ''
  return clampChars(
    text.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>~]/g, '').replace(/\s+/g, ' ').trim(),
    SESSION_LABEL_MAX,
  )
}

function firstUserLabelFromSession(session) {
  try {
    const messages = session.deriveMessages?.() ?? []
    for (const message of messages) {
      if (message?.role !== 'user') continue
      if (message.source?.kind && message.source.kind !== 'user') continue
      const label = firstUserLabel(message)
      if (label) return label
    }
  } catch {
    // Fall back to the short id when history is unavailable.
  }
  return ''
}

function sessionHeader(session) {
  return session.header ?? session.meta ?? {}
}

function isSubagent(session) {
  const header = sessionHeader(session)
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
}

function projectName(session) {
  const header = sessionHeader(session)
  const cwd = typeof header.cwd === 'string'
    ? header.cwd
    : (typeof session.cwd === 'string' ? session.cwd : '')
  const name = cwd ? basename(cwd) : ''
  return clampChars(name || '未命名', PROJECT_LABEL_MAX)
}

function sessionTitle(ctx, session) {
  try {
    const snapshot = ctx.sessionTitle?.get(session)
    return typeof snapshot?.title === 'string' ? snapshot.title : ''
  } catch {
    return ''
  }
}

function stateRank(state) {
  if (state === 'running') return 0
  if (state === 'error') return 1
  if (state === 'done') return 2
  return 3
}

const pushBoardSnapshot = createBoardPusher({ source: 'DSH', timeoutMs: 5000 })

async function pushSessionBoard(ctx, sessions) {
  const device = await loadDevice(ctx)
  if (!device) return false
  lastBoard = { sessions, counts: countStates(sessions), updatedAt: new Date().toISOString() }
  const result = await pushBoardSnapshot(device, sessions)
  if (!result.ok) {
    throw new Error(`device HTTP ${result.status ?? '-'}: ${result.error || result.body || 'request failed'}`)
  }
  return true
}

async function serveFile(res, file, type) {
  try {
    const body = await readFile(join(assetDir, file))
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Length': body.byteLength,
    })
    res.end(body)
  } catch (error) {
    send(res, 500, 'text/plain; charset=utf-8', `Passport UI asset failed to load: ${error.message}`)
  }
}

const FLASHER_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.bin', 'application/octet-stream'],
])

const FLASHER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

async function serveFlasher(res, relativePath, headOnly) {
  const relative = relativePath.replace(/^\/+/, '')
  const file = resolve(flasherDir, relative || 'index.html')
  const root = resolve(flasherDir) + sep
  if (file !== resolve(flasherDir, 'index.html') && !file.startsWith(root)) {
    send(res, 403, 'text/plain; charset=utf-8', 'Forbidden')
    return
  }

  const extension = file.slice(file.lastIndexOf('.'))
  const type = FLASHER_TYPES.get(extension)
  if (!type) {
    send(res, 404, 'text/plain; charset=utf-8', 'Not found')
    return
  }

  try {
    const body = await readFile(file)
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Length': body.byteLength,
      'Content-Security-Policy': FLASHER_CSP,
    })
    if (headOnly) res.end()
    else res.end(body)
  } catch (error) {
    send(res, 404, 'text/plain; charset=utf-8', `Flasher asset not found: ${relative}`)
  }
}

async function handlePage(ctx, req, res, options = {}) {
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed')
    return
  }

  const path = requestPath(req)
  const origin = options.origin ?? ''
  const servePage = options.servePage !== false
  const openSetup = options.openSetup

  // DSH 自己的 webServer 受 DSH 会话鉴权保护。系统浏览器打开它只会得到 401，
  // 所以配网页只由独立的 loopback setup 服务提供；这里保留设置页需要的 API。
  if (!servePage && (
    path === '/passport' ||
    path === '/passport/' ||
    path === '/passport/index.html' ||
    path === '/passport/flasher' ||
    path === '/passport/flasher/' ||
    path.startsWith('/passport/flasher/') ||
    ASSETS.has(path)
  )) {
    send(res, 404, 'text/plain; charset=utf-8', 'Passport page not found')
    return
  }

  if (path === '/passport/flasher') {
    res.writeHead(302, { ...SECURITY_HEADERS, Location: '/passport/flasher/' })
    res.end()
    return
  }

  if (path === '/passport/flasher/' || path.startsWith('/passport/flasher/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed')
      return
    }
    await serveFlasher(res, path.slice('/passport/flasher/'.length), method === 'HEAD')
    return
  }

  if (path === '/passport/api/health') {
    if (method === 'HEAD') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
      res.end()
      return
    }
    const device = await loadDevice(ctx).catch(() => null)
    sendJson(res, 200, {
      ok: true,
      plugin: 'passport-dsh',
      version: VERSION,
      origin: origin.replace(/\/passport$/, ''),
      configured: Boolean(device),
      deviceUrl: device?.deviceUrl ?? '',
    })
    return
  }

  if (path === '/passport/api/config') {
    if (method === 'GET' || method === 'HEAD') {
      const device = await loadDevice(ctx).catch(() => null)
      if (method === 'HEAD') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
        res.end()
        return
      }
      sendJson(res, 200, { ok: true, configured: Boolean(device), deviceUrl: device?.deviceUrl ?? '' })
      return
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req, origin)) {
      sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const deviceUrl = await saveDevice(ctx, body.deviceUrl, body.token)
      sendJson(res, 200, { ok: true, configured: true, deviceUrl })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error.message })
    }
    return
  }

  if (path === '/passport/api/notify') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req, origin)) {
      sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const result = await sendNotification(ctx, body)
      sendJson(res, 202, { ok: true, ...result })
    } catch (error) {
      sendJson(res, 502, { ok: false, error: error.message })
    }
    return
  }

  if (path === '/passport/api/open') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (typeof openSetup !== 'function') {
      sendJson(res, 503, { ok: false, error: 'setup service unavailable' })
      return
    }
    try {
      const result = await openSetup()
      sendJson(res, 200, { ok: true, url: result.url, opened: result.opened })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error.message })
    }
    return
  }

  if (path === '/passport/api/status') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      sendJson(res, 200, { ok: true, ...(await readDeviceStatus(ctx)) })
    } catch (error) {
      sendJson(res, 502, { ok: false, error: error.message })
    }
    return
  }

  if (path === '/passport/api/board') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    sendJson(res, 200, { ok: true, board: lastBoard })
    return
  }

  if (path === '/passport/api/clear') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req, origin)) {
      sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      return
    }
    try {
      await clearDevice(ctx)
      sendJson(res, 200, { ok: true, configured: false })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error.message })
    }
    return
  }

  if (method === 'POST') {
    sendJson(res, 404, { ok: false, error: 'not found' })
    return
  }

  const asset = ASSETS.get(path)
  if (asset) {
    if (method === 'HEAD') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type })
      res.end()
      return
    }
    await serveFile(res, asset.file, asset.type)
    return
  }

  if (path === '/passport' || path === '/passport/' || path === '/passport/index.html') {
    if (method === 'HEAD') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      })
      res.end()
      return
    }
    const html = await readFile(join(assetDir, 'index.html'))
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.byteLength,
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    })
    res.end(html)
    return
  }

  send(res, 404, 'text/plain; charset=utf-8', 'Passport page not found')
}

// The DSH web server is protected by DSH's session authentication. A system
// browser opened by the desktop client does not have that session, so the Web
// Serial setup page must live on its own loopback listener. Start it lazily;
// the settings button and the passport_setup tool both use this service.
function createLocalSetupService(ctx) {
  let server = null
  let origin = ''
  let url = ''
  let pending = null
  let disposed = false

  async function ensure() {
    if (server) return url
    if (pending) return pending
    if (disposed) throw new Error('AI Passport setup service has been stopped')
    pending = new Promise((resolve, reject) => {
      const next = http.createServer((req, res) => {
        handlePage(ctx, req, res, {
          origin,
          servePage: true,
          openSetup: () => open(),
        }).catch((error) => {
          if (!res.headersSent) {
            send(res, 500, 'text/plain; charset=utf-8', `Passport page failed: ${error.message}`)
          } else {
            res.destroy(error)
          }
        })
      })
      next.once('error', (error) => {
        pending = null
        reject(error)
      })
      next.listen(0, '127.0.0.1', () => {
        if (disposed) {
          pending = null
          next.close()
          reject(new Error('AI Passport setup service has been stopped'))
          return
        }
        const address = next.address()
        const port = typeof address === 'object' && address ? address.port : 0
        origin = `http://127.0.0.1:${port}`
        url = `${origin}/passport`
        server = next
        pending = null
        resolve(url)
      })
    })
    return pending
  }

  async function open() {
    const target = await ensure()
    return { url: target, opened: openInBrowser(target) }
  }

  function dispose() {
    disposed = true
    if (!server) return
    const closing = server
    server = null
    origin = ''
    url = ''
    try {
      closing.close()
      closing.closeAllConnections?.()
    } catch {}
  }

  return { ensure, open, dispose }
}

function registerTools(ctx, setupService) {
  const emptyParameters = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  }
  const textOutput = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }

  const setup = {
    name: 'passport_setup',
    description: 'Open the local AI Passport setup page in the default browser. Use this when the user needs to configure or reconfigure the device.',
    parameters: emptyParameters,
    output: textOutput,
    async execute() {
      const { url } = await setupService.open()
      return `Opened the AI Passport setup page: ${url}`
    },
  }

  const notify = {
    name: 'passport_notify',
    description: 'Send a notification card to the configured AI Passport over Wi-Fi. Use for user-visible completion, failure, or status messages.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short notification title, at most 64 UTF-8 bytes' },
        summary: { type: 'string', description: 'Short notification body, at most 300 UTF-8 bytes' },
        status: {
          type: 'string',
          enum: ['success', 'error', 'info'],
          description: 'Notification status; defaults to success',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: textOutput,
    async execute(args) {
      if (!args || typeof args.title !== 'string' || !args.title.trim()) {
        throw new Error('title is required')
      }
      const result = await sendNotification(ctx, {
        title: args.title,
        summary: typeof args.summary === 'string' ? args.summary : '',
        status: typeof args.status === 'string' ? args.status : 'success',
      })
      return `Passport notification accepted by ${result.deviceUrl}.`
    },
  }

  const status = {
    name: 'passport_status',
    description: 'Read the configured AI Passport battery, Wi-Fi, IP, and serial state over the local network.',
    parameters: emptyParameters,
    output: textOutput,
    async execute() {
      const result = await readDeviceStatus(ctx)
      return JSON.stringify(result, null, 2)
    },
  }

  return [ctx.tools.register(setup), ctx.tools.register(notify), ctx.tools.register(status)]
}

function registerSessionBoard(ctx) {
  const sessions = new Map()
  let timer = null
  let disposed = false
  let lastWarningAt = 0

  const ensure = (session) => {
    let entry = sessions.get(session.id)
    const title = clampChars(sessionTitle(ctx, session), SESSION_LABEL_MAX)
    if (!entry) {
      const initialLabel = title || firstUserLabelFromSession(session)
      entry = {
        id: session.id,
        project: projectName(session),
        session: initialLabel || `#${session.id.slice(0, 8)}`,
        labelSource: title ? 'title' : initialLabel ? 'prompt' : 'id',
        state: 'idle',
        activeTurn: undefined,
        updatedAt: Date.now(),
      }
      sessions.set(session.id, entry)
    } else if (title && entry.session !== title) {
      entry.session = title
      entry.labelSource = 'title'
      entry.updatedAt = Date.now()
    }
    return entry
  }

  const syncAgentStatus = () => {
    let changed = false
    for (const agent of ctx.agents.list()) {
      const session = agent.session
      if (!session || isSubagent(session)) continue
      const entry = ensure(session)
      if (agent.status === 'running') {
        if (entry.activeTurn !== false && entry.state !== 'running') {
          entry.state = 'running'
          entry.activeTurn = true
          entry.updatedAt = Date.now()
          changed = true
        }
      } else {
        entry.activeTurn = false
        if (entry.state === 'running') {
          entry.state = 'idle'
          entry.updatedAt = Date.now()
          changed = true
        }
      }
    }
    return changed
  }

  const buildList = () => {
    syncAgentStatus()
    // 会话仍存在 Map 里（DSH 的增量更新依赖它），但排序、截断与保留策略
    // 统一交给 shared/board.mjs，避免和其他宿主出现规则漂移。
    const store = createBoardState()
    for (const [id, entry] of sessions) store.sessions[id] = entry
    pruneBoard(store, Date.now())
    for (const id of [...sessions.keys()]) {
      if (!Object.hasOwn(store.sessions, id)) sessions.delete(id)
    }
    return buildSnapshot(store, {}).sessions
  }

  const schedule = () => {
    if (timer || disposed) return
    timer = setTimeout(async () => {
      timer = null
      try {
        const list = buildList()
        if (await pushSessionBoard(ctx, list)) {
          console.log(`[passport-dsh] board pushed: ${list.length} session(s)`)
        }
      } catch (error) {
        const now = Date.now()
        if (now - lastWarningAt > 30000) {
          lastWarningAt = now
          console.warn(`[passport-dsh] board push failed: ${error.message}`)
        }
      }
    }, BOARD_PUSH_DELAY_MS)
    timer.unref?.()
  }

  const track = (session, state, activeTurn) => {
    if (isSubagent(session)) return
    const entry = ensure(session)
    entry.state = state
    entry.activeTurn = activeTurn
    entry.updatedAt = Date.now()
    schedule()
  }

  for (const session of ctx.sessions.list()) {
    if (!isSubagent(session)) ensure(session)
  }
  syncAgentStatus()
  if (sessions.size > 0) schedule()

  const off = ctx.on('session/event', (session, event) => {
    if (isSubagent(session)) return
    try {
      const labelBefore = sessions.get(session.id)?.session
      ensure(session)
      if (sessions.get(session.id)?.session !== labelBefore) schedule()

      if (event.type === 'turn/start') {
        track(session, 'running', true)
        return
      }
      if (event.type === 'turn/end') {
        const kind = event.data?.reason?.kind
        if (kind === 'completed') {
          track(session, 'done', false)
        } else if (kind === 'aborted' || kind === 'interrupted') {
          track(session, 'idle', false)
        } else {
          track(session, 'error', false)
        }
        return
      }
      if (event.type === 'user/message') {
        const entry = ensure(session)
        if (entry.labelSource === 'id' &&
            (event.data?.source?.kind === 'user' || !event.data?.source)) {
          const label = firstUserLabel(event.data?.message)
          if (label) {
            entry.session = label
            entry.labelSource = 'prompt'
            entry.updatedAt = Date.now()
            schedule()
          }
        }
      }
    } catch (error) {
      console.warn(`[passport-dsh] board update skipped: ${error.message}`)
    }
  })

  const offAgentStatus = ctx.on('agent/status', (payload) => {
    try {
      const agent = payload?.agent
      const status = payload?.status
      const session = agent?.session
      if (!session || isSubagent(session)) return
      const entry = ensure(session)
      if (status === 'running') {
        if (entry.activeTurn !== false) {
          entry.activeTurn = true
          entry.state = 'running'
          entry.updatedAt = Date.now()
          schedule()
        }
      } else {
        entry.activeTurn = false
        if (entry.state === 'running') {
          entry.state = 'idle'
          entry.updatedAt = Date.now()
          schedule()
        }
      }
    } catch (error) {
      console.warn(`[passport-dsh] agent status skipped: ${error.message}`)
    }
  })

  const heartbeat = setInterval(() => schedule(), BOARD_HEARTBEAT_MS)
  heartbeat.unref?.()

  return () => {
    disposed = true
    if (timer) clearTimeout(timer)
    clearInterval(heartbeat)
    off()
    offAgentStatus()
  }
}

export const inject = ['webServer', 'tools', 'credentials', 'sessions', 'agents', 'sessionTitle']

export function apply(ctx) {
  const setupService = createLocalSetupService(ctx)
  ctx.effect(() => () => setupService.dispose())

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/passport',
      handler(req, res) {
        handlePage(ctx, req, res, {
          origin: ctx.webServer.getOrigin(),
          servePage: false,
          openSetup: () => setupService.open(),
        }).catch((error) => {
          if (!res.headersSent) {
            send(res, 500, 'text/plain; charset=utf-8', `Passport page failed: ${error.message}`)
          } else {
            res.destroy(error)
          }
        })
      },
    }),
  )

  ctx.effect(() => {
    const disposers = registerTools(ctx, setupService)
    return () => {
      for (const dispose of disposers) {
        if (typeof dispose === 'function') dispose()
      }
    }
  })

  ctx.effect(() => registerSessionBoard(ctx))
}
