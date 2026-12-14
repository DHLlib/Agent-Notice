// 首次启用插件后的配置页引导。
//
// Codex 插件没有页面宿主，也没有斜杠命令；所以像 Kimi / Claude 一样，在第一次
// SessionStart 时后台启动 shared/setup-server（页面是 build.mjs 生成的 setup-page），
// 由系统浏览器打开 /passport。每个安装身份只自动打开一次，之后可以用
// `node <plugin>/setup-web.mjs --open` 手动重开（MCP 工具是后续的正式入口）。
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { dataDir, onboardingMarkerPath, pluginEnv, pluginRoot } from './core.mjs'
import { launchBackground } from './background.mjs'

const descriptorPath = path.join(dataDir, 'setup-web.json')
const lockPath = path.join(dataDir, 'setup-web.lock')
const setupWebPath = path.join(pluginRoot, 'setup-web.mjs')
const LOCK_STALE_MS = 30_000
const NO_OPEN = process.env.AGENT_NOTICE_NO_OPEN === '1'

function pluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), 'utf8'))
    return manifest.version || '0'
  } catch {
    return '0'
  }
}

function installIdentity() {
  let mtime = 0
  try { mtime = Math.floor(fs.statSync(pluginRoot).mtimeMs) } catch {}
  // 版本升级或同版本重装（目录时间变化）都算一次新的安装。
  return `version:${pluginVersion()}:mtime:${mtime}`
}

function openBrowser(url) {
  if (NO_OPEN) return
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
  } catch {}
}

function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readDescriptor() {
  try {
    return JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function terminateProcess(pid) {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {}
    return
  }
  try { process.kill(pid) } catch {}
}

export async function replaceSetupService() {
  const old = readDescriptor()
  const oldPid = Number(old?.pid)
  if (oldPid) {
    terminateProcess(oldPid)
    await sleep(500)
  }
  try { fs.rmSync(descriptorPath, { force: true }) } catch {}
  return { started: spawnSetupServer() }
}

function existingServer() {
  try {
    const info = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
    if (isAlive(Number(info.pid)) && typeof info.url === 'string') return info
  } catch {}
  try { fs.rmSync(descriptorPath, { force: true }) } catch {}
  return null
}

function spawnSetupServer() {
  fs.mkdirSync(dataDir, { recursive: true })
  let lockFd
  try {
    lockFd = fs.openSync(lockPath, 'wx')
    fs.writeFileSync(lockFd, String(process.pid))
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs
        if (age > LOCK_STALE_MS) fs.rmSync(lockPath, { force: true })
      } catch {}
    }
    return false
  }

  try {
    return launchBackground({
      name: 'setup-web',
      scriptPath: setupWebPath,
      args: ['--open'],
      directory: dataDir,
      env: pluginEnv(),
    }) !== 0
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    fs.rmSync(lockPath, { force: true })
  }
}

function alreadyShown() {
  try {
    const marker = JSON.parse(fs.readFileSync(onboardingMarkerPath, 'utf8'))
    return Boolean(marker.shownAt) && marker.installId === installIdentity()
  } catch {
    return false
  }
}

function markShown() {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(onboardingMarkerPath, JSON.stringify({
    shownAt: new Date().toISOString(),
    installId: installIdentity(),
    version: pluginVersion(),
  }, null, 2))
}

export function maybeOpenSetup() {
  if (alreadyShown()) return false

  const running = existingServer()
  if (running) {
    openBrowser(running.url)
    markShown()
    return true
  }

  if (!spawnSetupServer()) return false
  markShown()
  return true
}
