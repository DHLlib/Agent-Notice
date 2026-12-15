// packages/shared/src/pairing.mjs
//
// 配对内核（JS 侧）。所有宿主与 setup-server 共用：
// - 活动设备探测与状态机（design 第 8 节）
// - 全量局域网候选扫描（仅用户触发）
// - 服务端鉴权/代配对、测试通知（一次、不自动重试）
// - COM 配网事务的 intent/complete（pending 保护）
import { scanDevices } from './discovery.mjs'
import {
  checkAuth,
  normalizeDeviceUrl,
  parseHealth,
  probeHealth,
  sendTestNotification,
} from './protocol.mjs'
import {
  buildPendingRecord,
  createPending,
  commitPending,
  deviceEntry,
  getActiveDevice,
  listPendingSync,
  normalizeDeviceId,
  readPendingFile,
  readRegistry,
  resolveSharedPaths,
  updatePending,
  validateToken,
  validateRegistry,
  withRegistryLock,
  pendingFilePath,
  removePendingSync,
  generateToken,
  writeFileAtomicSync,
} from './registry.mjs'
import { loadActiveDeviceConfig } from './host-config.mjs'
import { migrationSummary } from './migration.mjs'
import { clearDeviceIssue } from './issues.mjs'

export const PAIRING_STATES = {
  unconfigured: 'unconfigured',
  resolving: 'resolving',
  deviceOffline: 'device-offline',
  authOk: 'auth-ok',
  tokenRequired: 'token-required',
  tokenInvalid: 'token-invalid',
  deviceOpen: 'device-open',
  ambiguous: 'ambiguous',
  configCorrupt: 'config-corrupt',
  tokenStorageError: 'token-storage-error',
  firmwareUnsupported: 'firmware-unsupported',
  pending: 'pending',
  migration: 'migration',
}
export const PAIRING_STATE_NAMES = Object.values(PAIRING_STATES)

export function isPrivateIpv4(value) {
  const text = String(value ?? '').trim()
  const parts = text.split('.')
  if (parts.length !== 4) return false
  const octets = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    const number = Number(part)
    if (number > 255) return false
    octets.push(number)
  }
  if (octets[0] === 10) return true
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true
  if (octets[0] === 192 && octets[1] === 168) return true
  return false
}

/** 校验 provisioning 会话提交的 IP 只能是私网 IPv4，端口固定 8080。 */
export function provisioningDeviceUrl(ip) {
  const text = String(ip ?? '').trim()
  if (!isPrivateIpv4(text)) {
    const error = new Error('provisioning IP must be a private IPv4 address')
    error.code = 'INVALID_IP'
    throw error
  }
  return normalizeDeviceUrl(`http://${text}:8080`)
}

function stateResult(state, extra = {}) {
  return { state, ...extra }
}

function publicPending(pending, paths) {
  if (!pending) return null
  return {
    txId: pending.txId,
    deviceId: pending.deviceId,
    operation: pending.operation,
    tokenAction: pending.tokenAction || '',
    phase: pending.phase,
    deviceUrl: pending.deviceUrl || '',
    updatedAt: pending.updatedAt,
    leaseUntil: pending.leaseUntil,
    hasPendingToken: Boolean(pending.token),
  }
}

/**
 * 探测共享配置里的活动设备（或环境变量覆盖）并给出状态机状态。
 * 只读：不修改配置、不生成/清除设备 token。
 */
