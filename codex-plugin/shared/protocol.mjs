// packages/shared/src/protocol.mjs
//
// 与设备通信的唯一实现。设备侧接口见 design 文档第 5 节：
//   GET  /api/v1/health      探活（无认证，返回 apiVersion/deviceId/tokenRequired/tokenState）
//   GET  /api/v1/auth        只读鉴权检查（不产生通知；200/401/503/404）
//   POST /api/v1/notify      通知（202 仅表示入队）
//   POST /api/v1/sessions    会话看板（完整快照或 presence 心跳）
// 鉴权头 X-Passport-Token 只在设备设了令牌时才发。

export const DEVICE_TIMEOUT_MS = 2000
export const DEVICE_NAME = 'AI Passport'
export const HEALTH_PATH = '/api/v1/health'
export const AUTH_PATH = '/api/v1/auth'
export const NOTIFY_PATH = '/api/v1/notify'
// 客户端只认这一版能力合同；未知或更高的 apiVersion 归为“固件不支持”。
export const SUPPORTED_API_VERSION = 2
export const HEALTH_API_VERSION = 2

export function normalizeDeviceUrl(value) {
  let raw = String(value ?? '').trim()
  if (!raw) throw new Error('device URL is required')
  // 已经带协议时按协议判断；否则补 http://。这样 ftp:// 之类会明确报错，
  // 而不是被拼成 http://ftp://... 这种看似合法但连不上的地址。
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') {
      throw new Error('device URL must start with http:// or https://')
    }
  } else {
    raw = `http://${raw}`
  }
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('device URL must start with http:// or https://')
  }
  if (!url.port) url.port = '8080'
  url.hash = ''
  url.search = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

export function deviceHeaders(config) {
  const token = typeof config?.token === 'string' ? config.token.trim() : ''
  return token ? { 'X-Passport-Token': token } : {}
}

