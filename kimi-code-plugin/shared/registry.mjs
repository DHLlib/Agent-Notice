// packages/shared/src/registry.mjs
//
// 本机共享设备配置（~/.ai-passport.json）的唯一实现。
//
// 设计要点见 docs/design/shared-device-config-and-setup-server.md 第 4 节：
// - 每个系统用户一份，所有宿主共享；宿主只读，只有配对内核/setup-server 写入。
// - 原子写入（临时文件 + fsync + rename + 目录 fsync），进程间文件锁。
// - token 按设备保存；不保存 Wi-Fi、密码、COM 口。
// - 配置文件损坏/版本不支持时拒绝写入，不当作“未配网”覆盖。
// - 未完成事务保存在 ~/.ai-passport/pending/<txId>.json，先落盘再写设备。
//
// 本文件的锁协议与 pending 结构必须和 hermes-plugin/agent_notice_store.py 保持一致。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeDeviceUrl } from './protocol.mjs'

export const REGISTRY_VERSION = 1
export const PENDING_VERSION = 1
export const MIGRATION_VERSION = 1
export const LOCK_VERSION = 1
export const DEFAULT_LOCK_LEASE_MS = 30_000
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000
export const MAX_TOKEN_BYTES = 79
export const OWNER_ENV = 'AGENT_NOTICE_OWNER'

// deviceId 统一为小写冒号分隔 MAC（来自设备 eFuse/基础 MAC）。
// 接受 aa:bb:cc:dd:ee:ff / AA-BB-... / 12 个十六进制字符三种写法。
export function normalizeDeviceId(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw) return null
  let hex = ''
  if (/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(raw)) hex = raw.replaceAll(':', '')
  else if (/^[0-9a-f]{2}(?:-[0-9a-f]{2}){5}$/.test(raw)) hex = raw.replaceAll('-', '')
  else if (/^[0-9a-f]{12}$/.test(raw)) hex = raw
  else return null
  if (/^0{12}$/.test(hex) || /^f{12}$/.test(hex)) return null
  return hex.match(/../g).join(':')
}

export function validateToken(value) {
  if (value === '' || value === undefined || value === null) return { ok: true, value: '' }
  if (typeof value !== 'string') return { ok: false, error: 'token must be a string' }
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes === 0) return { ok: true, value: '' }
  if (bytes > MAX_TOKEN_BYTES) return { ok: false, error: `token must be at most ${MAX_TOKEN_BYTES} bytes` }
  // 与固件合同一致：1–79 字节可见 ASCII（0x21–0x7e），空格/控制字符/非 ASCII 一律拒绝，绝不截断。
  for (const char of value) {
    const code = char.codePointAt(0)
    if (code < 0x21 || code > 0x7e) return { ok: false, error: 'token must be visible ASCII (0x21-0x7E)' }
  }
  return { ok: true, value }
}

export function generateToken() {
  // 32 随机字节 → base64url 43 字符，固定格式，不用浏览器 Math.random。
  return crypto.randomBytes(32).toString('base64url')
}

export function resolveSharedPaths(env = process.env) {
  const configFile = env.AGENT_NOTICE_CONFIG
    ? path.resolve(env.AGENT_NOTICE_CONFIG)
    : path.join(os.homedir(), '.ai-passport.json')
  const stateDir = env.AGENT_NOTICE_STATE_DIR
    ? path.resolve(env.AGENT_NOTICE_STATE_DIR)
    : env.AGENT_NOTICE_CONFIG
      ? path.join(path.dirname(configFile), '.ai-passport')
      : path.join(os.homedir(), '.ai-passport')
  return {
    configFile,
    stateDir,
    lockFile: path.join(stateDir, 'registry.lock'),
    pendingDir: path.join(stateDir, 'pending'),
    migrationFile: path.join(stateDir, 'migration.json'),
    onboardingFile: path.join(stateDir, 'onboarding.json'),
    hostsDir: path.join(stateDir, 'hosts'),
  }
}

export function currentOwner() {
  return String(process.env[OWNER_ENV] || 'node')
}

function emptyRegistry() {
  return { version: REGISTRY_VERSION, activeDeviceId: '', devices: {}, updatedAt: null }
}

