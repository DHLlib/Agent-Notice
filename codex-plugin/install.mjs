#!/usr/bin/env node
// 注册 Codex hooks 并授予信任。
//
// Codex 0.15x 起：用户级 hooks.json 里的 hook 在 codex app-server 下默认是 untrusted，
// 会被静默丢弃；ChatGPT 桌面版不提供审查界面。这里走 Codex 自己的 app-server RPC
// （hooks/list → config/batchWrite，和 TUI 的「Trust all」同一套）把信任写进 config.toml。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { codexHome, daemonIdentity, pluginRoot } from './lib/core.mjs'

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'Interrupt']
const hookEntry = path.join(pluginRoot, 'hooks', 'agent-notice.mjs')
const hooksFile = path.join(codexHome, 'hooks.json')

function shortPath(value) {
  if (process.platform !== 'win32' || !/\s/.test(value)) return value
  const result = spawnSync('cmd', ['/d', '/s', '/c', `for %I in ("${value}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsHide: true,
  })
  const short = (result.stdout || '').trim().split(/\r?\n/).pop()?.trim()
  return short || value
}

function hookCommand() {
  const node = shortPath(process.execPath)
  const entry = shortPath(hookEntry)
  if (process.platform === 'win32') {
    // Codex 在 Windows 上按空格拆命令行、不剥引号（实测带引号会 Failed），
    // 所以路径有空格时先换成 8.3 短路径。
    if (/\s/.test(node) || /\s/.test(entry)) {
      throw new Error(
        'hook 路径仍含空格，Codex 在 Windows 上无法执行带引号的命令。请把仓库或 Node.js 换到无空格路径。',
      )
    }
    return `${node} ${entry}`
  }
  return `${JSON.stringify(node)} ${JSON.stringify(entry)}`
}

function installHooks(command) {
  let config = {}
  if (fs.existsSync(hooksFile)) {
    config = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
    if (!fs.existsSync(`${hooksFile}.bak`)) fs.copyFileSync(hooksFile, `${hooksFile}.bak`)
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) config = {}

  let added = 0
  if (!config.hooks || typeof config.hooks !== 'object') config.hooks = {}
  for (const event of HOOK_EVENTS) {
    const groups = Array.isArray(config.hooks[event]) ? config.hooks[event] : (config.hooks[event] = [])
    const present = groups.some((group) =>
      (Array.isArray(group?.hooks) ? group.hooks : []).some(
        (handler) => typeof handler?.command === 'string' && handler.command.includes('hooks' + path.sep + 'agent-notice.mjs'),
      ),
    )
    if (present) continue
    groups.push({
      hooks: [
        {
          type: 'command',
          command,
          ...(process.platform === 'win32' ? { command_windows: command } : {}),
          timeout: 15,
        },
      ],
    })
    added += 1
  }

  fs.mkdirSync(codexHome, { recursive: true })
  fs.writeFileSync(hooksFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return added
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

async function grantTrust() {
  const binary = findCodexBinary()
  if (!binary) return { ok: false, reason: '未找到 codex 可执行文件；可用 CODEX_BIN 指定' }

  const client = startAppServer(binary)
  try {
    await client.request('initialize', {
      clientInfo: { name: 'agent-notice-codex', title: 'Agent Notice', version: daemonIdentity() },
      capabilities: { experimentalApi: true },
    })
    client.notify('initialized', {})

    const list = async () => {
      const result = await client.request('hooks/list', { cwds: [process.cwd()] })
      const found = []
      for (const entry of result?.data ?? []) {
        for (const hook of entry?.hooks ?? []) {
          if (typeof hook?.command === 'string' && hook.command.includes(hookEntry)) found.push(hook)
        }
      }
      return found
    }

    const hooks = await list()
    if (hooks.length === 0) return { ok: false, reason: 'hooks/list 没有返回刚注册的 hook，可能未加载 hooks.json' }
    const untrusted = hooks.filter((hook) => hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified')
    if (untrusted.length === 0) {
      return { ok: true, already: true, count: hooks.length, binary }
    }

    const value = {}
    for (const hook of untrusted) value[hook.key] = { trusted_hash: hook.currentHash }
    await client.request('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }],
      reloadUserConfig: true,
    })

    const after = await list()
    const stillUntrusted = after.filter((hook) => hook.trustStatus !== 'trusted')
    return {
      ok: stillUntrusted.length === 0,
      count: after.length,
      binary,
      reason: stillUntrusted.length ? `${stillUntrusted.length} 个 hook 仍未信任` : undefined,
    }
  } finally {
    try { client.child.kill() } catch {}
  }
}

async function main() {
  const command = hookCommand()
  const added = installHooks(command)
  console.log(`hooks: ${hooksFile}（新增 ${added} 个事件处理器）`)
  console.log(`command: ${command}`)

  const trust = await grantTrust()
  if (trust.ok) {
    console.log(trust.already ? `trust: 已信任（${trust.count} 个 hook）` : `trust: 已授予（${trust.count} 个 hook）`)
  } else {
    console.error(`trust: 未完成 — ${trust.reason}`)
    console.error('Codex 会静默跳过未信任的 hook；修复后再运行一次本脚本。')
    process.exitCode = 1
    return
  }

  console.log('下一步：node setup.mjs（或直接跑一轮会话，首次会自动扫描局域网）')
}

main().catch((error) => {
  console.error(error?.message || error)
  process.exitCode = 1
})
