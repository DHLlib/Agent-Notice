#!/usr/bin/env node
// 把 codex-plugin 作为 Codex 插件安装。
//
// 1. 注册仓库根目录的本地 marketplace（.agents/plugins/marketplace.json）
// 2. 安装 agent-notice@agent-notice
// 3. 通过 Codex app-server RPC 授予插件 hook 信任
//    （插件 hook 默认 untrusted，未信任的 hook 会被静默丢弃；ChatGPT 桌面版没有审查界面）
// 4. 迁移：删除旧版写到 ~/.codex/hooks.json 的 user 级 handler，避免同一事件触发两次
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { codexHome, pluginRoot } from './lib/core.mjs'

const repoRoot = path.resolve(pluginRoot, '..')
const marketplaceFile = path.join(repoRoot, '.agents', 'plugins', 'marketplace.json')
const marketplaceName = 'agent-notice'
const PLUGIN_REF = `${marketplaceName}@${marketplaceName}`
const hooksConfigFile = path.join(codexHome, 'config.toml')
const legacyHooksFile = path.join(codexHome, 'hooks.json')

function isOurHookCommand(command) {
  return typeof command === 'string' && command.replace(/\\/g, '/').includes('hooks/agent-notice.mjs')
}

function findCodexBinary() {
  const candidates = []
  if (process.env.CODEX_BIN) candidates.push(process.env.CODEX_BIN)
  if (process.platform === 'win32') {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'OpenAI', 'Codex', 'bin')
    if (fs.existsSync(base)) {
      for (const dir of fs.readdirSync(base)) candidates.push(path.join(base, dir, 'codex.exe'))
    }
    const where = spawnSync('where', ['codex'], { encoding: 'utf8', windowsHide: true })
    for (const line of (where.stdout || '').split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim())
    }
  } else {
    const which = spawnSync('which', ['codex'], { encoding: 'utf8' })
    for (const line of (which.stdout || '').split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim())
    }
  }
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

function runCodex(binary, args, { allowFail = false } = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true, timeout: 120000 })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFail) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`codex ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`)
  }
  return result
}

function configHas(text, pattern) {
  return new RegExp(pattern, 'm').test(text)
}

// ---------------------------------------------------------------- legacy hooks

function removeLegacyUserHooks() {
  if (!fs.existsSync(legacyHooksFile)) return { removed: 0, remaining: 0 }
  let config
  try {
    config = JSON.parse(fs.readFileSync(legacyHooksFile, 'utf8'))
  } catch {
    return { removed: 0, remaining: 0 }
  }
  if (!config || typeof config !== 'object' || !config.hooks || typeof config.hooks !== 'object') {
    return { removed: 0, remaining: 0 }
  }

  let removed = 0
  let remaining = 0
  for (const [event, groups] of Object.entries(config.hooks)) {
    if (!Array.isArray(groups)) continue
    const keptGroups = []
    for (const group of groups) {
      const handlers = Array.isArray(group?.hooks) ? group.hooks : []
      const kept = handlers.filter((handler) => {
        if (isOurHookCommand(handler?.command)) {
          removed += 1
          return false
        }
        return true
      })
      remaining += kept.length
      if (kept.length > 0) keptGroups.push({ ...group, hooks: kept })
    }
    config.hooks[event] = keptGroups
  }

  if (removed > 0) {
    if (!fs.existsSync(`${legacyHooksFile}.bak`)) {
      fs.copyFileSync(legacyHooksFile, `${legacyHooksFile}.bak`)
    }
    fs.writeFileSync(legacyHooksFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  }
  return { removed, remaining }
}

// ---------------------------------------------------------------- app-server RPC

function startAppServer(binary) {
  const child = spawn(binary, ['app-server'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const pending = new Map()
  let buffer = ''
  let nextId = 1
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      if (message.id != null && pending.has(message.id)) {
        const { resolve, reject, timer } = pending.get(message.id)
        pending.delete(message.id)
        clearTimeout(timer)
        if (message.error) reject(new Error(message.error.message || JSON.stringify(message.error)))
        else resolve(message.result)
      }
    }
  })
  child.stderr.resume()
  const request = (method, params, timeoutMs = 20000) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { child, request, notify }
}

