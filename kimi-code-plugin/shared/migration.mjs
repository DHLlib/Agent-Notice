// packages/shared/src/migration.mjs
//
// 旧宿主私有配置 → 共享设备配置的机器级迁移协调器（design 4.4）。
//
// 原则：
// - 只有这里（或 setup-server 的显式确认）能把旧配置导入共享文件；宿主只负责
//   上报它自己才能读到的旧数据（如 DSH credentials）。
// - 迁移状态记录在 ~/.ai-passport/migration.json，旧文件永不删除，保留回滚。
// - 尽可能通过 health / 只读 auth 取得并验证 deviceId；URL-only 是弱身份，
//   不把 token 自动绑定到未确认设备。
// - 已确认的 active 设备与非空 token 不会被覆盖；冲突交给用户。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeDeviceUrl, probeHealth, parseHealth, checkAuth } from './protocol.mjs'
import {
  MIGRATION_VERSION,
  normalizeDeviceId,
  readRegistry,
  resolveSharedPaths,
  validateToken,
  withRegistryLock,
  writeFileAtomicSync,
  ensurePrivateDir,
} from './registry.mjs'

export const MIGRATION_RETRY_MS = 5 * 60 * 1000

const URL_KEYS = ['deviceUrl', 'device_url', 'baseUrl', 'url', 'device']
const TOKEN_KEYS = ['token', 'deviceToken', 'accessToken']

function pick(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function readJsonFile(file) {
  try {
    return { ok: true, json: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, missing: true }
    return { ok: false, error: error?.message || String(error) }
  }
}

/** 旧版宿主配置的路径清单（含各宿主支持的环境变量覆盖）。 */
export function legacySources({ env = process.env, platform = process.platform } = {}) {
  const home = os.homedir()
  const join = (...parts) => path.join(...parts)
  const list = []
  const add = (host, source, file) => {
    if (!file) return
    const resolved = path.resolve(file)
    if (!list.some((entry) => entry.file === resolved)) list.push({ host, source, file: resolved })
  }

  if (env.AGENT_NOTICE_HOME) add('legacy', 'agent-notice-home', join(env.AGENT_NOTICE_HOME, 'config.json'))

  const kimiHome = env.KIMI_CODE_HOME || join(home, '.kimi-code')
  add('kimi', 'kimi-code-config', join(kimiHome, 'agent-notice', 'config.json'))

  const claudeHome = env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  if (env.CLAUDE_PLUGIN_DATA) add('claude', 'claude-plugin-data', join(env.CLAUDE_PLUGIN_DATA, 'config.json'))
  add('claude', 'claude-config', join(claudeHome, 'plugins', 'data', 'agent-notice', 'config.json'))

  const codexHome = env.CODEX_HOME || join(home, '.codex')
  add('codex', 'codex-config', join(codexHome, 'agent-notice', 'config.json'))

  const openclawHome = env.OPENCLAW_HOME || join(home, '.openclaw')
  add('openclaw', 'openclaw-config', join(openclawHome, 'agent-notice.json'))

  // Hermes 实际数据根：HERMES_HOME；Windows 默认 %LOCALAPPDATA%\hermes，POSIX ~/.hermes。
  const hermesRoot = env.HERMES_HOME ||
    (platform === 'win32'
      ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'hermes')
      : join(home, '.hermes'))
  add('hermes', 'hermes-config', join(hermesRoot, 'agent-notice.json'))
  // 旧版在原生 Windows 上也写到 ~/.hermes/agent-notice.json，需要补扫。
  add('hermes', 'hermes-legacy-home-config', join(home, '.hermes', 'agent-notice.json'))
  return list
}

/** 读取所有可读的旧配置文件；只提取 URL/token，不猜 deviceId。 */
export function readLegacyFiles({ env = process.env, platform = process.platform } = {}) {
  const entries = []
  for (const source of legacySources({ env, platform })) {
    const result = readJsonFile(source.file)
    if (!result.ok) continue
    const raw = result.json
    const url = pick(raw, URL_KEYS)
    if (!url) continue
    let deviceUrl
    try {
      deviceUrl = normalizeDeviceUrl(url)
    } catch {
      continue
    }
    const token = pick(raw, TOKEN_KEYS)
    const tokenCheck = validateToken(token)
    entries.push({
      host: source.host,
      source: source.source,
      filePath: source.file,
      deviceUrl,
      token: tokenCheck.ok ? token : '',
      invalidToken: tokenCheck.ok ? undefined : tokenCheck.error,
      deviceId: raw?.deviceId ? normalizeDeviceId(raw.deviceId) : null,
    })
  }
  return entries
}

