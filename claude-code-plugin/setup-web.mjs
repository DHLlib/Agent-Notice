#!/usr/bin/env node
// claude-code-plugin/setup-web.mjs
//
// 这个文件只描述宿主差异：页面从哪读、配置写到哪。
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

startSetupServer({
  // health 接口的 version 字段沿用插件既有值，页面日志会原样展示。
  version: '0.1.1',
  pageRoot: path.join(pluginRoot, 'setup-page'),
  dataDir,
  configPath,
  loadConfig,
  saveConfig,
  clearConfig,
  normalizeDeviceUrl,
  // 本宿主没有设备探活，所以不传 probeDevice：/passport/api/device 保持 404。
})
