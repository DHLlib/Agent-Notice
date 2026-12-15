// packages/shared/src/setup-server.mjs
//
// 所有 JS 宿主共用的 loopback setup-server（design 第 7 节）。
//
// 对外契约（页面 app.js 按这些路径写死）：
//   GET  /passport[/]                    设置页（注入 CSRF meta；不需要能力）
//   GET  /passport/app.js|style.css      静态资源
//   GET  /passport/flasher/*             可选：DSH 自带刷机页
//   GET  /passport/api/health            服务存活/协议版本/配置摘要
//   GET  /passport/api/config            活动设备与已保存设备元数据（绝不返回 token）
//   POST /passport/api/scan              服务端决定目标的全量 /24 扫描
//   POST /passport/api/pair              对扫描候选做鉴权/代配对/写配置/测试通知
//   POST /passport/api/provision/intent  建立一次性 USB 配网会话（pending 先落盘）
//   POST /passport/api/provision/complete 校验私网 IP/deviceId/token 后提交
//   POST /passport/api/token/reveal      两段式、单次、短时的 token 查看
//   POST /passport/api/migration/confirm 用户确认旧配置候选
//   POST /passport/api/test              显式发送一次测试通知
//   POST /passport/api/close             3 秒后退出后台服务
//
// 安全边界：只绑定 127.0.0.1；校验 Host/Origin；所有 API 要求每次启动生成的
// 高熵会话能力（URL fragment 交给页面，header 携带）；写操作再要求页面注入的
// CSRF token。能力/CSP/Origin 只能防网页，不防同 OS 账户的其他进程（见 design 7.2）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeSharedConfig } from './host-config.mjs'
import { migrationSummary, runMigration, confirmMigrationCandidate, dismissMigrationCandidate } from './migration.mjs'
import { readDeviceIssue } from './issues.mjs'
import { detectLocalSetupSupport, openSetupUrl } from './onboarding.mjs'
import {
  PAIRING_STATES,
  completeProvision,
  createProvisionIntent,
  evaluateActiveDevice,
  pairDevice,
  reconcilePending,
  scanLanDevices,
  sendSavedDeviceTest,
} from './pairing.mjs'
import {
  listPendingSync,
  normalizeDeviceId,
  readRegistry,
  readPendingFile,
  resolveSharedPaths,
  pendingFilePath,
  removePendingSync,
  validateToken,
} from './registry.mjs'

export const SETUP_PROTOCOL_VERSION = 2
export const SETUP_API_PATHS = {
  health: '/passport/api/health',
  config: '/passport/api/config',
  scan: '/passport/api/scan',
  pair: '/passport/api/pair',
  provisionIntent: '/passport/api/provision/intent',
  provisionComplete: '/passport/api/provision/complete',
  provisionCancel: '/passport/api/provision/cancel',
  tokenReveal: '/passport/api/token/reveal',
  migrationConfirm: '/passport/api/migration/confirm',
  migrationDismiss: '/passport/api/migration/dismiss',
  test: '/passport/api/test',
  close: '/passport/api/close',
}

const MAX_BODY_BYTES = 32 * 1024
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const LISTEN_RETRIES = 10
const DEFAULT_PORT = 8787
const DESCRIPTOR_NAME = 'setup-web.json'
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const FLASHER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const ASSET_TYPES = new Map([
  ['/passport/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/passport/style.css', ['style.css', 'text/css; charset=utf-8']],
])
const FLASHER_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.bin', 'application/octet-stream'],
])

function argValue(name, argv = process.argv) {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

function securityHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'serial=(self)',
    ...extra,
  }
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  }))
  response.end(payload)
}

function sendText(response, status, text, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, securityHeaders({
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(text),
  }))
  response.end(text)
}

