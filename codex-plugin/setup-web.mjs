#!/usr/bin/env node
// codex-plugin/setup-web.mjs
//
// 这个文件只描述宿主差异：页面从哪读、配置写到哪、设备怎么探活。
// HTTP 路由、安全头、端口顺延、空闲退出都在 shared/setup-server.mjs。
import path from 'node:path'
import {
  clearConfig,
  configPath,
  dataDir,
  loadConfig,
  normalizeDeviceUrl,
  pluginRoot,
  saveConfig,
} from './lib/core.mjs'
import { startSetupServer } from './shared/setup-server.mjs'
import { readPluginVersion } from './shared/version.mjs'

async function probeDevice(config) {
  if (!config?.deviceUrl) return { configured: false, online: false }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 1500)
  try {
    const response = await fetch(`${config.deviceUrl}/api/v1/health`, { signal: controller.signal })
    const health = await response.json().catch(() => ({}))
    return {
      configured: true,
      online: response.ok && health.device === 'AI Passport',
      deviceUrl: config.deviceUrl,
      firmware: health.firmware || '',
      wifi: Boolean(health.wifi),
    }
  } catch (error) {
    return { configured: true, online: false, deviceUrl: config.deviceUrl, error: error?.message || String(error) }
  } finally {
    clearTimeout(timeout)
  }
}

startSetupServer({
  version: readPluginVersion(pluginRoot, ['.codex-plugin/plugin.json', 'package.json']),
  pageRoot: path.join(pluginRoot, 'setup-page'),
  dataDir,
  configPath,
  loadConfig,
  saveConfig,
  clearConfig,
  normalizeDeviceUrl,
  probeDevice,
})