async function listAndTrustPluginHooks(binary) {
  const client = startAppServer(binary)
  try {
    await client.request('initialize', {
      clientInfo: { name: 'agent-notice-install', title: 'Agent Notice', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    })
    client.notify('initialized', {})

    const list = async () => {
      const result = await client.request('hooks/list', { cwds: [repoRoot] })
      const hooks = []
      for (const entry of result?.data ?? []) {
        for (const hook of entry?.hooks ?? []) {
          if (hook?.pluginId === PLUGIN_REF) hooks.push(hook)
        }
      }
      return hooks
    }

    let hooks = await list()
    if (hooks.length === 0) {
      return { ok: false, reason: `hooks/list 没有看到 ${PLUGIN_REF} 的 hook；插件可能未安装，或桌面版需要重启后重试` }
    }
    const untrusted = hooks.filter((hook) => hook.trustStatus !== 'trusted')
    if (untrusted.length > 0) {
      const value = {}
      for (const hook of untrusted) value[hook.key] = { trusted_hash: hook.currentHash }
      await client.request('config/batchWrite', {
        edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }],
        reloadUserConfig: true,
      })
      hooks = await list()
    }
    const stillUntrusted = hooks.filter((hook) => hook.trustStatus !== 'trusted')
    return {
      ok: stillUntrusted.length === 0,
      count: hooks.length,
      reason: stillUntrusted.length ? `${stillUntrusted.length} 个插件 hook 仍未信任` : undefined,
    }
  } finally {
    try { client.child.kill() } catch {}
  }
}

async function main() {
  if (!fs.existsSync(marketplaceFile)) {
    throw new Error(`找不到 marketplace 清单：${marketplaceFile}（请在仓库检出的 codex-plugin/ 下运行）`)
  }
  const binary = findCodexBinary()
  if (!binary) {
    throw new Error('未找到 codex 可执行文件；可用 CODEX_BIN 指定路径')
  }

  // 1) 本地 marketplace
  const config = fs.existsSync(hooksConfigFile) ? fs.readFileSync(hooksConfigFile, 'utf8') : ''
  if (!configHas(config, `^\\[marketplaces\\.${marketplaceName}\\]`)) {
    const added = runCodex(binary, ['plugin', 'marketplace', 'add', repoRoot], { allowFail: true })
    if (added.status !== 0) {
      const detail = `${added.stderr || ''}${added.stdout || ''}`.trim()
      throw new Error(`注册本地 marketplace 失败${detail ? `: ${detail}` : ''}`)
    }
    console.log(`marketplace: ${repoRoot}`)
  } else {
    console.log(`marketplace: 已注册（${marketplaceName}）`)
  }

  // 2) 安装或更新插件
  const pluginConfig = fs.existsSync(hooksConfigFile) ? fs.readFileSync(hooksConfigFile, 'utf8') : ''
  const added = runCodex(binary, ['plugin', 'add', PLUGIN_REF], { allowFail: true })
  if (added.status !== 0) {
    const detail = `${added.stderr || ''}${added.stdout || ''}`.trim()
    if (!configHas(pluginConfig, `^\\[plugins\\."${PLUGIN_REF}"\\]`)) {
      throw new Error(`安装插件失败${detail ? `: ${detail}` : ''}`)
    }
    console.log(`plugin: 已安装（${PLUGIN_REF}）`)
  } else {
    console.log(`plugin: ${PLUGIN_REF} 已安装或已更新`)
  }

  // 3) 授予钩子信任（必须在插件安装之后）
  const trust = await listAndTrustPluginHooks(binary)
  if (!trust.ok) {
    throw new Error(`hook 信任未完成：${trust.reason}`)
  }
  console.log(`hooks: ${trust.count} 个插件 hook 已信任`)

  // 4) 迁移：移除旧版 user 级 hooks
  const legacy = removeLegacyUserHooks()
  if (legacy.removed > 0) {
    console.log(`legacy hooks: 从 ~/.codex/hooks.json 移除 ${legacy.removed} 个旧 handler（备份为 hooks.json.bak）`)
    if (legacy.remaining > 0) {
      console.log(`legacy hooks: 文件里还有 ${legacy.remaining} 个其它 handler；它们的信任记录可能需要重新确认`)
    }
  }

  console.log('')
  console.log('下一步：启动一个 Codex 会话。首次会自动在系统浏览器打开 /passport 配置页；')
  console.log('如果插件页没有显示 Agent Notice，重启 ChatGPT 应用后再看。')
}

main().catch((error) => {
  console.error(error?.message || error)
  process.exitCode = 1
})