export async function evaluateActiveDevice({
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 2000,
} = {}) {
  const registry = readRegistry(paths.configFile)
  if (registry.status === 'corrupt' || registry.status === 'unsupported-version' || registry.status === 'io-error') {
    return stateResult(PAIRING_STATES.configCorrupt, {
      status: registry.status,
      error: registry.error || '',
      configPath: paths.configFile,
    })
  }

  const effective = loadActiveDeviceConfig({ env, paths })
  if (!effective) {
    if (env.AGENT_NOTICE_DEVICE_URL || env.AGENT_NOTICE_TOKEN) {
      return stateResult(PAIRING_STATES.unconfigured, {
        reason: 'environment override is incomplete',
        configPath: paths.configFile,
      })
    }
    const migration = migrationSummary(paths)
    if (migration.candidates.length > 0) {
      return stateResult(PAIRING_STATES.migration, {
        migrationCandidates: migration.candidates.length,
        configPath: paths.configFile,
      })
    }
    if (registry.status === 'ok' && Object.keys(registry.config.devices).length > 0) {
      return stateResult(PAIRING_STATES.ambiguous, {
        count: Object.keys(registry.config.devices).length,
        reason: 'devices exist but no active device is selected',
        configPath: paths.configFile,
      })
    }
    return stateResult(PAIRING_STATES.unconfigured, { configPath: paths.configFile })
  }

  // 环境变量覆盖时没有设备身份，跳过 pending/配置检查。
  if (!effective.override) {
    const pending = listPendingSync(paths).entries.find(
      (entry) => entry.deviceId === effective.deviceId && entry.phase !== 'committed' && entry.phase !== 'ignored',
    )
    if (pending) {
      return stateResult(PAIRING_STATES.pending, {
        deviceId: effective.deviceId,
        pending: publicPending(pending, paths),
        configPath: paths.configFile,
      })
    }
  }

  const baseInfo = {
    deviceId: effective.deviceId || '',
    deviceUrl: effective.deviceUrl,
    hasToken: Boolean(effective.token),
    configPath: paths.configFile,
    override: Boolean(effective.override),
  }
  const health = await probeHealth({ deviceUrl: effective.deviceUrl, token: '' }, { timeoutMs, fetchImpl })
  if (!health.status) {
    return stateResult(PAIRING_STATES.deviceOffline, { ...baseInfo, reason: health.error || 'unreachable' })
  }
  if (!health.ok) {
    return stateResult(PAIRING_STATES.deviceOffline, { ...baseInfo, reason: `health HTTP ${health.status}` })
  }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) {
    return stateResult(
      parsed.kind === 'firmware-unsupported' ? PAIRING_STATES.firmwareUnsupported : PAIRING_STATES.ambiguous,
      { ...baseInfo, reason: parsed.reason || parsed.kind, firmware: parsed.firmware || '' },
    )
  }
  const deviceId = normalizeDeviceId(parsed.deviceId)
  if (!deviceId) {
    return stateResult(PAIRING_STATES.firmwareUnsupported, { ...baseInfo, reason: 'invalid deviceId', firmware: parsed.firmware })
  }
  const info = {
    ...baseInfo,
    deviceId,
    firmware: parsed.firmware,
    apiVersion: parsed.apiVersion,
    tokenState: parsed.tokenState,
    tokenRequired: parsed.tokenRequired,
  }
  if (!effective.override && effective.deviceId && effective.deviceId !== deviceId) {
    return stateResult(PAIRING_STATES.ambiguous, {
      ...info,
      reason: 'deviceId does not match the active saved device',
      observedDeviceId: deviceId,
    })
  }
  if (parsed.tokenState === 'error') {
    return stateResult(PAIRING_STATES.tokenStorageError, { ...info, reason: 'device token storage error' })
  }
  if (!parsed.tokenRequired) {
    if (effective.token) {
      return stateResult(PAIRING_STATES.deviceOpen, {
        ...info,
        reason: 'device is open but local config still has a token',
      })
    }
    return stateResult(PAIRING_STATES.authOk, info)
  }
  if (!effective.token) {
    return stateResult(PAIRING_STATES.tokenRequired, info)
  }
  const auth = await checkAuth({ deviceUrl: effective.deviceUrl, token: effective.token }, { timeoutMs, fetchImpl })
  if (auth.kind === 'ok') return stateResult(PAIRING_STATES.authOk, info)
  if (auth.kind === 'unauthorized') return stateResult(PAIRING_STATES.tokenInvalid, { ...info, reason: 'token rejected' })
  if (auth.kind === 'storage-error') return stateResult(PAIRING_STATES.tokenStorageError, info)
  if (auth.kind === 'unsupported') return stateResult(PAIRING_STATES.firmwareUnsupported, info)
  return stateResult(PAIRING_STATES.deviceOffline, { ...info, reason: auth.error || auth.kind })
}

