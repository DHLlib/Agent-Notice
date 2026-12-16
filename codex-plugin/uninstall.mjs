#!/usr/bin/env node
// 卸载 Codex 插件，并清理 Codex 自己不会删的残留。
//
// Codex 的卸载（ChatGPT 插件页或 `codex plugin remove`）只移除：
//   - config.toml 里的 [plugins."agent-notice@agent-notice"]
//   - ~/.codex/plugins/cache/agent-notice/ 缓存
// 不会清理：
//   - [marketplaces.agent-notice] 注册（marketplace 可承载多个插件）
//   - [hooks.state."agent-notice@agent-notice:…"] 信任记录
//   - ~/.codex/agent-notice/ 插件数据（旧设备配置、状态、daemon 文件）
// 共享的 ~/.ai-passport.json 不会被修改；其他宿主可能仍在使用该设备。
// 这个脚本把上述内容连同后台进程一起清掉。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { codexHome, dataDir } from './lib/core.mjs'
import { findCodexBinary, runCodex } from './lib/codex-cli.mjs'
import { stripAgentNoticeSections, removeLegacyAgentNoticeHandlers } from './lib/cleanup.mjs'

const PLUGIN_REF = 'agent-notice@agent-notice'
const MARKETPLACE = 'agent-notice'
const keepData = process.argv.includes('--keep-data')
const configPath = path.join(codexHome, 'config.toml')
const legacyHooksPath = path.join(codexHome, 'hooks.json')

function killPid(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try { process.kill(pid) } catch {}
}

function stopBackground() {
  const stopped = []
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, 'daemon.pid'), 'utf8'))
    if (pid) {
      killPid(pid)
      stopped.push(`daemon:${pid}`)
    }
  } catch {}
  try {
    const descriptor = JSON.parse(fs.readFileSync(path.join(dataDir, 'setup-web.json'), 'utf8'))
    const pid = Number(descriptor?.pid)
    if (pid) {
      killPid(pid)
      stopped.push(`setup-web:${pid}`)
    }
  } catch {}
  return stopped
}

function cleanConfig() {
  if (!fs.existsSync(configPath)) return { removed: 0 }
  const before = fs.readFileSync(configPath, 'utf8')
  const { text, removed } = stripAgentNoticeSections(before)
  if (text !== before) fs.writeFileSync(configPath, text, 'utf8')
  return { removed }
}

function cleanLegacyHooks() {
  if (!fs.existsSync(legacyHooksPath)) return 0
  const before = fs.readFileSync(legacyHooksPath, 'utf8')
  const { text, removed } = removeLegacyAgentNoticeHandlers(before)
  if (removed > 0) fs.writeFileSync(legacyHooksPath, text, 'utf8')
  return removed
}

function removeDirectory(target) {
  if (!fs.existsSync(target)) return false
  fs.rmSync(target, { recursive: true, force: true })
  return true
}

function keepOnlyConfig() {
  let removed = 0
  for (const name of fs.readdirSync(dataDir)) {
    if (name === 'config.json') continue
    fs.rmSync(path.join(dataDir, name), { recursive: true, force: true })
    removed += 1
  }
  return removed
}

function main() {
  const binary = findCodexBinary()
  const cliEnv = { ...process.env, CODEX_HOME: codexHome }
  const stopped = stopBackground()
  if (stopped.length) console.log(`processes: stopped ${stopped.join(', ')}`)

  if (!binary) {
    console.log('codex: executable not found; skipping plugin/marketplace removal via CLI（用 CODEX_BIN 指定路径）')
  } else {
    const removedPlugin = runCodex(binary, ['plugin', 'remove', PLUGIN_REF], { allowFail: true, env: cliEnv })
    console.log(`plugin: ${removedPlugin.status === 0 ? `removed ${PLUGIN_REF}` : 'not installed (or removal failed)'}`)
    const removedMarket = runCodex(binary, ['plugin', 'marketplace', 'remove', MARKETPLACE], { allowFail: true, env: cliEnv })
    console.log(`marketplace: ${removedMarket.status === 0 ? `removed ${MARKETPLACE}` : 'not registered (or removal failed)'}`)
  }

  const legacy = cleanLegacyHooks()
  if (legacy > 0) console.log(`legacy hooks: removed ${legacy} handler(s) from hooks.json`)

  const config = cleanConfig()
  if (config.removed > 0) console.log(`config: removed ${config.removed} leftover section(s)`)

  for (const name of ['agent-notice', 'agent-notice-local']) {
    if (removeDirectory(path.join(codexHome, 'plugins', 'cache', name))) console.log(`cache: removed ${name}`)
  }

  if (keepData) {
    const count = keepOnlyConfig()
    console.log(`data: kept config.json, removed ${count} runtime file(s) in ${dataDir}`)
  } else if (removeDirectory(dataDir)) {
    console.log(`data: removed ${dataDir}`)
  }

  const stillThere = fs.existsSync(configPath)
    ? fs.readFileSync(configPath, 'utf8').split(/\r?\n/).filter((line) => line.includes('agent-notice'))
    : []
  console.log('shared config: untouched (~/.ai-passport.json)')
  console.log(`verify: config mentions agent-notice: ${stillThere.length > 0}`)
  console.log('done')
}

main()