function entryId(entry) {
  return crypto
    .createHash('sha256')
    .update([entry.host, entry.source, entry.filePath || '', entry.deviceUrl, entry.token || ''].join('\u0000'))
    .digest('hex')
    .slice(0, 24)
}

export function migrationPath(paths = resolveSharedPaths()) {
  return paths.migrationFile
}

/** 当前宿主是否已经上报过一次旧配置（用于 hook 里避免每次事件都探测）。 */
export function hostMigrationReported(host, paths = resolveSharedPaths()) {
  const read = readMigration(paths)
  if (read.status !== 'ok') return false
  return Boolean(read.state.hosts?.[host]?.reportedAt)
}

export function readMigration(paths = resolveSharedPaths()) {
  const file = migrationPath(paths)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing', state: { version: MIGRATION_VERSION, open: true, hosts: {}, entries: [], pendingAdapters: ['dsh'], updatedAt: null }, path: file }
    }
    return { status: 'io-error', error: error?.message || String(error), path: file }
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || parsed.version !== MIGRATION_VERSION) {
      return { status: 'corrupt', error: 'unsupported migration state version', path: file }
    }
    if (!parsed.hosts || typeof parsed.hosts !== 'object' || !Array.isArray(parsed.entries)) {
      return { status: 'corrupt', error: 'invalid migration state', path: file }
    }
    return { status: 'ok', state: parsed, path: file }
  } catch (error) {
    return { status: 'corrupt', error: error?.message || String(error), path: file }
  }
}

function writeMigration(state, paths) {
  ensurePrivateDir(path.dirname(migrationPath(paths)))
  const next = { ...state, version: MIGRATION_VERSION, updatedAt: new Date().toISOString() }
  writeFileAtomicSync(migrationPath(paths), `${JSON.stringify(next, null, 2)}\n`, 0o600)
  return next
}

function emptyMigration() {
  return { version: MIGRATION_VERSION, open: true, hosts: {}, entries: [], pendingAdapters: ['dsh'], updatedAt: null }
}

function isCandidateStatus(status) {
  return ['weak', 'unreachable', 'conflict', 'token-required', 'unsupported-firmware', 'device-open', 'token-error', 'invalid'].includes(status)
}

/**
 * 探测旧条目的真实身份并尽量验证 token。只做只读 health/auth，不写设备。
 */
async function evaluateLegacyEntry(entry, { fetchImpl, timeoutMs = 1200 } = {}) {
  if (entry.invalidToken) return { status: 'invalid', reason: entry.invalidToken }
  const health = await probeHealth({ deviceUrl: entry.deviceUrl, token: '' }, { timeoutMs, fetchImpl })
  if (!health.status) {
    return { status: 'unreachable', reason: health.error || 'unreachable' }
  }
  if (!health.ok) {
    return { status: 'unreachable', reason: `health HTTP ${health.status}` }
  }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) {
    return {
      status: parsed.kind === 'firmware-unsupported' ? 'unsupported-firmware' : 'weak',
      reason: parsed.kind === 'firmware-unsupported' ? (parsed.reason || 'firmware unsupported') : 'not a supported AI Passport',
    }
  }
  const deviceId = normalizeDeviceId(parsed.deviceId)
  if (!deviceId) return { status: 'weak', reason: 'invalid deviceId from firmware' }
  if (entry.deviceId && entry.deviceId !== deviceId) {
    return { status: 'conflict', deviceId, reason: 'deviceId mismatch with legacy record' }
  }
  const authBase = { deviceUrl: entry.deviceUrl, token: entry.token || '' }
  if (parsed.tokenState === 'error') {
    return { status: 'token-error', deviceId, tokenRequired: parsed.tokenRequired, tokenState: parsed.tokenState, reason: 'device token storage error' }
  }
  if (!entry.token) {
    if (parsed.tokenRequired) {
      return { status: 'token-required', deviceId, tokenRequired: true, tokenState: parsed.tokenState, firmware: parsed.firmware, reason: 'device requires a token' }
    }
    return { status: 'eligible', deviceId, tokenRequired: false, tokenState: parsed.tokenState, firmware: parsed.firmware }
  }
  if (!parsed.tokenRequired) {
    return { status: 'device-open', deviceId, tokenRequired: false, tokenState: parsed.tokenState, firmware: parsed.firmware, reason: 'device is open but legacy config has a token' }
  }
  const auth = await checkAuth(authBase, { timeoutMs, fetchImpl })
  if (auth.kind === 'ok') {
    return { status: 'eligible', deviceId, tokenRequired: true, tokenState: parsed.tokenState, firmware: parsed.firmware, tokenVerified: true }
  }
  if (auth.kind === 'unauthorized') {
    return { status: 'conflict', deviceId, tokenRequired: true, tokenState: parsed.tokenState, firmware: parsed.firmware, reason: 'token rejected by device' }
  }
  if (auth.kind === 'unsupported') {
    return { status: 'unsupported-firmware', deviceId, reason: 'auth endpoint unsupported' }
  }
  if (auth.kind === 'storage-error') {
    return { status: 'token-error', deviceId, reason: 'device token storage error' }
  }
  return { status: 'unreachable', deviceId, reason: auth.error || auth.kind }
}