function contentTypeOf(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8'
  if (file.endsWith('.css')) return 'text/css; charset=utf-8'
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8'
  return 'application/octet-stream'
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''))
  const b = Buffer.from(String(right ?? ''))
  if (a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function headerValue(request, name) {
  const value = request.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function loopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

function allowedOrigin(origin, port) {
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:') return false
    if (!loopbackHostname(parsed.hostname)) return false
    return Number(parsed.port || 80) === Number(port)
  } catch {
    return false
  }
}

function allowedHostHeader(hostHeader, port) {
  if (typeof hostHeader !== 'string' || !hostHeader) return false
  // DNS rebinding 防护：Host 必须是当前 loopback 服务的 origin。
  const match = /^(\[::1\]|127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(hostHeader.trim())
  if (!match) return false
  const hostPort = match[2] ? Number(match[2]) : 80
  return hostPort === Number(port)
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const contentType = String(request.headers['content-type'] || '')
    const lengthHeader = Number(request.headers['content-length'] || 0)
    const hasBody = lengthHeader > 0 || request.headers['transfer-encoding'] !== undefined
    if (hasBody && !/^application\/json(?:\s*;|$)/i.test(contentType)) {
      const error = new Error('Content-Type must be application/json')
      error.status = 415
      reject(error)
      return
    }
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        const error = new Error('request body too large')
        error.status = 413
        reject(error)
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const error = new Error('request body must be a JSON object')
          error.status = 400
          reject(error)
          return
        }
        resolve(parsed)
      } catch {
        const error = new Error('invalid JSON body')
        error.status = 400
        reject(error)
      }
    })
    request.on('error', (error) => reject(error))
  })
}

function descriptorPathFor(dataDir, override) {
  if (override) return override
  if (!dataDir) return ''
  return path.join(dataDir, DESCRIPTOR_NAME)
}

/**
 * 创建共享 setup handler / server 核心（不直接监听端口）。
 *
 * descriptor:
 *   version / plugin / host        健康接口与日志里展示
 *   pageRoot                       生成的 setup 页面目录
 *   flasherRoot                    可选：DSH 刷机页目录
 *   defaultPort / port             起始端口（0 表示由系统分配）
 *   dataDir / descriptorPath       描述符文件位置
 *   env / paths / fetchImpl        测试注入
 *   onClose                        页面调用 /close 时的回调
 */