export function validateRegistry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 'corrupt', error: 'registry must be a JSON object' }
  }
  if (!Number.isInteger(raw.version)) {
    return { ok: false, status: 'corrupt', error: 'registry version must be an integer' }
  }
  if (raw.version > REGISTRY_VERSION) {
    return { ok: false, status: 'unsupported-version', error: `registry version ${raw.version} is newer than supported` }
  }
  if (raw.version !== REGISTRY_VERSION) {
    return { ok: false, status: 'corrupt', error: `unsupported registry version ${raw.version}` }
  }
  const devicesRaw = raw.devices
  if (!devicesRaw || typeof devicesRaw !== 'object' || Array.isArray(devicesRaw)) {
    return { ok: false, status: 'corrupt', error: 'registry devices must be an object' }
  }
  const devices = {}
  for (const [key, entry] of Object.entries(devicesRaw)) {
    const deviceId = normalizeDeviceId(key)
    if (!deviceId || deviceId !== key) {
      return { ok: false, status: 'corrupt', error: `invalid deviceId key: ${key}` }
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, status: 'corrupt', error: `invalid device entry: ${key}` }
    }
    let deviceUrl
    try {
      deviceUrl = normalizeDeviceUrl(entry.deviceUrl)
    } catch (error) {
      return { ok: false, status: 'corrupt', error: `invalid deviceUrl for ${key}: ${error.message}` }
    }
    if (entry.token !== undefined && typeof entry.token !== 'string') {
      return { ok: false, status: 'corrupt', error: `invalid token for ${key}` }
    }
    const tokenCheck = validateToken(entry.token ?? '')
    if (!tokenCheck.ok) {
      return { ok: false, status: 'corrupt', error: `invalid token for ${key}: ${tokenCheck.error}` }
    }
    if (entry.firmware !== undefined && typeof entry.firmware !== 'string') {
      return { ok: false, status: 'corrupt', error: `invalid firmware for ${key}` }
    }
    if (entry.lastSeenAt !== undefined && typeof entry.lastSeenAt !== 'string') {
      return { ok: false, status: 'corrupt', error: `invalid lastSeenAt for ${key}` }
    }
    devices[deviceId] = { ...entry, deviceUrl, token: entry.token ?? '' }
  }
  const activeRaw = raw.activeDeviceId ?? ''
  if (typeof activeRaw !== 'string') {
    return { ok: false, status: 'corrupt', error: 'activeDeviceId must be a string' }
  }
  let activeDeviceId = ''
  if (activeRaw !== '') {
    const normalized = normalizeDeviceId(activeRaw)
    if (!normalized || normalized !== activeRaw) {
      return { ok: false, status: 'corrupt', error: 'activeDeviceId is not a valid deviceId' }
    }
    if (!Object.hasOwn(devices, normalized)) {
      return { ok: false, status: 'corrupt', error: 'activeDeviceId is not present in devices' }
    }
    activeDeviceId = normalized
  }
  return {
    ok: true,
    status: 'ok',
    config: {
      version: REGISTRY_VERSION,
      activeDeviceId,
      devices,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    },
  }
}

/** 读取共享配置；不做自动修复，错误状态交给调用方呈现。 */
export function readRegistry(file = resolveSharedPaths().configFile) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing', config: null, path: file }
    return { status: 'io-error', error: error?.message || String(error), config: null, path: file }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { status: 'corrupt', error: `invalid JSON: ${error.message}`, config: null, path: file }
  }
  const validated = validateRegistry(parsed)
  if (!validated.ok) {
    return { status: validated.status, error: validated.error, config: null, path: file }
  }
  return { status: 'ok', config: validated.config, path: file }
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    // Windows 上 chmod 只影响只读位；依赖用户目录继承的 ACL。
  }
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // 部分平台（Windows）不允许对目录 fsync；忽略。
  }
}