/**
 * 尝试把一条已确认身份与鉴权的迁移条目写进共享配置。
 * 不覆盖已有的非空 token；activeDeviceId 为空时由调用方在最后统一决定。
 */
function applyEligible(draft, entry, evaluation) {
  const deviceId = evaluation.deviceId
  if (!deviceId) return 'unreachable'
  const existing = draft.devices[deviceId]
  if (existing) {
    if (existing.token && entry.token && existing.token !== entry.token) {
      return 'conflict'
    }
    if (!existing.token && entry.token) {
      existing.token = entry.token
    }
    existing.deviceUrl = entry.deviceUrl
    if (evaluation.firmware) existing.firmware = evaluation.firmware
    existing.lastSeenAt = new Date().toISOString()
    return 'applied'
  }
  const token = evaluation.tokenVerified || evaluation.tokenRequired === false ? entry.token : ''
  draft.devices[deviceId] = {
    deviceUrl: entry.deviceUrl,
    token,
    ...(evaluation.firmware ? { firmware: evaluation.firmware } : {}),
    lastSeenAt: new Date().toISOString(),
  }
  return 'applied'
}

function finalizeActive(draft, beforeActive) {
  // 只有原本没有 active 时才自动选择；且必须唯一。
  if (beforeActive) return
  const ids = Object.keys(draft.devices)
  if (ids.length === 1) draft.activeDeviceId = ids[0]
}

/**
 * 执行迁移：扫描所有旧文件 + 调用方上报的条目，在机器级锁内完成。
 */