/** 全量扫描局域网候选；排除虚拟/VPN 网卡，返回全部候选。 */
export async function scanLanDevices({
  interfaces,
  port = 8080,
  timeoutMs = 250,
  fetchImpl = globalThis.fetch,
  concurrency,
  onProgress,
} = {}) {
  const result = await scanDevices({ interfaces, port, timeoutMs, fetchImpl, concurrency, onProgress })
  const devices = result.devices.map((device) => {
    const parsed = device.health ? parseHealth(device.health) : { ok: false, kind: 'invalid-response' }
    const deviceId = parsed.ok ? normalizeDeviceId(parsed.deviceId) : null
    return {
      deviceId: deviceId || '',
      deviceUrl: device.url,
      ip: device.ip,
      firmware: device.firmware || '',
      apiVersion: parsed.apiVersion,
      tokenState: parsed.ok ? parsed.tokenState : 'unknown',
      tokenRequired: parsed.ok ? parsed.tokenRequired : null,
      supported: Boolean(parsed.ok && deviceId),
      reason: parsed.ok ? (deviceId ? '' : 'invalid deviceId') : (parsed.reason || parsed.kind || 'firmware unsupported'),
    }
  })
  return {
    devices,
    scanned: result.scanned,
    total: result.total,
    warnings: result.warnings,
    targets: result.targets,
  }
}

/**
 * 对一台已由服务端扫描得到的候选设备执行鉴权并写入共享配置。
 *
 * - 不调用 config.set/token.clear（网络流程对设备 token 只读）。
 * - 401 时绝不修改本地配置。
 * - 设备开放但本地有 token：必须显式 acceptOpen 才清空本地 token。
 * - 测试通知只在配对成功后发送一次，结果与配置提交分开报告。
 */
