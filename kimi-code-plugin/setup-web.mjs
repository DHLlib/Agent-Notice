#!/usr/bin/env node
// kimi-code-plugin/setup-web.mjs
//
// 页面、API、锁、配对内核全部来自 shared；本文件只传宿主差异。
// 设备配置只读写共享的 ~/.ai-passport.json；迁移旧配置由 setup-server 启动时扫描。
import path from 'node:path'
import { dataDir, pluginRoot } from './lib/core.mjs'
import { startSetupServer } from './shared/setup-server.mjs'
import { readPluginVersion } from './shared/version.mjs'

startSetupServer({
  version: readPluginVersion(pluginRoot, ['kimi.plugin.json', 'package.json']),
  plugin: 'agent-notice-kimi',
  host: 'kimi',
  pageRoot: path.join(pluginRoot, 'setup-page'),
  dataDir,
})