export async function runMigration({
  host = 'unknown',
  entries = [],
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 1200,
  retry = false,
  now = Date.now(),
} = {}) {
  const allEntries = [...readLegacyFiles({ env, platform: process.platform }), ...entries]
    .filter((entry) => entry && entry.deviceUrl)
    .map((entry) => {
      const normalized = {
        host: entry.host || host,
        source: entry.source || 'adapter',
        filePath: entry.filePath || '',
        deviceUrl: entry.deviceUrl,
        token: typeof entry.token === 'string' ? entry.token : '',
        deviceId: entry.deviceId ? normalizeDeviceId(entry.deviceId) : null,
      }
      const tokenCheck = validateToken(normalized.token)
      if (!tokenCheck.ok) {
        normalized.token = ''
        normalized.invalidToken = tokenCheck.error
      }
      return { ...normalized, id: entryId(normalized) }
    })

  return withRegistryLock(async () => {
    const registryBefore = readRegistry(paths.configFile)
    if (registryBefore.status === 'corrupt' || registryBefore.status === 'unsupported-version' || registryBefore.status === 'io-error') {
      return { status: registryBefore.status, error: registryBefore.error, applied: [], candidates: 0 }
    }
    const migrationRead = readMigration(paths)
    const state = migrationRead.status === 'ok' ? migrationRead.state : emptyMigration()
    if (migrationRead.status === 'io-error' || migrationRead.status === 'corrupt') {
      return { status: migrationRead.status, error: migrationRead.error, applied: [], candidates: 0 }
    }
    // DSH credentials can only be reported by the DSH adapter after DSH itself starts.
    // Keep this visible in state/UI instead of pretending migration is complete.
    if (!Array.isArray(state.pendingAdapters)) state.pendingAdapters = ['dsh']
    if (host === 'dsh' || state.hosts?.dsh?.reportedAt) {
      state.pendingAdapters = state.pendingAdapters.filter((adapter) => adapter !== 'dsh')
    }
    const byId = new Map(state.entries.map((entry) => [entry.id, entry]))
    const beforeActive = registryBefore.status === 'ok' ? registryBefore.config.activeDeviceId : ''
    const draftRegistry = registryBefore.status === 'ok'
      ? JSON.parse(JSON.stringify(registryBefore.config))
      : { version: 1, activeDeviceId: '', devices: {}, updatedAt: null }
    const appliedNow = []

    const probeCache = new Map()
    const evaluate = async (entry) => {
      const key = `${entry.deviceUrl}\u0000${entry.token || ''}\u0000${entry.filePath || ''}\u0000${entry.deviceId || ''}`
      if (!probeCache.has(key)) probeCache.set(key, evaluateLegacyEntry(entry, { fetchImpl, timeoutMs }))
      return probeCache.get(key)
    }

    for (const entry of allEntries) {
      const existing = byId.get(entry.id)
      if (existing) {
        if (existing.status === 'applied' || existing.status === 'ignored') continue
        if (!retry && existing.status === 'unreachable' && now - Date.parse(existing.updatedAt || 0) < MIGRATION_RETRY_MS) {
          continue
        }
      }
      const evaluation = await evaluate(entry)
      const record = {
        id: entry.id,
        host: entry.host,
        source: entry.source,
        filePath: entry.filePath,
        deviceUrl: entry.deviceUrl,
        deviceId: evaluation.deviceId || entry.deviceId || null,
        token: entry.token || '',
        tokenPresent: Boolean(entry.token),
        weak: !evaluation.deviceId,
        status: evaluation.status,
        reason: evaluation.reason || '',
        tokenVerified: Boolean(evaluation.tokenVerified),
        firmware: evaluation.firmware || '',
        firstSeenAt: existing?.firstSeenAt || new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
      }
      if (evaluation.status === 'eligible') {
        const applied = applyEligible(draftRegistry, entry, evaluation)
        record.status = applied
        record.reason = applied === 'conflict' ? 'shared config already has a different token for this device' : ''
        if (applied === 'applied') appliedNow.push(entry.id)
      }
      byId.set(entry.id, record)
    }

    if (appliedNow.length > 0 || (registryBefore.status === 'missing' && Object.keys(draftRegistry.devices).length > 0) ||
        (registryBefore.status === 'ok' && !beforeActive)) {
      finalizeActive(draftRegistry, beforeActive)
    }

    const previousDevices = registryBefore.status === 'ok' ? registryBefore.config.devices : {}
    const registryChanged = JSON.stringify(draftRegistry.devices) !== JSON.stringify(previousDevices) ||
      draftRegistry.activeDeviceId !== beforeActive
    if (registryChanged) {
      draftRegistry.updatedAt = new Date().toISOString()
      ensurePrivateDir(path.dirname(paths.configFile))
      writeFileAtomicSync(paths.configFile, `${JSON.stringify(draftRegistry, null, 2)}\n`, 0o600)
    }

    const hostRecord = state.hosts[host] && typeof state.hosts[host] === 'object' ? state.hosts[host] : {}
    state.hosts[host] = {
      ...hostRecord,
      reportedAt: new Date(now).toISOString(),
      sources: [...new Set([...(hostRecord.sources || []), ...allEntries.filter((entry) => entry.host === host).map((entry) => entry.source)])],
    }
    state.entries = [...byId.values()].sort((left, right) => left.id.localeCompare(right.id))
    const candidates = state.entries.filter((entry) => isCandidateStatus(entry.status)).length
    writeMigration(state, paths)
    return {
      status: 'ok',
      applied: appliedNow,
      candidates,
      activeDeviceId: draftRegistry.activeDeviceId,
      registryChanged,
    }
  }, { paths, leaseMs: 60_000, timeoutMs: 8_000 })
}

/** 给页面用的迁移摘要：不包含 token。 */
export function migrationSummary(paths = resolveSharedPaths()) {
  const read = readMigration(paths)
  if (read.status === 'missing') {
    return { status: 'missing', open: true, hosts: {}, candidates: [], entries: [], pendingAdapters: ['dsh'] }
  }
  if (read.status !== 'ok') return { status: read.status, error: read.error, open: true, hosts: {}, candidates: [], entries: [], pendingAdapters: ['dsh'] }
  const pendingAdapters = Array.isArray(read.state.pendingAdapters)
    ? [...read.state.pendingAdapters]
    : (read.state.hosts?.dsh?.reportedAt ? [] : ['dsh'])
  const entries = read.state.entries.map((entry) => ({
    id: entry.id,
    host: entry.host,
    source: entry.source,
    deviceUrl: entry.deviceUrl,
    deviceId: entry.deviceId || null,
    weak: Boolean(entry.weak),
    status: entry.status,
    reason: entry.reason || '',
    tokenPresent: Boolean(entry.tokenPresent),
    tokenVerified: Boolean(entry.tokenVerified),
    updatedAt: entry.updatedAt || '',
  }))
  return {
    status: 'ok',
    open: read.state.open !== false,
    hosts: read.state.hosts,
    candidates: entries.filter((entry) => isCandidateStatus(entry.status)),
    entries,
    pendingAdapters,
  }
}