export async function pairDevice({
  deviceId,
  deviceUrl,
  token = '',
  makeActive = false,
  acceptOpen = false,
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 2000,
  testTitle = 'AI Passport',
  testSummary = 'Pairing succeeded.',
  sendTest = true,
} = {}) {
  const normalizedId = normalizeDeviceId(deviceId)
  if (!normalizedId) return { ok: false, state: PAIRING_STATES.ambiguous, error: 'invalid deviceId' }
  let url
  try {
    url = normalizeDeviceUrl(deviceUrl)
  } catch (error) {
    return { ok: false, state: PAIRING_STATES.ambiguous, error: error.message }
  }
  const tokenCheck = validateToken(token ?? '')
  if (!tokenCheck.ok) return { ok: false, state: PAIRING_STATES.tokenInvalid, error: tokenCheck.error }
  const suppliedToken = String(token ?? '').trim()

  const health = await probeHealth({ deviceUrl: url, token: '' }, { timeoutMs, fetchImpl })
  if (!health.status) {
    return { ok: false, state: PAIRING_STATES.deviceOffline, error: health.error || 'unreachable' }
  }
  if (!health.ok) {
    return { ok: false, state: PAIRING_STATES.deviceOffline, error: `health HTTP ${health.status}` }
  }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) {
    return {
      ok: false,
      state: parsed.kind === 'firmware-unsupported' ? PAIRING_STATES.firmwareUnsupported : PAIRING_STATES.ambiguous,
      error: parsed.reason || parsed.kind,
      firmware: parsed.firmware || '',
    }
  }
  const observedId = normalizeDeviceId(parsed.deviceId)
  if (!observedId || observedId !== normalizedId) {
    return { ok: false, state: PAIRING_STATES.ambiguous, error: 'deviceId does not match the selected device' }
  }
  const info = {
    deviceId: normalizedId,
    deviceUrl: url,
    firmware: parsed.firmware,
    apiVersion: parsed.apiVersion,
    tokenState: parsed.tokenState,
    tokenRequired: parsed.tokenRequired,
  }
  if (parsed.tokenState === 'error') {
    return { ok: false, state: PAIRING_STATES.tokenStorageError, ...info, error: 'device token storage error' }
  }

  const registryRead = readRegistry(paths.configFile)
  if (registryRead.status === 'corrupt' || registryRead.status === 'unsupported-version' || registryRead.status === 'io-error') {
    return { ok: false, state: PAIRING_STATES.configCorrupt, ...info, error: registryRead.error || registryRead.status }
  }
  const existingToken = registryRead.status === 'ok'
    ? (registryRead.config.devices[normalizedId]?.token ?? '')
    : ''

  let finalToken = ''
  if (!parsed.tokenRequired) {
    // 设备开放：本地仍保存 token 属于安全降级，必须用户显式接受才清空。
    if (existingToken && !acceptOpen) {
      return {
        ok: false,
        state: PAIRING_STATES.deviceOpen,
        ...info,
        hasLocalToken: true,
        error: 'device is open; explicit confirmation is required before clearing the saved token',
      }
    }
    finalToken = ''
  } else {
    // 设备要求 token：优先用显式输入；否则只对同一 deviceId 使用本地保存的 token。
    const candidate = suppliedToken || existingToken
    if (!candidate) {
      return { ok: false, state: PAIRING_STATES.tokenRequired, ...info, error: 'device requires a token' }
    }
    const auth = await checkAuth({ deviceUrl: url, token: candidate }, { timeoutMs, fetchImpl })
    if (auth.kind === 'unauthorized') {
      return {
        ok: false,
        state: PAIRING_STATES.tokenInvalid,
        ...info,
        usedLocalToken: !suppliedToken && Boolean(existingToken),
        error: 'token rejected by device',
      }
    }
    if (auth.kind === 'storage-error') {
      return { ok: false, state: PAIRING_STATES.tokenStorageError, ...info, error: 'device token storage error' }
    }
    if (auth.kind === 'unsupported') {
      return { ok: false, state: PAIRING_STATES.firmwareUnsupported, ...info, error: 'auth endpoint unsupported' }
    }
    if (auth.kind !== 'ok') {
      return { ok: false, state: PAIRING_STATES.deviceOffline, ...info, error: auth.error || auth.kind }
    }
    finalToken = candidate
  }

  let committed
  try {
    committed = await withRegistryLock(async () => {
      const current = readRegistry(paths.configFile)
      if (current.status === 'corrupt' || current.status === 'unsupported-version' || current.status === 'io-error') {
        const error = new Error(current.error || current.status)
        error.code = 'CONFIG_' + current.status.toUpperCase().replace(/-/g, '_')
        throw error
      }
      const draft = current.status === 'ok'
        ? JSON.parse(JSON.stringify(current.config))
        : { version: 1, activeDeviceId: '', devices: {}, updatedAt: null }
      const entry = deviceEntry(normalizedId, {
        deviceUrl: url,
        token: finalToken,
        firmware: parsed.firmware,
        lastSeenAt: new Date().toISOString(),
      })
      draft.devices[normalizedId] = entry.entry
      // 只有没有 active 或用户显式确认时才设置 active；不自动切换。
      if (makeActive || !draft.activeDeviceId) draft.activeDeviceId = normalizedId
      draft.updatedAt = new Date().toISOString()
      const validated = validateRegistry(draft)
      if (!validated.ok) throw new Error(validated.error)
      writeFileAtomicSync(paths.configFile, `${JSON.stringify(validated.config, null, 2)}\n`, 0o600)
      return { config: validated.config }
    }, { paths, leaseMs: 30_000, timeoutMs: 5_000 })
  } catch (error) {
    return {
      ok: false,
      state: PAIRING_STATES.configCorrupt,
      ...info,
      error: error?.message || String(error),
    }
  }

  let test = null
  await clearDeviceIssue({ deviceId: normalizedId, paths, env }).catch(() => {})
  if (sendTest) {
    const savedToken = finalToken
    // 设备开放且本地被清空时不能带旧 token；其余情况使用刚验证过的 token。
    test = await sendTestNotification(
      { deviceUrl: url, token: savedToken },
      { title: testTitle, summary: testSummary, fetchImpl },
    )
  }
  return {
    ok: true,
    state: PAIRING_STATES.authOk,
    ...info,
    deviceUrl: url,
    tokenRequired: parsed.tokenRequired,
    hasToken: Boolean(finalToken),
    activeDeviceId: committed.config.activeDeviceId,
    active: committed.config.activeDeviceId === normalizedId,
    usedLocalToken: parsed.tokenRequired && !suppliedToken && Boolean(existingToken),
    test,
  }
}

