// packages/shared/src/onboarding.mjs
//
// 全机器级首次引导标记 + 系统浏览器打开方式。
//
// marker 采用“pending claim + 确认”模型：
// - claim 写入带 TTL 的 pending（防止多个宿主同时弹页）；
// - setup 服务成功启动后由宿主 confirm，写入 shownAt；
// - spawn/启动失败由宿主 release 释放，TTL 过期后其他宿主也可重新 claim。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { readRegistry, resolveSharedPaths, withRegistryLock, writeFileAtomicSync } from './registry.mjs'
import { migrationSummary } from './migration.mjs'
import { inspectEnvOverride } from './host-config.mjs'

const ONBOARDING_VERSION = 2
export const CLAIM_TTL_MS = 2 * 60 * 1000

const warnedUnsupported = new Set()

/**
 * 浏览器、USB、共享 home 不在同一侧的宿主环境（WSL/SSH/容器/Termux）明确不支持
 * 本机共享配对流程。返回 { ok, reason }；真正的运行环境由各宿主自行决定是否继续。
 */
export function detectLocalSetupSupport(env = process.env, platform = process.platform) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) {
    return { ok: false, reason: 'WSL2 不共享 Windows 用户目录、USB 与本机浏览器，不支持本机共享配对流程' }
  }
  if (env.SSH_CONNECTION || env.SSH_CLIENT) {
    return { ok: false, reason: 'SSH 远端会话：浏览器与 USB 设备不在这台机器上' }
  }
  if (env.TERMUX_VERSION || String(env.PREFIX || '').includes('com.termux')) {
    return { ok: false, reason: 'Termux 不支持本机共享设备配置流程' }
  }
  if (env.container || fs.existsSync('/.dockerenv')) {
    return { ok: false, reason: '容器运行环境：浏览器与 USB 设备不在进程同一侧' }
  }
  if (platform === 'linux') {
    try {
      if (/microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'))) {
        return { ok: false, reason: 'WSL 不共享 Windows 用户目录、USB 与本机浏览器' }
      }
      if (/(docker|containerd|lxc)/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8'))) {
        return { ok: false, reason: '容器运行环境（/proc/1/cgroup）' }
      }
    } catch {
      // 非 Linux 或无法读取 proc 文件时不做额外判断。
    }
  }
  return { ok: true, reason: '' }
}

export function readOnboardingMarker(paths = resolveSharedPaths()) {
  try {
    const marker = JSON.parse(fs.readFileSync(paths.onboardingFile, 'utf8'))
    if (marker && typeof marker === 'object') return marker
  } catch {}
  return null
}

export function clearOnboardingMarker(paths = resolveSharedPaths()) {
  try { fs.rmSync(paths.onboardingFile, { force: true }) } catch {}
}

/**
 * 判断当前是否处于“需要首次引导”的状态（不做网络探测）。
 * 返回 unconfigured / ambiguous / migration / ready / config-corrupt / env-override-incomplete。
 */
export function quickSetupState(paths = resolveSharedPaths({}), env = process.env) {
  const override = inspectEnvOverride(env)
  if (override.mode === 'complete') return { state: 'ready', override }
  if (override.mode === 'incomplete') return { state: 'env-override-incomplete', override }
  const registry = readRegistry(paths.configFile)
  if (registry.status === 'corrupt' || registry.status === 'unsupported-version' || registry.status === 'io-error') {
    return { state: 'config-corrupt' }
  }
  const migration = migrationSummary(paths)
  if (registry.status === 'missing') {
    // migration candidates 必须先于 unconfigured 判断；否则旧配置存在但共享文件尚未创建时
    // 首个宿主会误以为“全新未配置”。
    if (migration.candidates.length > 0) return { state: 'migration', migrationCandidates: migration.candidates.length }
    return { state: 'unconfigured' }
  }
  if (registry.config.activeDeviceId) return { state: 'ready' }
  if (migration.candidates.length > 0) return { state: 'migration', migrationCandidates: migration.candidates.length }
  if (Object.keys(registry.config.devices).length > 0) {
    return { state: 'ambiguous', count: Object.keys(registry.config.devices).length }
  }
  return { state: 'unconfigured' }
}

/**
 * 占用全机器级首次自动引导机会，写入带 TTL 的 pending claim。
 * 调用方必须在 setup 服务实际可用后 confirmAutoSetup；失败时 releaseAutoSetup。
 */
