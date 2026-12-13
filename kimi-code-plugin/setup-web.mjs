#!/usr/bin/env node
// kimi-code-plugin/setup-web.mjs
//
// 这个文件只描述宿主差异：页面从哪读、配置写到哪、设备怎么探活。
// HTTP 路由、安全头、端口顺延、空闲退出都在 shared/setup-server.mjs，
// 各宿主共用同一份实现，避免两份几乎一样的服务器各自漂移。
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

// 页面上的「设备是否已联网」只有本宿主提供，所以探活留在宿主侧。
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
  // health 接口的 version 字段沿用插件既有值，页面日志会原样展示。
  version: '0.1.18',
  pageRoot: path.join(pluginRoot, 'setup-page'),
  dataDir,
  configPath,
  loadConfig,
  saveConfig,
  clearConfig,
  normalizeDeviceUrl,
  probeDevice,
})