function summarizeTest(test) {
  if (!test) return null
  return {
    attempted: Boolean(test.attempted),
    accepted: Boolean(test.accepted),
    kind: test.kind || '',
    status: test.status,
  }
}

/**
 * 建立一次性 USB 配网会话（先持久化 pending 再让页面写设备）。
 * tokenAction: open | generate | keep | clear | regenerate
 */
export async function createProvisionIntent({
  deviceId,
  tokenAction,
  currentToken = '',
  ip = '',
  owner = 'setup-server',
  env = process.env,
  paths = resolveSharedPaths(env),
} = {}) {
  const normalizedId = normalizeDeviceId(deviceId)
  if (!normalizedId) return { ok: false, error: 'invalid deviceId', code: 'INVALID_DEVICE_ID' }
  if (!['open', 'generate', 'keep', 'clear', 'regenerate'].includes(tokenAction)) {
    return { ok: false, error: 'invalid token action', code: 'INVALID_TOKEN_ACTION' }
  }
  let deviceUrl = ''
  if (ip) {
    try {
      deviceUrl = provisioningDeviceUrl(ip)
    } catch (error) {
      return { ok: false, error: error.message, code: 'INVALID_IP' }
    }
  }
  let token = ''
  if (tokenAction === 'generate' || tokenAction === 'regenerate') {
    token = generateToken()
  } else if (tokenAction === 'keep') {
    const check = validateToken(String(currentToken || '').trim())
    if (!check.ok || !String(currentToken || '').trim()) {
      return { ok: false, error: 'keeping the existing token requires the current token value', code: 'TOKEN_REQUIRED' }
    }
    token = String(currentToken).trim()
  }
  let record
  try {
    record = buildPendingRecord({
      deviceId: normalizedId,
      operation: 'provision',
      tokenAction,
      token,
      deviceUrl,
      owner,
      leaseMs: 10 * 60 * 1000,
    })
    await createPending(record, { paths })
  } catch (error) {
    if (error?.code === 'PENDING_EXISTS') {
      return { ok: false, error: error.message, code: 'PENDING_EXISTS' }
    }
    return { ok: false, error: error?.message || String(error), code: 'INTENT_FAILED' }
  }
  return {
    ok: true,
    txId: record.txId,
    deviceId: normalizedId,
    tokenAction,
    // 仅生成/重新生成时把新 token 交给带会话能力的页面用于串口写入。
    token: tokenAction === 'generate' || tokenAction === 'regenerate' ? token : '',
    hasStoredToken: Boolean(token),
    expiresAt: record.leaseUntil,
  }
}

function evaluateProvisioningDevice(pending, parsed, auth) {
  const action = pending.tokenAction || 'open'
  if (parsed.tokenState === 'error') return { ok: false, state: PAIRING_STATES.tokenStorageError, error: 'device token storage error' }
  if (action === 'open' || action === 'clear') {
    if (parsed.tokenRequired || parsed.tokenState !== 'none') {
      return {
        ok: false,
        state: action === 'open' ? PAIRING_STATES.tokenRequired : PAIRING_STATES.tokenInvalid,
        error: action === 'open' ? 'device has a token but the open action was chosen' : 'device token was not cleared',
      }
    }
    return { ok: true }
  }
  if (!parsed.tokenRequired) {
    return { ok: false, state: PAIRING_STATES.deviceOpen, error: 'device is open; the token write was not applied' }
  }
  if (!pending.token) return { ok: false, state: PAIRING_STATES.tokenRequired, error: 'pending transaction has no token' }
  if (auth.kind === 'ok') return { ok: true }
  if (auth.kind === 'unauthorized') {
    return { ok: false, state: PAIRING_STATES.tokenInvalid, error: 'device rejected the token recorded in the pending transaction' }
  }
  if (auth.kind === 'storage-error') return { ok: false, state: PAIRING_STATES.tokenStorageError, error: 'device token storage error' }
  if (auth.kind === 'unsupported') return { ok: false, state: PAIRING_STATES.firmwareUnsupported, error: 'auth endpoint unsupported' }
  return { ok: false, state: PAIRING_STATES.deviceOffline, error: auth.error || auth.kind }
}

