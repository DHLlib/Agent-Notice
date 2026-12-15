// packages/shared/src/issues.mjs
//
// 共享的设备认证问题状态：daemon/宿主在收到 401 时记录一次限频的 token-invalid，
// 成功后清除。状态文件不含 token；所有宿主/设置页/CLI 都从同一处读取。
import fs from 'node:fs'
import path from 'node:path'
import { resolveSharedPaths, withRegistryLock, writeFileAtomicSync } from './registry.mjs'

export const ISSUE_VERSION = 1
export const ISSUE_MIN_INTERVAL_MS = 10 * 60 * 1000

export function deviceIssuesPath(paths = resolveSharedPaths()) {
  return path.join(paths.stateDir, 'device-issues.json')
}

function readIssueFile(paths) {
  try {
    const parsed = JSON.parse(fs.readFileSync(deviceIssuesPath(paths), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.issue && typeof parsed.issue === 'object') return parsed.issue
  } catch {}
  return null
}

export function readDeviceIssue({ paths = resolveSharedPaths(), env = process.env } = {}) {
  const resolved = paths || resolveSharedPaths(env)
  return readIssueFile(resolved)
}

export function formatDeviceIssue(issue) {
  if (!issue) return ''
  const where = issue.deviceId || issue.deviceUrl || '(unknown device)'
  const status = issue.status ? ` HTTP ${issue.status}` : ''
  if (issue.kind === 'token-invalid') {
    return `设备 token 无效（token-invalid${status}）：${where} 拒绝了本地 token。配置未清除；请打开 AI Passport 配网页重新输入 token，或连接 USB 重新生成/清除 token。`
  }
  return `设备问题（${issue.kind || 'unknown'}${status}）：${where}。请打开 AI Passport 配网页检查配对。`
}

/**
 * 记录认证问题并限频。config/result 绝不包含 token 值。
 */
export async function recordDeviceIssue({
  kind = 'token-invalid',
  deviceId = '',
  deviceUrl = '',
  status = 0,
  host = '',
  paths = resolveSharedPaths(),
  env = process.env,
  now = Date.now(),
  minIntervalMs = ISSUE_MIN_INTERVAL_MS,
} = {}) {
  const resolved = paths || resolveSharedPaths(env)
  return withRegistryLock(async () => {
    const previous = readIssueFile(resolved)
    const same = previous && previous.kind === kind && (previous.deviceId || '') === (deviceId || '')
    if (same && now - Date.parse(previous.lastReportedAt || 0) < minIntervalMs) {
      return { recorded: false, issue: previous }
    }
    const issue = {
      kind,
      deviceId: deviceId || '',
      deviceUrl: deviceUrl || '',
      status: Number(status) || 0,
      host: host || '',
      firstSeenAt: same ? previous.firstSeenAt : new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      lastReportedAt: new Date(now).toISOString(),
    }
    const file = deviceIssuesPath(resolved)
    ensureParent(file)
    writeFileAtomicSync(file, `${JSON.stringify({ version: ISSUE_VERSION, updatedAt: new Date(now).toISOString(), issue }, null, 2)}\n`, 0o600)
    return { recorded: true, issue }
  }, { paths: resolved })
}

function ensureParent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
}

export async function clearDeviceIssue({
  deviceId = '',
  paths = resolveSharedPaths(),
  env = process.env,
} = {}) {
  const resolved = paths || resolveSharedPaths(env)
  return withRegistryLock(async () => {
    const current = readIssueFile(resolved)
    if (!current) return false
    if (deviceId && current.deviceId && current.deviceId !== deviceId) return false
    try { fs.rmSync(deviceIssuesPath(resolved), { force: true }) } catch {}
    return true
  }, { paths: resolved })
}

/**
 * 统一处理推送结果：401 记录并限频提示，成功清除。返回可记录的 issue。
 */
export async function handlePushResult(config, result, {
  host = '',
  paths = resolveSharedPaths(),
  env = process.env,
  now = Date.now(),
  minIntervalMs = ISSUE_MIN_INTERVAL_MS,
  logger = console,
} = {}) {
  if (!result || result.skipped) return { handled: false }
  if (result.status === 401) {
    const recorded = await recordDeviceIssue({
      kind: 'token-invalid',
      deviceId: config?.deviceId || '',
      deviceUrl: config?.deviceUrl || '',
      status: 401,
      host,
      paths,
      env,
      now,
      minIntervalMs,
    })
    if (recorded.recorded && logger?.warn) {
      try { logger.warn(`[agent-notice] ${formatDeviceIssue(recorded.issue)}`) } catch {}
    }
    return { handled: true, ...recorded }
  }
  if (result.ok) {
    const cleared = await clearDeviceIssue({ deviceId: config?.deviceId || '', paths, env })
    return { handled: true, cleared }
  }
  return { handled: false }
}
