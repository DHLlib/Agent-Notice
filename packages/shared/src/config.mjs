// packages/shared/src/config.mjs
//
// 文件型设备配置的唯一实现。四个宿主里有三个用文件（kimi / claude / openclaw / hermes），
// 只有 DSH 走宿主的 credentials 存储，因此这里导出的是「工厂」而不是全局单例。
//
// 这是旧版宿主私有配置的兼容实现（迁移结束后不再作为设备配置权威来源）。
// 新代码读写共享配置请用 registry.mjs / host-config.mjs。
//
// 统一语义：
// - 环境变量优先于文件（AGENT_NOTICE_DEVICE_URL / AGENT_NOTICE_TOKEN），且必须是
//   完整 URL+token 绑定：只设 URL 时不得借用文件里另一台设备的 token。
// - 写入用临时文件 + rename，避免进程被杀时留下半截配置
// - 读取时兼容旧版字段（url / device / device_url / baseUrl）
import fs from 'node:fs'
import path from 'node:path'
import { normalizeDeviceUrl } from './protocol.mjs'

const URL_KEYS = ['deviceUrl', 'device_url', 'baseUrl', 'url', 'device']
const TOKEN_KEYS = ['token', 'deviceToken', 'accessToken']

function pick(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 把任意历史格式归一成 { deviceUrl, token }；不可用时返回 null。 */
export function normalizeConfig(raw, env = process.env) {
  if (!raw || typeof raw !== 'object') raw = {}
  const envUrl = typeof env.AGENT_NOTICE_DEVICE_URL === 'string' ? env.AGENT_NOTICE_DEVICE_URL.trim() : ''
  const envTokenDefined = env.AGENT_NOTICE_TOKEN !== undefined && env.AGENT_NOTICE_TOKEN !== null
  const envTokenValue = envTokenDefined ? String(env.AGENT_NOTICE_TOKEN).trim() : ''
  // 半截覆盖（只设 URL 或只设非空 token）一律视为未配置，避免 token 发给错误设备。
  if (envUrl && !envTokenDefined) return null
  if (!envUrl && envTokenDefined && envTokenValue !== '') return null
  const deviceUrl = envUrl || pick(raw, URL_KEYS) || ''
  if (!deviceUrl) return null
  try {
    return {
      deviceUrl: normalizeDeviceUrl(deviceUrl),
      // URL 被环境变量覆盖时，token 只用环境变量（可能为空），绝不回退到文件。
      token: envUrl ? envTokenValue : pick(raw, TOKEN_KEYS),
    }
  } catch {
    return null
  }
}

export function createFileConfigStore({ file, legacyFiles = [] } = {}) {
  if (!file) throw new Error('config store requires a file path')

  const readJson = (target) => {
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8'))
    } catch {
      return null
    }
  }

  return {
    path: file,

    load() {
      const current = normalizeConfig(readJson(file))
      if (current) return current
      // 只读回退：旧版本写在别处的配置仍然生效，但不会主动搬迁。
      for (const legacy of legacyFiles) {
        const found = normalizeConfig(readJson(legacy))
        if (found) return found
      }
      return normalizeConfig({})
    },

    save(config) {
      const normalized = { deviceUrl: normalizeDeviceUrl(config?.deviceUrl), token: config?.token ?? '' }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
      fs.renameSync(temp, file)
      return normalized
    },

    clear() {
      fs.rmSync(file, { force: true })
    },
  }
}
