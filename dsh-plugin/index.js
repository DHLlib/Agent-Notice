import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { buildSnapshot, createBoardState, pruneBoard } from './shared/board.mjs'
import { describeSharedConfig, loadActiveDeviceConfig } from './shared/host-config.mjs'
import {
  formatDeviceIssue,
  handlePushResult,
  readDeviceIssue,
  recordDeviceIssue,
} from './shared/issues.mjs'
import { hostMigrationReported, runMigration } from './shared/migration.mjs'
import {
  claimAutoSetup,
  confirmAutoSetup,
  openSetupUrlDetailed,
  releaseAutoSetup,
} from './shared/onboarding.mjs'
import { resolveSharedPaths } from './shared/registry.mjs'
import { createSetupServer } from './shared/setup-server.mjs'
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

let dshMigrationPromise = null

// DSH 的设备配置在 credentials 里，只能由 DSH 适配器上报给机器级迁移协调器。
// 旧记录保留用于回滚；新版不再读写 credentials。
async function migrateDshCredentials(ctx) {
  let entries = []
  try {
    const record = await ctx.credentials.readRecord(DEVICE_KEY)
    const payload = record?.payload
    if (payload && typeof payload.deviceUrl === 'string' && payload.deviceUrl.trim()) {
      try {
        entries = [{
          host: 'dsh',
          source: 'dsh-credentials',
          filePath: `credential:${DEVICE_KEY}`,
          deviceUrl: normalizeDeviceUrl(payload.deviceUrl),
          token: typeof payload.token === 'string' ? payload.token : '',
        }]
      } catch {
        entries = []
      }
    }
  } catch {
    entries = []
  }
  return runMigration({ host: 'dsh', entries, retry: true })
}

function ensureDshMigration(ctx) {
  if (!dshMigrationPromise) {
    dshMigrationPromise = migrateDshCredentials(ctx).catch((error) => {
      console.warn(`[passport-dsh] legacy credential migration skipped: ${error?.message || error}`)
      return { status: 'error' }
    })
  }
  return dshMigrationPromise
}

// 每次调用都重新读取共享配置；不缓存 active 设备。
async function loadDevice(ctx) {
  if (dshMigrationPromise) await dshMigrationPromise
  const device = loadActiveDeviceConfig()
  if (!device) return null
  return {
    deviceUrl: device.deviceUrl,
    token: device.token,
    deviceId: device.deviceId || '',
  }
}

async function noteAuthFailure(device, error) {
  if (!/device HTTP 401\b/.test(error?.message || '')) return error
  const recorded = await recordDeviceIssue({
    kind: 'token-invalid',
    deviceId: device?.deviceId || '',
    deviceUrl: device?.deviceUrl || '',
    status: 401,
    host: 'dsh',
  }).catch(() => ({ recorded: false }))
  if (recorded.recorded) console.warn(`[passport-dsh] ${formatDeviceIssue(recorded.issue)}`)
  return new Error(`${error.message} (token-invalid; open the AI Passport setup page to re-pair)`)
}

async function sendNotification(ctx, { title, summary, status = 'success' }) {
  const device = await loadDevice(ctx)
  if (!device) throw new Error('Passport is not configured. Open the AI Passport setup page (passport_setup or Settings → AI Passport) and pair a device first.')

  const payload = {
    v: 1,
    id: randomUUID(),
    event: 'agent.task.completed',
    status: ['success', 'error', 'info'].includes(status) ? status : 'success',
    title: clampText(title || 'DSH', TITLE_MAX_BYTES),
    summary: clampText(summary || '', SUMMARY_MAX_BYTES),
    completed_at: new Date().toISOString(),
  }

  let body
  try {
    body = await requestDevice(device, '/api/v1/notify', {
      method: 'POST',
      headers: deviceHeaders(device),
      body: JSON.stringify(payload),
    })
  } catch (error) {
    throw await noteAuthFailure(device, error)
  }
  return { deviceUrl: device.deviceUrl, device: body }
}

async function readDeviceStatus(ctx) {
  const device = await loadDevice(ctx)
  if (!device) throw new Error('Passport is not configured. Open the AI Passport setup page (passport_setup or Settings → AI Passport) and pair a device first.')
  let body
  try {
    body = await requestDevice(device, '/api/v1/status', {
      method: 'GET',
      headers: deviceHeaders(device),
    })
  } catch (error) {
    throw await noteAuthFailure(device, error)
  }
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
  await handlePushResult(device, result, { host: 'dsh' }).catch(() => {})
  if (!result.ok) {
    throw new Error(`device HTTP ${result.status ?? '-'}: ${result.error || result.body || 'request failed'}`)
  }
  return true
}

