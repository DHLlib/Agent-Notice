#!/usr/bin/env node
// openclaw-plugin/setup-web.mjs
//
// 页面、API、锁、配对内核全部来自 shared；本文件只传宿主差异。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir } from './lib/onboarding.mjs'
import { readPluginVersion } from './shared/version.mjs'
import { startSetupServer } from './shared/setup-server.mjs'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

startSetupServer({
  version: readPluginVersion(pluginRoot, ['package.json']),
  plugin: 'agent-notice-openclaw',
  host: 'openclaw',
  pageRoot: path.join(pluginRoot, 'web'),
  dataDir,
})