async function verifyProvisioningTarget(pending, { fetchImpl, timeoutMs }) {
  const url = pending.deviceUrl
  if (!url) return { ok: false, state: PAIRING_STATES.deviceOffline, error: 'provisioning session has no device address yet' }
  const health = await probeHealth({ deviceUrl: url, token: '' }, { timeoutMs, fetchImpl })
  if (!health.status) return { ok: false, state: PAIRING_STATES.deviceOffline, error: health.error || 'unreachable' }
  if (!health.ok) return { ok: false, state: PAIRING_STATES.deviceOffline, error: `health HTTP ${health.status}` }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) {
    return {
      ok: false,
      state: parsed.kind === 'firmware-unsupported' ? PAIRING_STATES.firmwareUnsupported : PAIRING_STATES.ambiguous,
      error: parsed.reason || parsed.kind,
    }
  }
  const deviceId = normalizeDeviceId(parsed.deviceId)
  if (!deviceId || deviceId !== pending.deviceId) {
    return { ok: false, state: PAIRING_STATES.ambiguous, error: 'deviceId does not match the USB provisioning session' }
  }
  const needsAuth = ['generate', 'regenerate', 'keep'].includes(pending.tokenAction)
  const auth = needsAuth
    ? await checkAuth({ deviceUrl: url, token: pending.token }, { timeoutMs, fetchImpl })
    : { kind: 'ok' }
  const evaluated = evaluateProvisioningDevice(pending, parsed, auth)
  if (!evaluated.ok) return { ...evaluated, deviceId, deviceUrl: url }
  return {
    ok: true,
    deviceId,
    deviceUrl: url,
    firmware: parsed.firmware,
    tokenState: parsed.tokenState,
    tokenRequired: parsed.tokenRequired,
    resolvedToken: needsAuth ? pending.token : '',
  }
}

/**
 * 完成 COM 配网会话：校验私网 IP、deviceId、token 状态后提交配置。
 * 失败时 pending 保留（phase=device-written），不丢弃已生成的 token。
 */
