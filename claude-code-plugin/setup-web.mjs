#!/usr/bin/env node
// claude-code-plugin/setup-web.mjs
//
// 页面、API、锁、配对内核全部来自 shared；本文件只传宿主差异。
import path from 'node:path'
import { dataDir, pluginRoot } from './lib/core.mjs'
import { startSetupServer } from './shared/setup-server.mjs'
import { readPluginVersion } from './shared/version.mjs'

startSetupServer({
  version: readPluginVersion(pluginRoot, ['.claude-plugin/plugin.json', 'package.json']),
  plugin: 'agent-notice-claude',
  host: 'claude',
  pageRoot: path.join(pluginRoot, 'setup-page'),
  dataDir,
})