export function createSetupServer(descriptor = {}) {
  const {
    version = '',
    plugin = 'agent-notice',
    host = 'agent-notice',
    pageRoot,
    flasherRoot = '',
    defaultPort = DEFAULT_PORT,
    dataDir = '',
    descriptorPath: descriptorOverride = '',
    env = process.env,
    paths = resolveSharedPaths(env),
    fetchImpl = globalThis.fetch,
    onClose,
    onActivity,
  } = descriptor
  if (!pageRoot) throw new Error('setup server requires a page root')

  const capability = crypto.randomBytes(32).toString('base64url')
  const csrfToken = crypto.randomBytes(24).toString('base64url')
  const descriptorPath = descriptorPathFor(dataDir, descriptorOverride)
  let server = null
  let port = 0
  let origin = ''
  let baseUrl = ''
  let scanCache = new Map()
  let scanBusy = false
  let closed = false
  const revealGrants = new Map()
  const provisionAttempts = []
  const startedAt = new Date().toISOString()
  const environment = detectLocalSetupSupport(env)
  let preparing = false

  function publicUrl() {
    return `${origin}/passport#cap=${capability}`
  }

  function getUrls() {
    return { origin, url: baseUrl, publicUrl: publicUrl(), port, capability }
  }

  function requireCapability(request, response) {
    const provided = headerValue(request, 'x-passport-capability')
    if (!safeEqual(provided, capability)) {
      sendJson(response, 401, { ok: false, error: 'setup session capability required', code: 'CAPABILITY_REQUIRED' })
      return false
    }
    return true
  }

  function requireWrite(request, response) {
    if (!requireCapability(request, response)) return false
    if (!allowedOrigin(headerValue(request, 'origin'), port)) {
      sendJson(response, 403, { ok: false, error: 'origin not allowed', code: 'ORIGIN_NOT_ALLOWED' })
      return false
    }
    const csrf = headerValue(request, 'x-passport-csrf')
    if (!safeEqual(csrf, csrfToken)) {
      sendJson(response, 403, { ok: false, error: 'CSRF token required', code: 'CSRF_REQUIRED' })
      return false
    }
    return true
  }

  function serveFile(response, file, type, headOnly = false, htmlReplace = false) {
    try {
      let data = fs.readFileSync(path.join(pageRoot, file))
      if (htmlReplace) {
        const text = data.toString('utf8')
          .replaceAll('__CSRF_TOKEN__', csrfToken)
        data = Buffer.from(text, 'utf8')
      }
      response.writeHead(200, securityHeaders({
        'Content-Type': type,
        'Content-Length': data.byteLength,
        'Content-Security-Policy': PAGE_CSP,
      }))
      if (headOnly) response.end()
      else response.end(data)
    } catch {
      sendText(response, 404, 'not found')
    }
  }

  function serveFlasher(response, relativePath, headOnly) {
    if (!flasherRoot) {
      sendText(response, 404, 'not found')
      return
    }
    try {
      const root = path.resolve(flasherRoot)
      const relative = relativePath.replace(/^\/+/, '')
      const file = path.resolve(root, relative || 'index.html')
      if (file !== path.resolve(root, 'index.html') && !file.startsWith(`${root}${path.sep}`)) {
        sendText(response, 403, 'Forbidden')
        return
      }
      const type = FLASHER_TYPES.get(file.slice(file.lastIndexOf('.')))
      if (!type) {
        sendText(response, 404, 'not found')
        return
      }
      const data = fs.readFileSync(file)
      response.writeHead(200, securityHeaders({
        'Content-Type': type,
        'Content-Length': data.byteLength,
        'Content-Security-Policy': FLASHER_CSP,
      }))
      if (headOnly) response.end()
      else response.end(data)
    } catch {
      sendText(response, 404, 'not found')
    }
  }

  function pendingSummary() {
    return listPendingSync(paths).entries.map((entry) => ({
      txId: entry.txId,
      deviceId: entry.deviceId,
      operation: entry.operation,
      tokenAction: entry.tokenAction || '',
      phase: entry.phase,
      deviceUrl: entry.deviceUrl || '',
      updatedAt: entry.updatedAt,
      leaseUntil: entry.leaseUntil,
      hasPendingToken: Boolean(entry.token),
    }))
  }

  function configSnapshot() {
    const shared = describeSharedConfig({ env, paths })
    const migration = migrationSummary(paths)
    return {
      configPath: paths.configFile,
      config: shared,
      migration: {
        status: migration.status,
        open: migration.open,
        hosts: migration.hosts,
        candidates: migration.candidates,
        pendingAdapters: migration.pendingAdapters || [],
      },
      pending: pendingSummary(),
      preparing,
      issue: readDeviceIssue({ paths }),
    }
  }

  function makeTokenRevealGrant(deviceId, scope) {
    const grantId = crypto.randomBytes(18).toString('base64url')
    const expiresAt = Date.now() + 20_000
    revealGrants.set(grantId, { deviceId, scope, expiresAt, used: false })
    // 清理过期 grant。
    for (const [id, grant] of revealGrants) {
      if (grant.expiresAt < Date.now()) revealGrants.delete(id)
    }
    return { grantId, expiresAt: new Date(expiresAt).toISOString() }
  }

  function consumeTokenReveal(deviceId, grantId) {
    const grant = revealGrants.get(grantId)
    if (!grant || grant.used || grant.deviceId !== deviceId || grant.expiresAt < Date.now()) return { ok: false }
    grant.used = true
    revealGrants.delete(grantId)
    const registry = readRegistry(paths.configFile)
    const pendingToken = listPendingSync(paths).entries
      .filter((entry) => entry.deviceId === deviceId && entry.token)
      .map((entry) => entry.token)[0] || ''
    const savedToken = registry.status === 'ok' ? (registry.config.devices[deviceId]?.token ?? '') : ''
    const token = grant.scope === 'pending' ? pendingToken : (savedToken || pendingToken)
    return { ok: true, token }
  }

  async function handleApi(request, response, pathname) {
    const method = request.method ?? 'GET'
    const json = async (status, body) => sendJson(response, status, body)

    if (pathname === SETUP_API_PATHS.health) {
      if (method !== 'GET' && method !== 'HEAD') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireCapability(request, response)) return
      const snapshot = configSnapshot()
      const state = await evaluateActiveDevice({ env, paths, fetchImpl, timeoutMs: 1500 }).catch(() => ({ state: PAIRING_STATES.deviceOffline }))
      if (method === 'HEAD') {
        response.writeHead(200, securityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }))
        response.end()
        return
      }
      return json(200, {
        ok: true,
        protocolVersion: SETUP_PROTOCOL_VERSION,
        version,
        plugin,
        host,
        configured: Boolean(snapshot.config.active),
        activeDeviceId: snapshot.config.activeDeviceId,
        deviceUrl: snapshot.config.active?.deviceUrl || '',
        state,
        configStatus: snapshot.config.status,
        pendingCount: snapshot.pending.length,
        migrationCandidates: snapshot.migration.candidates.length,
        environment,
        preparing,
        issue: snapshot.issue,
      })
    }

    if (pathname === SETUP_API_PATHS.config) {
      if (method !== 'GET' && method !== 'HEAD') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireCapability(request, response)) return
      const snapshot = configSnapshot()
      if (method === 'HEAD') {
        response.writeHead(200, securityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }))
        response.end()
        return
      }
      const pairing = await evaluateActiveDevice({ env, paths, fetchImpl, timeoutMs: 2000 }).catch((error) => ({
        state: PAIRING_STATES.deviceOffline,
        error: error?.message || String(error),
      }))
      return json(200, {
        ok: true,
        protocolVersion: SETUP_PROTOCOL_VERSION,
        version,
        plugin,
        host,
        ...snapshot,
        pairing,
        environment,
        // 明确保证：这里不返回任何明文 token。
        tokensExposed: false,
      })
    }

    if (pathname === SETUP_API_PATHS.scan) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      for (const key of ['target', 'targets', 'cidr', 'ip', 'deviceUrl', 'url']) {
        if (Object.hasOwn(body, key)) {
          return json(400, {
            ok: false,
            error: 'scan targets are chosen by the server',
            code: 'TARGET_NOT_ALLOWED',
          })
        }
      }
      if (scanBusy) return json(409, { ok: false, error: 'scan already in progress', code: 'SCAN_BUSY' })
      scanBusy = true
      try {
        const result = await scanLanDevices({ fetchImpl })
        const registry = readRegistry(paths.configFile)
        const saved = registry.status === 'ok' ? registry.config.devices : {}
        const activeId = registry.status === 'ok' ? registry.config.activeDeviceId : ''
        const devices = result.devices.map((device) => {
          const entry = device.deviceId ? saved[device.deviceId] : null
          return {
            ...device,
            saved: Boolean(entry),
            active: Boolean(device.deviceId) && activeId === device.deviceId,
            hasSavedToken: Boolean(entry?.token),
          }
        })
        scanCache = new Map(devices.filter((device) => device.deviceId).map((device) => [device.deviceId, device]))
        return json(200, {
          ok: true,
          scannedAt: new Date().toISOString(),
          devices,
          scanned: result.scanned,
          total: result.total,
          warnings: result.warnings,
          targets: result.targets,
        })
      } catch (error) {
        return json(500, { ok: false, error: error?.message || String(error) })
      } finally {
        scanBusy = false
      }
    }

    if (pathname === SETUP_API_PATHS.pair) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      const deviceId = normalizeDeviceId(body.deviceId)
      if (!deviceId) return json(400, { ok: false, error: 'invalid deviceId', code: 'INVALID_DEVICE_ID' })
      const candidate = scanCache.get(deviceId)
      if (!candidate) {
        return json(409, {
          ok: false,
          state: PAIRING_STATES.ambiguous,
          error: 'device must be discovered by a network scan first',
          code: 'SCAN_REQUIRED',
        })
      }
      let token = ''
      if (body.token !== undefined && body.token !== null) {
        if (typeof body.token !== 'string') return json(400, { ok: false, error: 'token must be a string' })
        const check = validateToken(body.token.trim())
        if (!check.ok) return json(400, { ok: false, error: check.error })
        token = body.token.trim()
      }
      const result = await pairDevice({
        deviceId,
        deviceUrl: candidate.deviceUrl,
        token,
        makeActive: body.makeActive === true,
        acceptOpen: body.acceptOpen === true,
        env,
        paths,
        fetchImpl,
        testTitle: 'AI Passport',
        testSummary: 'Pairing succeeded.',
      })
      return json(200, { ...result, protocolVersion: SETUP_PROTOCOL_VERSION })
    }

    if (pathname === SETUP_API_PATHS.provisionIntent) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      const deviceId = normalizeDeviceId(body.deviceId)
      if (!deviceId) return json(400, { ok: false, error: 'invalid deviceId', code: 'INVALID_DEVICE_ID' })
      const now = Date.now()
      while (provisionAttempts.length && provisionAttempts[0] < now - 60_000) provisionAttempts.shift()
      if (provisionAttempts.length >= 10) {
        return json(429, { ok: false, error: 'too many provisioning sessions; wait a minute', code: 'RATE_LIMITED' })
      }
      const result = await createProvisionIntent({
        deviceId,
        tokenAction: body.tokenAction,
        currentToken: typeof body.currentToken === 'string' ? body.currentToken : '',
        ip: typeof body.ip === 'string' ? body.ip : '',
        owner: `setup-server:${host}`,
        env,
        paths,
      })
      if (!result.ok) return json(400, result)
      provisionAttempts.push(now)
      return json(200, { ...result, protocolVersion: SETUP_PROTOCOL_VERSION })
    }

    if (pathname === SETUP_API_PATHS.provisionComplete) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      if (typeof body.txId !== 'string' || !body.txId) {
        return json(400, { ok: false, error: 'txId is required', code: 'INVALID_TX' })
      }
      const result = await completeProvision({
        txId: body.txId,
        ip: typeof body.ip === 'string' ? body.ip : '',
        makeActive: body.makeActive === true,
        env,
        paths,
        fetchImpl,
        host,
      })
      if (result.code === 'PENDING_NOT_FOUND' || result.code === 'INVALID_TX') {
        return json(404, result)
      }
      return json(200, { ...result, protocolVersion: SETUP_PROTOCOL_VERSION })
    }

    if (pathname === SETUP_API_PATHS.provisionCancel) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      if (typeof body.txId !== 'string' || !body.txId) return json(400, { ok: false, error: 'txId is required' })
      if (body.confirm !== true) {
        return json(400, { ok: false, error: 'explicit confirmation is required to discard a pending transaction' })
      }
      let pending
      try {
        pending = readPendingFile(pendingFilePath(body.txId, paths))
      } catch {
        return json(400, { ok: false, error: 'invalid transaction id' })
      }
      if (!pending.ok) return json(404, { ok: false, error: 'pending transaction not found' })
      // 只有尚未尝试完成（phase=intent）的事务才允许显式取消；device-written 必须恢复验证。
      if (pending.pending.phase !== 'intent') {
        return json(409, {
          ok: false,
          error: 'transaction may already be written to the device; verify and commit it instead of cancelling',
          code: 'PENDING_WRITTEN',
        })
      }
      removePendingSync(body.txId, paths)
      return json(200, { ok: true, txId: body.txId })
    }

    if (pathname === SETUP_API_PATHS.tokenReveal) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      const deviceId = normalizeDeviceId(body.deviceId)
      if (!deviceId) return json(400, { ok: false, error: 'invalid deviceId' })
      const scope = body.scope === 'pending' ? 'pending' : 'saved'
      if (!body.grantId) {
        return json(200, {
          ok: true,
          stage: 'grant',
          deviceId,
          scope,
          ...makeTokenRevealGrant(deviceId, scope),
        })
      }
      if (typeof body.grantId !== 'string') return json(400, { ok: false, error: 'invalid grantId' })
      const consumed = consumeTokenReveal(deviceId, body.grantId)
      if (!consumed.ok) return json(403, { ok: false, error: 'reveal grant is invalid, expired, or already used', code: 'GRANT_INVALID' })
      if (!consumed.token) return json(404, { ok: false, error: 'no saved token for this device', code: 'TOKEN_NOT_FOUND' })
      return json(200, {
        ok: true,
        stage: 'token',
        deviceId,
        token: consumed.token,
        expiresAt: new Date(Date.now() + 15_000).toISOString(),
        singleUse: true,
      })
    }

    if (pathname === SETUP_API_PATHS.migrationConfirm) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      if (typeof body.candidateId !== 'string') return json(400, { ok: false, error: 'candidateId is required' })
      try {
        const result = await confirmMigrationCandidate(body.candidateId, { env, paths, fetchImpl })
        return json(200, { ok: result.status === 'applied', ...result })
      } catch (error) {
        return json(400, { ok: false, error: error?.message || String(error) })
      }
    }

    if (pathname === SETUP_API_PATHS.migrationDismiss) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      if (typeof body.candidateId !== 'string') return json(400, { ok: false, error: 'candidateId is required' })
      const dismissed = await dismissMigrationCandidate(body.candidateId, { paths, env })
      return json(200, { ok: dismissed })
    }

    if (pathname === SETUP_API_PATHS.test) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return json(error.status || 400, { ok: false, error: error.message })
      }
      const result = await sendSavedDeviceTest({
        deviceId: typeof body.deviceId === 'string' ? body.deviceId : '',
        env,
        paths,
        fetchImpl,
        title: typeof body.title === 'string' ? body.title.slice(0, 200) : 'AI Passport',
        summary: typeof body.summary === 'string' ? body.summary.slice(0, 500) : 'Test notification.',
      })
      return json(200, result)
    }

    if (pathname === SETUP_API_PATHS.close) {
      if (method !== 'POST') return json(405, { ok: false, error: 'method not allowed' })
      if (!requireWrite(request, response)) return
      json(200, { ok: true })
      setTimeout(() => {
        try {
          if (typeof onClose === 'function') onClose()
          else close()
        } catch {}
      }, 500).unref?.()
      return
    }

    return json(404, { ok: false, error: 'not found' })
  }

  async function handleRequest(request, response) {
    try {
      if (typeof onActivity === 'function') {
        try { onActivity() } catch {}
      }
      if (!allowedHostHeader(request.headers.host, port)) {
        sendText(response, 403, 'forbidden host')
        return
      }
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname.startsWith('/passport/api/')) {
        await handleApi(request, response, pathname)
        return
      }
      const method = request.method ?? 'GET'
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(response, 405, 'method not allowed')
        return
      }
      if (pathname === '/') {
        response.writeHead(302, securityHeaders({ Location: '/passport' }))
        response.end()
        return
      }
      if (pathname === '/passport' || pathname === '/passport/' || pathname === '/passport/index.html') {
        serveFile(response, 'index.html', 'text/html; charset=utf-8', method === 'HEAD', true)
        return
      }
      const asset = ASSET_TYPES.get(pathname)
      if (asset) {
        serveFile(response, asset[0], asset[1], method === 'HEAD')
        return
      }
      if (pathname === '/passport/flasher') {
        response.writeHead(302, securityHeaders({ Location: '/passport/flasher/' }))
        response.end()
        return
      }
      if (pathname === '/passport/flasher/' || pathname.startsWith('/passport/flasher/')) {
        serveFlasher(response, pathname.slice('/passport/flasher/'.length), method === 'HEAD')
        return
      }
      sendText(response, 404, 'not found')
    } catch (error) {
      if (!response.headersSent) sendJson(response, 500, { ok: false, error: 'internal error' })
      else response.destroy(error)
    }
  }

  async function prepare() {
    if (descriptor.runMigration !== false) {
      preparing = true
      try {
        try {
          await runMigration({ host, env, paths, fetchImpl, retry: true })
        } catch {
          // 迁移失败不阻止配网页启动；页面会显示配置状态。
        }
        try {
          await reconcilePending({ env, paths, fetchImpl })
        } catch {}
      } finally {
        preparing = false
      }
    }
  }

  function writeDescriptor() {
    if (!descriptorPath) return
    fs.mkdirSync(path.dirname(descriptorPath), { recursive: true, mode: 0o700 })
    try { fs.chmodSync(path.dirname(descriptorPath), 0o700) } catch {}
    fs.writeFileSync(descriptorPath, JSON.stringify({
      pid: process.pid,
      plugin,
      host,
      version,
      protocolVersion: SETUP_PROTOCOL_VERSION,
      url: publicUrl(),
      origin,
      port,
      startedAt,
    }, null, 2), { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(descriptorPath, 0o600) } catch {}
  }

  function cleanupDescriptor() {
    if (!descriptorPath) return
    try {
      const current = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
      if (Number(current.pid) === process.pid) fs.rmSync(descriptorPath, { force: true })
    } catch {}
  }

  async function listen({ listenPort = defaultPort, attempts = LISTEN_RETRIES } = {}) {
    if (server) throw new Error('setup server already started')
    let nextPort = Number(listenPort)
    if (!Number.isFinite(nextPort) || nextPort < 0) nextPort = DEFAULT_PORT
    const tryListen = (candidate, left) => new Promise((resolve, reject) => {
      const next = http.createServer(handleRequest)
      next.once('error', (error) => {
        if (error?.code === 'EADDRINUSE' && left > 0) {
          try { next.close() } catch {}
          resolve(tryListen(candidate + 1, left - 1))
          return
        }
        reject(error)
      })
      next.listen(candidate, '127.0.0.1', () => {
        server = next
        port = next.address().port
        origin = `http://127.0.0.1:${port}`
        baseUrl = `${origin}/passport`
        writeDescriptor()
        resolve({ port, origin, url: baseUrl, publicUrl: publicUrl(), capability })
      })
    })
    return tryListen(nextPort, attempts)
  }

  function close() {
    if (closed) return
    closed = true
    cleanupDescriptor()
    try {
      server?.close()
      server?.closeAllConnections?.()
    } catch {}
    server = null
  }

  return {
    capability,
    csrfToken,
    handleRequest,
    prepare,
    listen,
    close,
    getUrls,
    writeDescriptor,
    cleanupDescriptor,
    get server() { return server },
    get port() { return port },
    get origin() { return origin },
    get url() { return baseUrl },
    get publicUrl() { return publicUrl() },
    get descriptorPath() { return descriptorPath },
    get version() { return version },
    get plugin() { return plugin },
    get host() { return host },
    get environment() { return environment },
    get preparing() { return preparing },
    // 测试/工具：清理内部缓存。
    clearScanCache() { scanCache = new Map() },
    clearRevealGrants() { revealGrants.clear() },
  }
}