export async function completeProvision({
  txId,
  ip = '',
  makeActive = false,
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 2500,
  host = 'setup-server',
} = {}) {
  let pending
  try {
    pending = readPendingFile(pendingFilePath(txId, paths))
  } catch (error) {
    return { ok: false, error: error.message, code: 'INVALID_TX' }
  }
  if (!pending.ok) return { ok: false, error: 'pending transaction not found', code: 'PENDING_NOT_FOUND' }
  if (pending.pending.phase === 'committed') {
    return { ok: false, error: 'transaction already committed', code: 'ALREADY_COMMITTED' }
  }
  if (pending.pending.operation !== 'provision') {
    return { ok: false, error: 'transaction is not a provisioning session', code: 'WRONG_OPERATION' }
  }
  if (ip) {
    let nextUrl
    try {
      nextUrl = provisioningDeviceUrl(ip)
    } catch (error) {
      return { ok: false, error: error.message, code: 'INVALID_IP', state: PAIRING_STATES.ambiguous }
    }
    if (pending.pending.deviceUrl && pending.pending.deviceUrl !== nextUrl) {
      return { ok: false, error: 'IP does not match the provisioning session', code: 'IP_MISMATCH' }
    }
    if (!pending.pending.deviceUrl) {
      try {
        pending = await updatePending(txId, { deviceUrl: nextUrl }, { paths })
      } catch (error) {
        return { ok: false, error: error.message, code: 'PENDING_UPDATE_FAILED' }
      }
    }
  }
  const record = pending.pending || pending
  const verification = await verifyProvisioningTarget(record, { fetchImpl, timeoutMs })
  if (!verification.ok) {
    // keep/open 不写设备：验证失败时仍保持 intent，让用户能取消并修正输入后重试。
    // generate/regenerate/clear 才可能已经写入设备，必须保留为 device-written。
    if (!['keep', 'open'].includes(record.tokenAction)) {
      try {
        await updatePending(txId, {
          phase: 'device-written',
          leaseMs: 24 * 60 * 60 * 1000,
        }, { paths })
      } catch {}
    }
    return {
      ok: false,
      state: verification.state,
      error: verification.error,
      txId,
      deviceId: record.deviceId,
      pending: {
        txId,
        tokenAction: record.tokenAction,
        phase: ['keep', 'open'].includes(record.tokenAction) ? 'intent' : 'device-written',
      },
    }
  }

  let committed
  try {
    committed = await commitPending(txId, (draft, tx) => {
      const entry = deviceEntry(tx.deviceId, {
        deviceUrl: verification.deviceUrl,
        token: tx.tokenAction === 'open' || tx.tokenAction === 'clear' ? '' : record.token,
        firmware: verification.firmware,
        lastSeenAt: new Date().toISOString(),
      })
      draft.devices[tx.deviceId] = entry.entry
      if (makeActive || !draft.activeDeviceId || draft.activeDeviceId === tx.deviceId) {
        draft.activeDeviceId = tx.deviceId
      }
      draft.updatedAt = new Date().toISOString()
    }, { paths, leaseMs: 30_000, timeoutMs: 5_000 })
  } catch (error) {
    try {
      await updatePending(txId, { phase: 'device-written', leaseMs: 24 * 60 * 60 * 1000 }, { paths })
    } catch {}
    return { ok: false, state: PAIRING_STATES.configCorrupt, error: error?.message || String(error), txId }
  }

  const test = await sendTestNotification(
    {
      deviceUrl: verification.deviceUrl,
      token: record.tokenAction === 'open' || record.tokenAction === 'clear' ? '' : record.token,
    },
    { title: 'AI Passport', summary: 'Provisioning succeeded.', fetchImpl },
  )
  await clearDeviceIssue({ deviceId: verification.deviceId, paths, env }).catch(() => {})
  return {
    ok: true,
    state: PAIRING_STATES.authOk,
    deviceId: verification.deviceId,
    deviceUrl: verification.deviceUrl,
    tokenAction: record.tokenAction,
    tokenRequired: verification.tokenRequired,
    activeDeviceId: committed.config.activeDeviceId,
    active: committed.config.activeDeviceId === verification.deviceId,
    test: summarizeTest(test),
    host,
  }
}

/**
 * 启动时恢复 pending：
 * - 有地址的 pending 重新探测设备；能验证则提交，不能验证则保留。
 * - 无法验证且超时的空 token intent（open/clear）可以丢弃；含 token 的绝不丢弃。
 */
export async function reconcilePending({
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 2000,
  now = Date.now(),
} = {}) {
  const list = listPendingSync(paths)
  const report = { committed: [], kept: [], dropped: [], errors: list.errors }
  for (const pending of list.entries) {
    if (pending.phase === 'committed') {
      try { removePendingSync(pending.txId, paths) } catch {}
      continue
    }
    if (!pending.deviceUrl) {
      const expired = Date.parse(pending.leaseUntil || 0) < now
      const safeToDrop = expired && ['open', 'clear'].includes(pending.tokenAction)
      if (safeToDrop) {
        try { removePendingSync(pending.txId, paths) } catch {}
        report.dropped.push({ txId: pending.txId, reason: 'expired intent without token' })
        continue
      }
      report.kept.push({ txId: pending.txId, deviceId: pending.deviceId, phase: pending.phase, reason: 'no device address' })
      continue
    }
    const verification = await verifyProvisioningTarget(pending, { fetchImpl, timeoutMs })
    if (!verification.ok) {
      report.kept.push({
        txId: pending.txId,
        deviceId: pending.deviceId,
        phase: pending.phase,
        reason: verification.state || verification.error,
      })
      continue
    }
    try {
      await commitPending(pending.txId, (draft, tx) => {
        const entry = deviceEntry(tx.deviceId, {
          deviceUrl: verification.deviceUrl,
          token: ['open', 'clear'].includes(tx.tokenAction) ? '' : pending.token,
          firmware: verification.firmware,
          lastSeenAt: new Date().toISOString(),
        })
        draft.devices[tx.deviceId] = entry.entry
        if (!draft.activeDeviceId || draft.activeDeviceId === tx.deviceId) draft.activeDeviceId = tx.deviceId
        draft.updatedAt = new Date().toISOString()
      }, { paths, leaseMs: 30_000, timeoutMs: 5_000 })
      await clearDeviceIssue({ deviceId: pending.deviceId, paths, env }).catch(() => {})
      report.committed.push({ txId: pending.txId, deviceId: pending.deviceId })
    } catch (error) {
      report.kept.push({ txId: pending.txId, deviceId: pending.deviceId, phase: pending.phase, reason: error.message })
    }
  }
  return report
}