async function request(config, path, init = {}, timeoutMs = DEVICE_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${config.deviceUrl}${path}`, {
      ...init,
      headers: { ...deviceHeaders(config), ...(init.headers ?? {}) },
      signal: controller.signal,
    })
    const text = await response.text()
    return { ok: response.ok, status: response.status, body: text }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}

export function countStates(sessions) {
  const counts = { running: 0, done: 0, error: 0, idle: 0, total: sessions.length }
  for (const session of sessions) {
    if (counts[session.state] !== undefined) counts[session.state] += 1
  }
  return counts
}

/** 推送完整看板。sessions 来自 shared/board 的 buildSnapshot。 */
export async function pushBoard(config, { source, sessions, timeoutMs } = {}) {
  const counts = countStates(sessions ?? [])
  return request(
    config,
    '/api/v1/sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'session-board', source, sessions: sessions ?? [], counts }),
    },
    timeoutMs,
  )
}

/** presence 心跳：只刷新来源的 last_seen，不改动看板内容。 */
export async function pushPresence(config, { source, timeoutMs } = {}) {
  return request(
    config,
    '/api/v1/sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, presence: true }),
    },
    timeoutMs,
  )
}

export async function probeHealth(config, { timeoutMs, fetchImpl } = {}) {
  const result = await request(config, '/api/v1/health', {}, timeoutMs, fetchImpl)
  if (!result.ok) return result
  try {
    return { ...result, json: JSON.parse(result.body) }
  } catch {
    return { ...result, json: null }
  }
}

/**
 * 解析健康响应中的新版能力字段。
 *
 * 只有 apiVersion=2 且字段齐全才算受支持。旧固件缺字段、字段为空、或
 * apiVersion 未知都归为 firmware-unsupported——不能当成“无 token/开放”。
 */
export function parseHealth(json) {
  if (!json || typeof json !== 'object') {
    return { ok: false, kind: 'invalid-response', device: '' }
  }
  const device = typeof json.device === 'string' ? json.device : ''
  if (device !== DEVICE_NAME) {
    return { ok: false, kind: 'not-a-passport', device }
  }
  const apiVersion = Number(json.apiVersion)
  if (!Number.isFinite(apiVersion)) {
    return { ok: false, kind: 'firmware-unsupported', device, firmware: json.firmware || '', reason: 'missing apiVersion' }
  }
  if (apiVersion !== SUPPORTED_API_VERSION) {
    return {
      ok: false,
      kind: 'firmware-unsupported',
      device,
      firmware: json.firmware || '',
      apiVersion,
      reason: `unsupported apiVersion ${json.apiVersion}`,
    }
  }
  if (typeof json.deviceId !== 'string' || !json.deviceId.trim()) {
    return { ok: false, kind: 'firmware-unsupported', device, firmware: json.firmware || '', apiVersion, reason: 'missing deviceId' }
  }
  if (json.tokenState !== 'none' && json.tokenState !== 'set' && json.tokenState !== 'error') {
    return { ok: false, kind: 'firmware-unsupported', device, firmware: json.firmware || '', apiVersion, reason: 'missing tokenState' }
  }
  if (typeof json.tokenRequired !== 'boolean') {
    return { ok: false, kind: 'firmware-unsupported', device, firmware: json.firmware || '', apiVersion, reason: 'missing tokenRequired' }
  }
  return {
    ok: true,
    kind: 'ok',
    device,
    apiVersion,
    deviceId: json.deviceId,
    tokenState: json.tokenState,
    tokenRequired: json.tokenRequired,
    firmware: typeof json.firmware === 'string' ? json.firmware : '',
  }
}

/**
 * 只读鉴权检查：GET /api/v1/auth。
 *
 * 返回值里的 kind 是稳定分类：
 *   ok / unauthorized / storage-error / unsupported / http-error / unreachable
 * 只有 unauthorized 才是 token 错误；404/405/501、503 和超时都不能归为 token 错误。
 */
export async function checkAuth(config, { timeoutMs, fetchImpl } = {}) {
  const result = await request(config, AUTH_PATH, { method: 'GET' }, timeoutMs, fetchImpl)
  if (!result.ok && !result.status) {
    return { ok: false, kind: 'unreachable', error: result.error || 'request failed' }
  }
  if (result.status === 200) return { ok: true, kind: 'ok', status: 200 }
  if (result.status === 401) return { ok: false, kind: 'unauthorized', status: 401 }
  if (result.status === 503) return { ok: false, kind: 'storage-error', status: 503 }
  if (result.status === 404 || result.status === 405 || result.status === 501) {
    return { ok: false, kind: 'unsupported', status: result.status }
  }
  return { ok: false, kind: 'http-error', status: result.status, error: result.error || result.body?.slice?.(0, 200) }
}

/**
 * 发送测试通知。只调用一次，不重试；202 表示已入队，503 表示队列满/暂时无法入队。
 * 兼容旧固件：旧版 /notify 返回 200 也视为成功入队。
 */
export async function sendTestNotification(config, {
  title = 'AI Passport',
  summary = 'Pairing succeeded.',
  status = 'success',
  timeoutMs = 3000,
  fetchImpl,
} = {}) {
  const payload = {
    v: 1,
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    event: 'agent.task.completed',
    status: ['success', 'error', 'info'].includes(status) ? status : 'success',
    title: String(title),
    summary: String(summary),
    completed_at: new Date().toISOString(),
  }
  const result = await request(
    config,
    NOTIFY_PATH,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    timeoutMs,
    fetchImpl,
  )
  if (!result.status) {
    return { attempted: true, accepted: false, kind: 'unreachable', error: result.error || 'request failed' }
  }
  if (result.status === 200 || result.status === 202) {
    return { attempted: true, accepted: true, kind: 'queued', status: result.status }
  }
  if (result.status === 503) {
    return { attempted: true, accepted: false, kind: 'queue-full', status: 503 }
  }
  if (result.status === 401) {
    return { attempted: true, accepted: false, kind: 'unauthorized', status: 401 }
  }
  return { attempted: true, accepted: false, kind: 'http-error', status: result.status }
}

/**
 * 心跳复用器：内容没变化时只发 presence，省掉整块看板。
 *
 * 两个必须保留完整推送的时刻：
 * - 内容真的变了；
 * - 距上次完整推送超过 fullResendMs（设备可能重启过，内存里的看板是空的，
 *   只发 presence 会让屏幕一直空着）。
 * 完整推送失败时不刷新「上次完整推送」时间，下一拍会重试。
 */
export function createBoardPusher({ source, fullResendMs = 60_000, timeoutMs } = {}) {
  let lastSerialized = ''
  let lastFullAt = 0
  let lastDeviceKey = ''
  return async function push(config, sessions) {
    if (!config) return { skipped: true }
    const list = sessions ?? []
    const deviceKey = `${config.deviceId ?? ''}\u0000${config.deviceUrl ?? ''}`
    if (deviceKey !== lastDeviceKey) {
      // 切换到另一台设备时不能沿用旧的“内容没变”缓存，否则新设备最多 60 秒
      // 只有 presence、没有完整看板。
      lastDeviceKey = deviceKey
      lastSerialized = ''
      lastFullAt = 0
    }
    const serialized = JSON.stringify(list)
    const now = Date.now()
    const full = serialized !== lastSerialized || now - lastFullAt >= fullResendMs
    const result = full
      ? await pushBoard(config, { source, sessions: list, timeoutMs })
      : await pushPresence(config, { source, timeoutMs })
    if (full && result.ok) {
      lastSerialized = serialized
      lastFullAt = now
    }
    return result
  }
}