/**
 * 进程级启动包装器：监听端口、写描述符、按需打开浏览器、空闲退出、插件卸载退出。
 * 各宿主 setup-web.mjs 调用它；DSH 进程内服务用 createSetupServer。
 */
export function startSetupServer(descriptor = {}) {
  const {
    pageRoot,
    env = process.env,
    version = '',
    plugin = 'agent-notice',
    host = 'agent-notice',
    defaultPort = DEFAULT_PORT,
    dataDir = '',
    descriptorPath: descriptorOverride = '',
    openOnStart = process.argv.includes('--open'),
    argv = process.argv,
    fetchImpl = globalThis.fetch,
  } = descriptor
  if (!pageRoot) throw new Error('setup server requires a page root')

  let lastActivity = Date.now()
  let shutdownTimer = null
  let idleTimer = null
  let watchTimer = null
  let setup = null

  const shutdown = (delayMs = 0) => {
    if (shutdownTimer) clearTimeout(shutdownTimer)
    shutdownTimer = setTimeout(() => {
      try { setup?.cleanupDescriptor() } catch {}
      try { setup?.close() } catch {}
      process.exit(0)
    }, Math.max(0, delayMs))
  }

  setup = createSetupServer({
    ...descriptor,
    version,
    plugin,
    host,
    pageRoot,
    dataDir,
    descriptorPath: descriptorOverride,
    defaultPort,
    env,
    fetchImpl,
    onActivity: () => { lastActivity = Date.now() },
    onClose: () => shutdown(0),
  })

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      setup.cleanupDescriptor()
      process.exit(0)
    })
  }
  process.on('exit', () => setup.cleanupDescriptor())

  watchTimer = setInterval(() => {
    if (fs.existsSync(pageRoot)) return
    shutdown(0)
  }, 5_000)
  watchTimer.unref?.()

  idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > IDLE_TIMEOUT_MS) shutdown(0)
  }, 60_000)
  idleTimer.unref?.()

  const requestedPort = Number(argValue('--port', argv)) || defaultPort
  return (async () => {
    const info = await setup.listen({ listenPort: requestedPort })
    // 先监听并写描述符；迁移/对账可能扫描不可达旧配置，绝不能阻塞宿主等待。
    void setup.prepare().catch(() => {})
    lastActivity = Date.now()
    console.log(`Agent Notice setup page: ${info.url}`)
    console.log('The background service stops when the page closes or after 30 minutes idle.')
    if (!setup.environment.ok) {
      console.error(`[agent-notice] 本机共享配网不支持当前环境：${setup.environment.reason}`)
    }
    const shouldOpen = openOnStart && env.AGENT_NOTICE_NO_OPEN !== '1'
    if (shouldOpen && setup.environment.ok) {
      const opened = openSetupUrl(info.publicUrl, { env })
      if (!opened) {
        // 无图形会话：输出带一次性会话能力的 URL，供用户在本机浏览器打开。
        console.log(`Open this URL in Chrome/Edge: ${info.publicUrl}`)
      }
    } else {
      console.log('Open the setup page from the host command/settings to get a session-scoped URL.')
    }
    return info
  })().catch((error) => {
    console.error(`Setup page failed: ${error.message}`)
    process.exitCode = 1
    setup.cleanupDescriptor()
    throw error
  })
}

export { argValue, DEFAULT_PORT, IDLE_TIMEOUT_MS, descriptorPathFor, allowedOrigin, allowedHostHeader, PAGE_CSP }