// DSH 自己的 webServer 受会话鉴权保护；配网页由 shared/setup-server 在独立 loopback 上提供。
// 这里只保留 DSH 设置页和工具需要的宿主桥接 API；不返回 token、不写设备配置。
async function handleHostApi(ctx, req, res, options = {}) {
  const method = req.method ?? 'GET'
  const pathname = requestPath(req)
  const origin = options.origin ?? ''

  if (pathname === '/passport' || pathname === '/passport/' || pathname === '/passport/index.html' ||
      pathname === '/passport/app.js' || pathname === '/passport/style.css' ||
      pathname === '/passport/flasher' || pathname.startsWith('/passport/flasher/')) {
    send(res, 404, 'text/plain; charset=utf-8', 'Passport page not found')
    return
  }

  if (pathname === '/passport/api/health') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (dshMigrationPromise) await dshMigrationPromise
    const shared = describeSharedConfig()
    const issue = readDeviceIssue()
    if (method === 'HEAD') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
      res.end()
      return
    }
    sendJson(res, 200, {
      ok: true,
      plugin: 'passport-dsh',
      version: VERSION,
      origin: origin.replace(/\/passport$/, ''),
      configured: Boolean(shared.active),
      deviceUrl: shared.active?.deviceUrl ?? '',
      activeDeviceId: shared.activeDeviceId ?? '',
      configStatus: shared.status,
      activeSource: shared.active?.source ?? '',
      override: shared.override,
      issue,
      issueMessage: issue ? formatDeviceIssue(issue) : '',
    })
    return
  }

  if (pathname === '/passport/api/config') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (dshMigrationPromise) await dshMigrationPromise
    const shared = describeSharedConfig()
    sendJson(res, 200, { ok: true, config: shared, issue: readDeviceIssue(), tokensExposed: false })
    return
  }

  if (pathname === '/passport/api/open') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!sameOrigin(req, origin)) {
      sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      return
    }
    if (typeof options.openSetup !== 'function') {
      sendJson(res, 503, { ok: false, error: 'setup service unavailable' })
      return
    }
    try {
      const result = await options.openSetup()
      sendJson(res, 200, {
        ok: true,
        url: result.url,
        opened: result.opened,
        openMethod: result.openMethod || '',
        openReason: result.openReason || '',
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error.message })
    }
    return
  }

  sendJson(res, 404, { ok: false, error: 'not found' })
}

// The DSH web server is protected by DSH's session authentication. A system
// browser opened by the desktop client does not have that session, so the Web
// Serial setup page lives on a shared loopback setup-server (created on demand).
// The settings button and the passport_setup tool both use this service.
function createLocalSetupService(ctx) {
  let setup = null
  let pending = null
  let disposed = false
  const dataDir = join(resolveSharedPaths().hostsDir, 'dsh')

  async function ensure() {
    if (setup) return setup.getUrls()
    if (pending) return pending
    if (disposed) throw new Error('AI Passport setup service has been stopped')
    pending = (async () => {
      const next = createSetupServer({
        version: VERSION,
        plugin: 'passport-dsh',
        host: 'dsh',
        pageRoot: assetDir,
        flasherRoot: flasherDir,
        dataDir,
        descriptorPath: join(dataDir, 'setup-web.json'),
      })
      try {
        await next.listen({ listenPort: 0, attempts: 0 })
      } catch (error) {
        next.close()
        pending = null
        throw error
      }
      if (disposed) {
        pending = null
        next.close()
        throw new Error('AI Passport setup service has been stopped')
      }
      // 先返回可访问的 setup 服务；迁移/对账在后台执行，避免阻塞设置页/工具等待。
      void next.prepare().catch(() => {})
      setup = next
      pending = null
      return next.getUrls()
    })()
    return pending
  }

  async function open() {
    const info = await ensure()
    const detail = openSetupUrlDetailed(info.publicUrl)
    const opened = detail.ok
    // 浏览器已打开时只回传基础 URL（能力在浏览器地址栏里，不进入模型/日志）；
    // 无图形会话时返回带一次性会话能力的 URL，让用户能在本机浏览器打开。
    return {
      url: opened ? info.url : info.publicUrl,
      baseUrl: info.url,
      publicUrl: info.publicUrl,
      opened,
      openMethod: detail.method,
      openReason: detail.reason || '',
    }
  }

  function dispose() {
    disposed = true
    pending = null
    if (!setup) return
    const closing = setup
    setup = null
    try { closing.close() } catch {}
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
      const result = await setupService.open()
      if (result.opened) return `Opened the AI Passport setup page: ${result.url}`
      return `Could not confirm the browser opened. Open this session-scoped URL in Chrome/Edge (it includes a one-time setup session capability): ${result.url}`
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
  dshMigrationPromise = null
  dshMigrationPromise = ensureDshMigration(ctx)

  // 首个可用加载事件：迁移 DSH credentials，未配置时用全机器级 marker 自动打开一次。
  void (async () => {
    try { await dshMigrationPromise } catch {}
    if (process.env.AGENT_NOTICE_NO_OPEN === '1') return
    try {
      const claim = await claimAutoSetup({ host: 'dsh' })
      if (!claim.open) return
      try {
        const result = await setupService.open()
        await confirmAutoSetup(claim.claimId, { host: 'dsh' })
        if (result.opened) console.log('[passport-dsh] setup page opened')
        else console.log(`[passport-dsh] setup page service: ${result.baseUrl} (${result.openReason || 'browser not opened'})`)
      } catch (error) {
        try { await releaseAutoSetup(claim.claimId) } catch {}
        throw error
      }
    } catch (error) {
      console.warn(`[passport-dsh] setup onboarding skipped: ${error?.message || error}`)
    }
  })()

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/passport',
      handler(req, res) {
        handleHostApi(ctx, req, res, {
          origin: ctx.webServer.getOrigin(),
          openSetup: () => setupService.open(),
        }).catch((error) => {
          if (!res.headersSent) {
            send(res, 500, 'text/plain; charset=utf-8', `Passport API failed: ${error.message}`)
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