/** 显式清除当前活动设备选择（保留设备条目与 token，不写设备）。 */
export async function clearActiveDevice({ env = process.env, paths = resolveSharedPaths(env) } = {}) {
  return withRegistryLock(async () => {
    const registry = readRegistry(paths.configFile)
    if (registry.status === 'missing') return { ok: true, changed: false, activeDeviceId: '' }
    if (registry.status !== 'ok') {
      return { ok: false, status: registry.status, error: registry.error || registry.status }
    }
    if (!registry.config.activeDeviceId) return { ok: true, changed: false, activeDeviceId: '' }
    const draft = JSON.parse(JSON.stringify(registry.config))
    draft.activeDeviceId = ''
    draft.updatedAt = new Date().toISOString()
    const validated = validateRegistry(draft)
    if (!validated.ok) return { ok: false, error: validated.error }
    writeFileAtomicSync(paths.configFile, `${JSON.stringify(validated.config, null, 2)}\n`, 0o600)
    return { ok: true, changed: true, activeDeviceId: '' }
  }, { paths, leaseMs: 15_000, timeoutMs: 5_000 })
}

/** 对已保存设备用服务端 token 做显式测试通知（一次，不重试）。 */
export async function sendSavedDeviceTest({
  deviceId,
  env = process.env,
  paths = resolveSharedPaths(env),
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
  title = 'AI Passport',
  summary = 'Test notification.',
} = {}) {
  const normalizedId = normalizeDeviceId(deviceId)
  const registry = readRegistry(paths.configFile)
  if (registry.status !== 'ok') return { ok: false, state: PAIRING_STATES.configCorrupt, error: registry.error || registry.status }
  const id = normalizedId || registry.config.activeDeviceId
  if (!id) return { ok: false, state: PAIRING_STATES.unconfigured, error: 'no active device' }
  const entry = registry.config.devices[id]
  if (!entry) return { ok: false, state: PAIRING_STATES.ambiguous, error: 'device not found in shared config' }
  const health = await probeHealth({ deviceUrl: entry.deviceUrl, token: '' }, { timeoutMs, fetchImpl })
  if (!health.ok) return { ok: false, state: PAIRING_STATES.deviceOffline, error: health.error || `HTTP ${health.status}` }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) return { ok: false, state: PAIRING_STATES.firmwareUnsupported, error: parsed.reason || parsed.kind }
  if (normalizeDeviceId(parsed.deviceId) !== id) return { ok: false, state: PAIRING_STATES.ambiguous, error: 'deviceId mismatch' }
  if (parsed.tokenState === 'error') return { ok: false, state: PAIRING_STATES.tokenStorageError }
  if (parsed.tokenRequired) {
    const auth = await checkAuth({ deviceUrl: entry.deviceUrl, token: entry.token || '' }, { timeoutMs, fetchImpl })
    if (auth.kind !== 'ok') {
      return {
        ok: false,
        state: auth.kind === 'unauthorized' ? PAIRING_STATES.tokenInvalid : PAIRING_STATES.deviceOffline,
        error: auth.error || auth.kind,
      }
    }
  }
  const test = await sendTestNotification(
    { deviceUrl: entry.deviceUrl, token: parsed.tokenRequired ? entry.token : '' },
    { title, summary, timeoutMs, fetchImpl },
  )
  await clearDeviceIssue({ deviceId: id, paths, env }).catch(() => {})
  return { ok: true, deviceId: id, deviceUrl: entry.deviceUrl, test: summarizeTest(test) }
}
