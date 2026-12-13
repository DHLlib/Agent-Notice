// packages/shared/src/protocol.mjs
//
// 与设备通信的唯一实现。设备侧接口见 firmware/docs 与 openclaw-plugin/README：
//   GET  /api/v1/health      探活
//   POST /api/v1/sessions    会话看板（完整快照或 presence 心跳）
// 鉴权头 X-Passport-Token 只在设备设了令牌时才发。

export const DEVICE_TIMEOUT_MS = 2000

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

async function request(config, path, init = {}, timeoutMs = DEVICE_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${config.deviceUrl}${path}`, {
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

export async function probeHealth(config, { timeoutMs } = {}) {
  const result = await request(config, '/api/v1/health', {}, timeoutMs)
  if (!result.ok) return result
  try {
    return { ...result, json: JSON.parse(result.body) }
  } catch {
    return { ...result, json: null }
  }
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
  return async function push(config, sessions) {
    if (!config) return { skipped: true }
    const list = sessions ?? []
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
