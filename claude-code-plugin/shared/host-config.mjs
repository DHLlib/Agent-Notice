// packages/shared/src/host-config.mjs
//
// 宿主读取活动设备的唯一入口。每次调用都重新读取共享配置（不缓存），
// 这样另一个宿主完成配对后当前宿主的守护进程/推送会立刻用上新设备。
//
// 环境变量覆盖规则（design 4.4 第 7 条 + 本轮审查修复）：
// - AGENT_NOTICE_DEVICE_URL + AGENT_NOTICE_TOKEN 必须作为完整绑定；
//   两个变量都存在时，token 可以是空字符串（表示设备开放），但必须显式设置。
// - 只设 URL、或只设非空 token：都是半截覆盖，视为未配置，并在状态/UI 中显示警告，
//   绝不借用共享文件里另一台设备的 token。
// - 覆盖为完整绑定时跳过共享自动配对。
import { normalizeDeviceUrl } from './protocol.mjs'
import { getActiveDevice, readRegistry, resolveSharedPaths, validateToken } from './registry.mjs'

const hasOwn = (env, name) => Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined && env[name] !== null

function analyzeEnvOverride(env) {
  const urlRaw = typeof env.AGENT_NOTICE_DEVICE_URL === 'string' ? env.AGENT_NOTICE_DEVICE_URL.trim() : ''
  const tokenVarDefined = hasOwn(env, 'AGENT_NOTICE_TOKEN')
  const tokenRaw = tokenVarDefined ? String(env.AGENT_NOTICE_TOKEN ?? '').trim() : ''
  const hasUrl = Boolean(urlRaw)
  const hasToken = tokenRaw !== ''

  if (hasUrl && tokenVarDefined) {
    let deviceUrl
    try {
      deviceUrl = normalizeDeviceUrl(urlRaw)
    } catch {
      return { mode: 'incomplete', kind: 'invalid-url', deviceUrl: '', token: '', hasToken, reason: 'AGENT_NOTICE_DEVICE_URL is not a valid device URL' }
    }
    const tokenCheck = validateToken(tokenRaw)
    if (!tokenCheck.ok) {
      return { mode: 'incomplete', kind: 'invalid-token', deviceUrl, token: '', hasToken, reason: tokenCheck.error }
    }
    return { mode: 'complete', kind: 'complete', deviceUrl, token: tokenRaw, hasToken, reason: '' }
  }
  if (hasUrl) {
    let deviceUrl = ''
    try { deviceUrl = normalizeDeviceUrl(urlRaw) } catch {}
    return {
      mode: 'incomplete',
      kind: 'url-only',
      deviceUrl,
      token: '',
      hasToken: false,
      reason: 'AGENT_NOTICE_DEVICE_URL is set but AGENT_NOTICE_TOKEN is not; complete URL+token binding is required',
    }
  }
  if (tokenVarDefined && hasToken) {
    return {
      mode: 'incomplete',
      kind: 'token-only',
      deviceUrl: '',
      token: '',
      hasToken: true,
      reason: 'AGENT_NOTICE_TOKEN is set without AGENT_NOTICE_DEVICE_URL; the URL must be given explicitly',
    }
  }
  return { mode: 'none', kind: 'none', deviceUrl: '', token: '', hasToken: false, reason: '' }
}

/**
 * 给 UI/健康接口/CLI 用的环境变量覆盖摘要：不包含 token 值。
 * complete 时只报告 URL 和“是否有 token”；incomplete 时给出原因。
 */
export function inspectEnvOverride(env = process.env) {
  const result = analyzeEnvOverride(env)
  return {
    mode: result.mode,
    kind: result.kind,
    active: result.mode === 'complete',
    source: result.mode === 'complete' ? 'env' : '',
    deviceUrl: result.deviceUrl,
    hasToken: result.hasToken,
    reason: result.reason,
  }
}

export function loadActiveDeviceConfig({ env = process.env, paths = resolveSharedPaths(env) } = {}) {
  const override = analyzeEnvOverride(env)
  if (override.mode === 'complete') {
    return {
      deviceUrl: override.deviceUrl,
      token: override.token,
      deviceId: null,
      firmware: '',
      source: 'env',
      override: true,
    }
  }
  if (override.mode === 'incomplete') return null
  const registry = readRegistry(paths.configFile)
  const active = getActiveDevice(registry)
  if (!active) return null
  return {
    ...active,
    source: 'registry',
    override: false,
  }
}

/** 给宿主设置/健康接口/页面用的共享配置摘要：永远不包含 token。 */
export function describeSharedConfig({ env = process.env, paths = resolveSharedPaths(env) } = {}) {
  const registry = readRegistry(paths.configFile)
  const override = inspectEnvOverride(env)
  const effective = loadActiveDeviceConfig({ env, paths })
  const registryActive = getActiveDevice(registry)
  const devices = registry.status === 'ok'
    ? Object.entries(registry.config.devices).map(([deviceId, entry]) => ({
        deviceId,
        deviceUrl: entry.deviceUrl,
        firmware: entry.firmware || '',
        lastSeenAt: entry.lastSeenAt || '',
        hasToken: Boolean(entry.token),
        active: registry.config.activeDeviceId === deviceId,
      }))
    : []
  const active = effective
    ? {
        deviceId: effective.deviceId ?? null,
        deviceUrl: effective.deviceUrl,
        firmware: effective.firmware || '',
        hasToken: Boolean(effective.token),
        source: effective.override ? 'env' : 'registry',
      }
    : null
  return {
    status: registry.status,
    error: registry.error || '',
    path: paths.configFile,
    activeDeviceId: registry.status === 'ok' ? registry.config.activeDeviceId : '',
    active,
    registryActive: registryActive
      ? {
          deviceId: registryActive.deviceId,
          deviceUrl: registryActive.deviceUrl,
          firmware: registryActive.firmware || '',
          hasToken: Boolean(registryActive.token),
        }
      : null,
    override,
    devices,
    configVersion: registry.status === 'ok' ? registry.config.version : null,
  }
}