export async function claimAutoSetup({ host = 'unknown', env = process.env, paths = resolveSharedPaths(env), now = Date.now() } = {}) {
  const support = detectLocalSetupSupport(env)
  if (!support.ok) {
    if (!warnedUnsupported.has(support.reason)) {
      warnedUnsupported.add(support.reason)
      try { console.warn(`[agent-notice] 本机共享配网不支持当前环境：${support.reason}`) } catch {}
    }
    return { open: false, unsupported: true, reason: support.reason }
  }
  const initial = quickSetupState(paths, env)
  if (!['unconfigured', 'ambiguous', 'migration', 'env-override-incomplete'].includes(initial.state)) {
    return { open: false, state: initial.state, reason: 'already-configured', override: initial.override }
  }
  return withRegistryLock(async () => {
    const existing = readOnboardingMarker(paths)
    if (existing?.shownAt) {
      return { open: false, state: initial.state, reason: 'already-shown', override: initial.override }
    }
    const pending = existing?.pending
    if (pending && typeof pending === 'object' && Date.parse(pending.expiresAt || 0) > now) {
      return { open: false, state: initial.state, reason: 'already-claimed', override: initial.override }
    }
    const claimId = crypto.randomBytes(12).toString('hex')
    const expiresAt = new Date(now + CLAIM_TTL_MS).toISOString()
    const marker = {
      version: ONBOARDING_VERSION,
      pending: {
        claimId,
        host,
        state: initial.state,
        createdAt: new Date(now).toISOString(),
        expiresAt,
      },
    }
    writeFileAtomicSync(paths.onboardingFile, `${JSON.stringify(marker, null, 2)}\n`, 0o600)
    return { open: true, state: initial.state, claimId, expiresAt, override: initial.override }
  }, { paths })
}

/** setup 服务实际可用后，把 pending claim 转成 shownAt。 */
export async function confirmAutoSetup(claimId, { host = 'unknown', env = process.env, paths = resolveSharedPaths(env), now = Date.now() } = {}) {
  if (!claimId) return false
  return withRegistryLock(async () => {
    const existing = readOnboardingMarker(paths)
    if (!existing?.pending || existing.pending.claimId !== claimId) return false
    const marker = {
      version: ONBOARDING_VERSION,
      shownAt: new Date(now).toISOString(),
      host,
      state: existing.pending.state || '',
      claimId,
    }
    writeFileAtomicSync(paths.onboardingFile, `${JSON.stringify(marker, null, 2)}\n`, 0o600)
    return true
  }, { paths })
}

/** 启动失败：只释放自己持有的 pending claim，不删除其他宿主已确认的 marker。 */
export async function releaseAutoSetup(claimId, { env = process.env, paths = resolveSharedPaths(env) } = {}) {
  if (!claimId) return false
  return withRegistryLock(async () => {
    const existing = readOnboardingMarker(paths)
    if (!existing?.pending || existing.pending.claimId !== claimId) return false
    try { fs.rmSync(paths.onboardingFile, { force: true }) } catch {}
    return true
  }, { paths })
}

function browserCandidates(env, platform) {
  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs') : '',
    ].filter(Boolean)
    const list = []
    for (const root of roots) {
      list.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      list.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    }
    return list
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return []
}

/** 是否有可尝试打开浏览器的图形会话。 */
export function hasGraphicalSession(env = process.env, platform = process.platform) {
  if (env.AGENT_NOTICE_NO_OPEN === '1') return false
  if (platform === 'linux') return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
  if (platform === 'win32') {
    // Windows 服务会话（Session 0）不是交互桌面。
    const session = String(env.SESSIONNAME || '')
    if (/^services$/i.test(session)) return false
    return true
  }
  return true
}

function spawnDetached(command, args) {
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false })
    child.on('error', () => {})
    if (!child.pid) return false
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * 尝试用系统浏览器打开 setup 页，并报告可信度。
 * 只有直接启动已知 Chrome/Edge/Chromium 可执行文件并拿到 pid 时才返回 ok:true。
 * 默认浏览器（cmd start/open/xdg-open）只能“尝试”，无法确认是否打开，返回 ok:false + unconfirmed:true，
 * 调用方应把带会话能力的 publicUrl 交给用户。
 */
export function openSetupUrlDetailed(url, { env = process.env, platform = process.platform } = {}) {
  if (!url) return { ok: false, method: 'none', reason: 'missing URL' }
  if (env.AGENT_NOTICE_NO_OPEN === '1') return { ok: false, method: 'disabled', reason: 'AGENT_NOTICE_NO_OPEN=1' }
  if (!hasGraphicalSession(env, platform)) return { ok: false, method: 'headless', reason: 'no graphical session' }

  for (const candidate of browserCandidates(env, platform)) {
    try {
      if (!fs.existsSync(candidate)) continue
    } catch {
      continue
    }
    if (spawnDetached(candidate, [url])) return { ok: true, method: 'browser', command: candidate }
  }
  if (platform === 'linux') {
    for (const binary of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      if (spawnDetached(binary, [url])) return { ok: true, method: 'browser', command: binary }
    }
  }
  let attempted = false
  if (platform === 'win32') {
    attempted = spawnDetached('cmd', ['/c', 'start', '', url])
  } else if (platform === 'darwin') {
    attempted = spawnDetached('open', [url])
  } else {
    for (const binary of ['xdg-open']) {
      if (spawnDetached(binary, [url])) { attempted = true; break }
    }
  }
  if (attempted) {
    return { ok: false, method: 'default-browser-unconfirmed', unconfirmed: true, reason: 'default browser launch could not be confirmed' }
  }
  return { ok: false, method: 'none', reason: 'no supported browser found' }
}

/** 兼容旧调用：只有确认直接启动了浏览器才返回 true。 */
export function openSetupUrl(url, options = {}) {
  return openSetupUrlDetailed(url, options).ok
}