/**
 * 用户在 setup 页面对一条旧配置候选点“确认使用”。重新探测并用存储的旧 token
 * 验证后写入共享配置。不会覆盖已确认的非空 token，也不会自动接管 active。
 */
export async function confirmMigrationCandidate(id, {
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 1500,
} = {}) {
  return withRegistryLock(async () => {
    const migrationRead = readMigration(paths)
    if (migrationRead.status !== 'ok') {
      const error = new Error('migration state is not readable')
      error.code = 'MIGRATION_UNREADABLE'
      throw error
    }
    const state = migrationRead.state
    const entry = state.entries.find((item) => item.id === id)
    if (!entry) {
      const error = new Error('migration candidate not found')
      error.code = 'MIGRATION_NOT_FOUND'
      throw error
    }
    if (entry.status === 'applied') return { status: 'applied', deviceId: entry.deviceId }
    const registryRead = readRegistry(paths.configFile)
    if (registryRead.status === 'corrupt' || registryRead.status === 'unsupported-version' || registryRead.status === 'io-error') {
      const error = new Error(`shared device config is ${registryRead.status}`)
      error.code = 'CONFIG_' + registryRead.status.toUpperCase().replace(/-/g, '_')
      throw error
    }
    const draft = registryRead.status === 'ok'
      ? JSON.parse(JSON.stringify(registryRead.config))
      : { version: 1, activeDeviceId: '', devices: {}, updatedAt: null }
    const beforeActive = draft.activeDeviceId
    const evaluation = await evaluateLegacyEntry(entry, { fetchImpl, timeoutMs })
    if (evaluation.status === 'device-open') {
      entry.status = 'device-open'
      entry.reason = evaluation.reason || 'device is open; confirm via USB instead'
      entry.updatedAt = new Date().toISOString()
      writeMigration(state, paths)
      return { status: 'device-open', deviceId: evaluation.deviceId, reason: entry.reason }
    }
    if (evaluation.status !== 'eligible') {
      entry.status = evaluation.status
      entry.reason = evaluation.reason || ''
      entry.deviceId = evaluation.deviceId || entry.deviceId
      entry.updatedAt = new Date().toISOString()
      writeMigration(state, paths)
      return { status: evaluation.status, reason: entry.reason }
    }
    const existing = draft.devices[evaluation.deviceId]
    if (existing && existing.token && entry.token && existing.token !== entry.token) {
      entry.status = 'conflict'
      entry.reason = 'shared config already has a different token for this device'
      entry.updatedAt = new Date().toISOString()
      writeMigration(state, paths)
      return { status: 'conflict', reason: entry.reason }
    }
    const applied = applyEligible(draft, entry, evaluation)
    if (applied !== 'applied') {
      entry.status = applied
      entry.updatedAt = new Date().toISOString()
      writeMigration(state, paths)
      return { status: applied }
    }
    finalizeActive(draft, beforeActive)
    draft.updatedAt = new Date().toISOString()
    ensurePrivateDir(path.dirname(paths.configFile))
    writeFileAtomicSync(paths.configFile, `${JSON.stringify(draft, null, 2)}\n`, 0o600)
    entry.status = 'applied'
    entry.deviceId = evaluation.deviceId
    entry.weak = false
    entry.tokenVerified = Boolean(evaluation.tokenVerified)
    entry.updatedAt = new Date().toISOString()
    writeMigration(state, paths)
    return { status: 'applied', deviceId: evaluation.deviceId, activeDeviceId: draft.activeDeviceId }
  }, { paths, leaseMs: 30_000, timeoutMs: 8_000 })
}

/** 删除/取消一条迁移候选（用户选择忽略旧配置时不删除旧文件）。 */
export async function dismissMigrationCandidate(id, { paths = resolveSharedPaths(), env = process.env } = {}) {
  return withRegistryLock(async () => {
    const read = readMigration(paths)
    if (read.status !== 'ok') return false
    const state = read.state
    const entry = state.entries.find((item) => item.id === id)
    if (!entry) return false
    entry.status = 'ignored'
    entry.updatedAt = new Date().toISOString()
    writeMigration(state, paths)
    return true
  }, { paths })
}