/** 原子写入：临时文件 → fsync → rename → 目录 fsync；文件权限 0600。 */
export function writeFileAtomicSync(target, content, mode = 0o600) {
  const dir = path.dirname(target)
  ensurePrivateDir(dir)
  const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  let fd
  try {
    fd = fs.openSync(temp, 'wx', mode)
    fs.writeFileSync(fd, content, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(temp, target)
    try {
      fs.chmodSync(target, mode)
    } catch {
      // best effort
    }
    fsyncDir(dir)
  } catch (error) {
    if (fd !== null && fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

export function registryToJson(config) {
  const validated = validateRegistry({ ...config, version: REGISTRY_VERSION })
  if (!validated.ok) throw new Error(validated.error)
  return `${JSON.stringify(validated.config, null, 2)}\n`
}

/** 仅用于测试/工具：在调用方持锁时同步替换配置。 */
export function writeRegistrySync(config, file = resolveSharedPaths().configFile) {
  const content = registryToJson(config)
  writeFileAtomicSync(file, content, 0o600)
  return validateRegistry(JSON.parse(content)).config
}

// --------------------------------------------------------------- file lock

export function lockIsStale(info, stat, now, staleMs) {
  if (info && Number.isFinite(Number(info.expiresAt)) && Number(info.expiresAt) <= now) return true
  if (stat && now - stat.mtimeMs > staleMs) return true
  return false
}

function readLockInfo(file) {
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'))
    return info && typeof info === 'object' ? info : null
  } catch {
    return null
  }
}

/**
 * 在短时 reclaim guard 保护下回收过期锁。
 * - guard 只允许一个回收者进入；
 * - 进入 guard 后重新读取锁文件，确认仍是刚才确认过的过期锁（nonce 相同）；
 * - 若锁已被其他进程重建或续租，立即放弃，绝不删除新锁。
 */
async function reclaimStaleLock(lockFile, { staleMs, now, expectedNonce, reclaimNonce }) {
  const guardFile = `${lockFile}.reclaim`
  let guardFd
  try {
    guardFd = fs.openSync(guardFile, 'wx', 0o600)
    fs.writeFileSync(guardFd, JSON.stringify({
      version: LOCK_VERSION,
      pid: process.pid,
      nonce: reclaimNonce,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: now + 10_000,
    }), 'utf8')
    fs.fsyncSync(guardFd)
  } catch (error) {
    if (guardFd !== undefined) {
      try { fs.closeSync(guardFd) } catch {}
    }
    if (error?.code === 'EEXIST') {
      try {
        const guardInfo = readLockInfo(guardFile)
        const guardStat = fs.statSync(guardFile)
        if (guardInfo && Number(guardInfo.expiresAt) <= now) fs.rmSync(guardFile, { force: true })
        else if (now - guardStat.mtimeMs > 30_000) fs.rmSync(guardFile, { force: true })
      } catch {}
    }
    return false
  }
  try {
    fs.closeSync(guardFd)
  } catch {}
  try {
    const stat = fs.statSync(lockFile)
    const info = readLockInfo(lockFile)
    if (!lockIsStale(info, stat, now, staleMs)) return false
    if (expectedNonce) {
      if (!info || info.nonce !== expectedNonce) return false
    } else if (info) {
      return false
    }
    fs.rmSync(lockFile, { force: true })
    return true
  } catch {
    return false
  } finally {
    try {
      const current = readLockInfo(guardFile)
      // release only our guard; read failure must not delete someone else's guard.
      if (current && current.nonce === reclaimNonce) fs.rmSync(guardFile, { force: true })
    } catch {}
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * release 与 stale reclaim 共用同一个短时 guard，避免 release 在读到自己的
 * 锁之后、删除之前被回收者/新持有者替换而误删别人的锁。
 */
async function withReleaseGuard(lockFile, fn, timeoutMs = 2000) {
  const guardFile = `${lockFile}.reclaim`
  const guardNonce = crypto.randomBytes(6).toString('hex')
  const started = Date.now()
  for (;;) {
    const now = Date.now()
    try {
      const fd = fs.openSync(guardFile, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify({
          version: LOCK_VERSION,
          pid: process.pid,
          nonce: guardNonce,
          acquiredAt: new Date(now).toISOString(),
          expiresAt: now + 5000,
        }), 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') return false
      try {
        const guardInfo = readLockInfo(guardFile)
        const guardStat = fs.statSync(guardFile)
        if ((guardInfo && Number(guardInfo.expiresAt) <= now) || now - guardStat.mtimeMs > 30_000) {
          fs.rmSync(guardFile, { force: true })
        }
      } catch {}
      if (Date.now() - started > timeoutMs) return false
      await wait(5 + Math.floor(Math.random() * 10))
    }
  }
  try {
    return await fn()
  } finally {
    try {
      const current = readLockInfo(guardFile)
      if (current && current.nonce === guardNonce) fs.rmSync(guardFile, { force: true })
    } catch {}
  }
}

/**
 * 进程间文件锁（O_EXCL 创建 + JSON 内容 + 过期租约）。
 *
 * 与 Python 侧 agent_notice_store.py 使用相同文件名、字段和过期规则。
 * 返回的 release() 只在锁内容仍属于本进程时删除，避免误删别人的锁。
 */
export async function withLock(lockFile, fn, options = {}) {
  const leaseMs = Number(options.leaseMs) || DEFAULT_LOCK_LEASE_MS
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = Number(options.staleMs) || leaseMs
  const owner = options.owner || currentOwner()
  const nonce = crypto.randomBytes(12).toString('hex')
  const started = Date.now()
  ensurePrivateDir(path.dirname(lockFile))
  let acquired = false
  for (;;) {
    const now = Date.now()
    const payload = JSON.stringify({
      version: LOCK_VERSION,
      pid: process.pid,
      hostname: os.hostname(),
      owner,
      nonce,
      acquiredAt: new Date(now).toISOString(),
      expiresAt: now + leaseMs,
    })
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, payload, 'utf8')
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stat = null
      try { stat = fs.statSync(lockFile) } catch {}
      const info = readLockInfo(lockFile)
      if (stat && lockIsStale(info, stat, now, staleMs)) {
        await reclaimStaleLock(lockFile, {
          staleMs,
          now,
          expectedNonce: info?.nonce || '',
          reclaimNonce: nonce,
        })
        continue
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`config lock timeout: ${lockFile}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)))
    }
  }
  if (!acquired) throw new Error('failed to acquire config lock')
  const renew = (extraMs = leaseMs) => {
    try {
      const current = readLockInfo(lockFile)
      if (!current || current.nonce !== nonce) return false
      const now = Date.now()
      fs.writeFileSync(lockFile, JSON.stringify({
        ...current,
        expiresAt: now + extraMs,
      }))
      return true
    } catch {
      return false
    }
  }
  const release = async () => {
    try {
      await withReleaseGuard(lockFile, async () => {
        const current = readLockInfo(lockFile)
        // 读失败或锁已被替换时绝不删除：只释放自己持有的锁。
        if (!current || current.nonce !== nonce) return
        fs.rmSync(lockFile, { force: true })
      })
    } catch {
      // ignore
    }
  }
  try {
    return await fn({ renew, nonce })
  } finally {
    await release()
  }
}

export async function withRegistryLock(fn, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withLock(paths.lockFile, fn, options)
}

/**
 * 在锁内读-改-写共享配置。
 *
 * 文件损坏或版本不支持时拒绝写入（除非明确传入 `{ create: true }` 且文件不存在）。
 * mutator 收到可修改的副本；抛错则不写入。
 */
export async function updateRegistry(mutator, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withRegistryLock(async () => {
    const current = readRegistry(paths.configFile)
    if (current.status === 'corrupt' || current.status === 'unsupported-version' || current.status === 'io-error') {
      const error = new Error(`shared device config is ${current.status}: ${current.error || ''}`.trim())
      error.code = 'CONFIG_' + current.status.toUpperCase().replace(/-/g, '_')
      error.status = current.status
      throw error
    }
    if (current.status === 'missing' && options.create === false) {
      const error = new Error('shared device config does not exist')
      error.code = 'CONFIG_MISSING'
      throw error
    }
    const base = current.status === 'ok' ? current.config : emptyRegistry()
    const draft = JSON.parse(JSON.stringify(base))
    const result = await mutator(draft)
    if (result === false) return { changed: false, result: undefined }
    draft.updatedAt = new Date().toISOString()
    const validated = validateRegistry({ ...draft, version: REGISTRY_VERSION })
    if (!validated.ok) {
      const error = new Error(`refusing to write invalid registry: ${validated.error}`)
      error.code = 'INVALID_REGISTRY'
      throw error
    }
    ensurePrivateDir(path.dirname(paths.configFile))
    writeFileAtomicSync(paths.configFile, `${JSON.stringify(validated.config, null, 2)}\n`, 0o600)
    return { changed: true, result, config: validated.config }
  }, options)
}

// ------------------------------------------------------------- pending tx

export function pendingFilePath(txId, paths = resolveSharedPaths()) {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(String(txId || ''))) throw new Error('invalid transaction id')
  return path.join(paths.pendingDir, `${txId}.json`)
}

const PENDING_PHASES = ['intent', 'device-written', 'tested', 'committed']
const PENDING_OPERATIONS = ['set-token', 'clear-token', 'provision', 'switch-active']
export const TOKEN_ACTIONS = ['open', 'generate', 'keep', 'clear', 'regenerate']

function validatePending(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'pending record must be an object' }
  if (raw.version !== PENDING_VERSION) return { ok: false, error: `unsupported pending version: ${raw.version}` }
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(String(raw.txId || ''))) return { ok: false, error: 'invalid txId' }
  if (!Number.isInteger(raw.nonce) && typeof raw.nonce !== 'string') return { ok: false, error: 'invalid nonce' }
  const deviceId = normalizeDeviceId(raw.deviceId)
  if (!deviceId || deviceId !== raw.deviceId) return { ok: false, error: 'invalid deviceId' }
  if (!PENDING_PHASES.includes(raw.phase)) return { ok: false, error: `invalid phase: ${raw.phase}` }
  if (!PENDING_OPERATIONS.includes(raw.operation)) return { ok: false, error: `invalid operation: ${raw.operation}` }
  if (raw.tokenAction !== undefined && !TOKEN_ACTIONS.includes(raw.tokenAction)) {
    return { ok: false, error: `invalid tokenAction: ${raw.tokenAction}` }
  }
  if (raw.token !== undefined && raw.token !== null) {
    const tokenCheck = validateToken(String(raw.token))
    if (!tokenCheck.ok) return { ok: false, error: `invalid pending token: ${tokenCheck.error}` }
  }
  return { ok: true }
}

export function readPendingFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const validated = validatePending(parsed)
    if (!validated.ok) return { ok: false, error: validated.error, file }
    return { ok: true, pending: parsed, file }
  } catch (error) {
    return { ok: false, error: error?.message || String(error), file }
  }
}

export function listPendingSync(paths = resolveSharedPaths()) {
  const entries = []
  const errors = []
  let names = []
  try {
    names = fs.readdirSync(paths.pendingDir).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if (error?.code !== 'ENOENT') return { entries, errors: [{ error: error?.message || String(error) }] }
  }
  for (const name of names) {
    const result = readPendingFile(path.join(paths.pendingDir, name))
    if (result.ok) entries.push(result.pending)
    else errors.push({ file: name, error: result.error })
  }
  return { entries, errors }
}

/** 在持锁状态下写入/更新 pending 记录。 */
export function writePendingSync(record, paths = resolveSharedPaths()) {
  const validated = validatePending(record)
  if (!validated.ok) throw new Error(validated.error)
  const dir = paths.pendingDir
  ensurePrivateDir(dir)
  const file = pendingFilePath(record.txId, paths)
  if (record.phase !== 'committed') {
    for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.json'))) {
      if (`${record.txId}.json` === name) continue
      const other = readPendingFile(path.join(dir, name))
      if (!other.ok) continue
      if (other.pending.deviceId === record.deviceId && other.pending.phase !== 'committed') {
        const error = new Error(`device ${record.deviceId} already has an incomplete transaction ${other.pending.txId}`)
        error.code = 'PENDING_EXISTS'
        throw error
      }
    }
  }
  writeFileAtomicSync(file, `${JSON.stringify(record, null, 2)}\n`, 0o600)
  return record
}

export function removePendingSync(txId, paths = resolveSharedPaths()) {
  try {
    fs.rmSync(pendingFilePath(txId, paths), { force: true })
    return true
  } catch {
    return false
  }
}

export function buildPendingRecord({
  deviceId,
  operation,
  tokenAction,
  deviceUrl = '',
  token = '',
  owner = currentOwner(),
  leaseMs = 5 * 60 * 1000,
  now = Date.now(),
  txId = crypto.randomBytes(12).toString('hex'),
}) {
  const normalizedId = normalizeDeviceId(deviceId)
  if (!normalizedId) throw new Error('invalid deviceId')
  if (!PENDING_OPERATIONS.includes(operation)) throw new Error('invalid operation')
  if (tokenAction !== undefined && !TOKEN_ACTIONS.includes(tokenAction)) throw new Error('invalid tokenAction')
  const tokenCheck = validateToken(token)
  if (!tokenCheck.ok) throw new Error(tokenCheck.error)
  return {
    version: PENDING_VERSION,
    txId,
    nonce: crypto.randomBytes(12).toString('hex'),
    deviceId: normalizedId,
    deviceUrl: deviceUrl ? normalizeDeviceUrl(deviceUrl) : '',
    operation,
    ...(tokenAction !== undefined ? { tokenAction } : {}),
    phase: 'intent',
    token,
    owner,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    leaseUntil: new Date(now + leaseMs).toISOString(),
  }
}

/**
 * 在锁内创建 pending。先检查同一设备是否已有未完成事务。
 * 返回值里的 txId 用于页面会话。
 */
export async function createPending(record, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withRegistryLock(async () => {
    writePendingSync(record, paths)
    return record
  }, options)
}

export async function updatePending(txId, patch, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withRegistryLock(async () => {
    const file = pendingFilePath(txId, paths)
    const current = readPendingFile(file)
    if (!current.ok) {
      const error = new Error(`pending transaction not found or invalid: ${txId}`)
      error.code = 'PENDING_NOT_FOUND'
      throw error
    }
    const next = {
      ...current.pending,
      ...patch,
      version: PENDING_VERSION,
      txId: current.pending.txId,
      updatedAt: new Date().toISOString(),
    }
    if (patch.leaseMs !== undefined) {
      next.leaseUntil = new Date(Date.now() + Number(patch.leaseMs)).toISOString()
      delete next.leaseMs
    }
    writePendingSync(next, paths)
    return next
  }, options)
}

export async function removePending(txId, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withRegistryLock(async () => removePendingSync(txId, paths), options)
}

/**
 * 原子提交：在同一把锁内更新配置并删除 pending。
 * 先写配置再删 pending；若删 pending 前崩溃，恢复逻辑会看到 phase=committed。
 */
export async function commitPending(txId, mutator, options = {}) {
  const paths = options.paths || resolveSharedPaths()
  return withRegistryLock(async () => {
    const file = pendingFilePath(txId, paths)
    const current = readPendingFile(file)
    if (!current.ok) {
      const error = new Error(`pending transaction not found or invalid: ${txId}`)
      error.code = 'PENDING_NOT_FOUND'
      throw error
    }
    const registry = readRegistry(paths.configFile)
    if (registry.status === 'corrupt' || registry.status === 'unsupported-version' || registry.status === 'io-error') {
      const error = new Error(`shared device config is ${registry.status}`)
      error.code = 'CONFIG_' + registry.status.toUpperCase().replace(/-/g, '_')
      throw error
    }
    const base = registry.status === 'ok' ? registry.config : emptyRegistry()
    const draft = JSON.parse(JSON.stringify(base))
    await mutator(draft, current.pending)
    draft.updatedAt = new Date().toISOString()
    const validated = validateRegistry({ ...draft, version: REGISTRY_VERSION })
    if (!validated.ok) throw new Error(`refusing to write invalid registry: ${validated.error}`)
    ensurePrivateDir(path.dirname(paths.configFile))
    writeFileAtomicSync(paths.configFile, `${JSON.stringify(validated.config, null, 2)}\n`, 0o600)
    try {
      writeFileAtomicSync(file, `${JSON.stringify({
        ...current.pending,
        phase: 'committed',
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`, 0o600)
    } catch {
      // 配置已经写好；pending 清理失败由恢复逻辑再删除。
    }
    try { fs.rmSync(file, { force: true }) } catch {}
    return { config: validated.config, pending: current.pending }
  }, options)
}

// --------------------------------------------------------------- helpers

export function getActiveDevice(registryResult) {
  if (!registryResult || registryResult.status !== 'ok') return null
  const config = registryResult.config
  if (!config.activeDeviceId) return null
  const entry = config.devices[config.activeDeviceId]
  if (!entry) return null
  return {
    deviceId: config.activeDeviceId,
    deviceUrl: entry.deviceUrl,
    token: entry.token ?? '',
    firmware: entry.firmware ?? '',
  }
}

export function deviceEntry(deviceId, { deviceUrl, token = '', firmware = '', lastSeenAt } = {}) {
  const normalizedId = normalizeDeviceId(deviceId)
  if (!normalizedId) throw new Error('invalid deviceId')
  const tokenCheck = validateToken(token)
  if (!tokenCheck.ok) throw new Error(tokenCheck.error)
  return {
    deviceId: normalizedId,
    entry: {
      deviceUrl: normalizeDeviceUrl(deviceUrl),
      token,
      ...(firmware ? { firmware } : {}),
      lastSeenAt: lastSeenAt || new Date().toISOString(),
    },
  }
}
