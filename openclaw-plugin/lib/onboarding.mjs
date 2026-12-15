// 按需启动 OpenClaw 自己的 loopback setup-server（共享 packages/shared 实现）。
// 不把 Gateway 进程当作跨宿主常驻服务；服务空闲 30 分钟后自行退出。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  claimAutoSetup,
  confirmAutoSetup,
  openSetupUrl,
  releaseAutoSetup,
} from '../shared/onboarding.mjs'

export const openclawHome = process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw')
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const dataDir = path.join(openclawHome, 'agent-notice')
const descriptorPath = path.join(dataDir, 'setup-web.json')
const lockPath = path.join(dataDir, 'setup-web.lock')
const setupWebPath = path.join(pluginRoot, 'setup-web.mjs')
const LOCK_STALE_MS = 30_000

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

export function existingSetupServer() {
  try {
    const info = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
    if (isAlive(Number(info.pid)) && typeof info.url === 'string') return info
  } catch {}
  try { fs.rmSync(descriptorPath, { force: true }) } catch {}
  return null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForSetupServer(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = existingSetupServer()
    if (info) return info
    await sleep(100)
  }
  return null
}

function spawnSetupServer({ open = false } = {}) {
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
    const env = { ...process.env, OPENCLAW_HOME: openclawHome }
    const child = spawn(process.execPath, [setupWebPath, ...(open ? ['--open'] : [])], {
      cwd: dataDir,
      detached: true,
      stdio: 'ignore',
      env,
    })
    child.unref()
    return true
  } catch {
    return false
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    fs.rmSync(lockPath, { force: true })
  }
}

/** 确保 setup-server 正在运行并返回描述符（url 含一次性会话能力）。 */
export async function ensureSetupServer({ open = false, timeoutMs = 5000 } = {}) {
  const running = existingSetupServer()
  if (running) {
    if (open) openSetupUrl(running.url)
    return running
  }
  if (!spawnSetupServer({ open })) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const info = existingSetupServer()
      if (info) return info
      await sleep(100)
    }
    return null
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = existingSetupServer()
    if (info) return info
    await sleep(100)
  }
  return null
}

// 全机器级 marker：只有未配置且本机第一次需要引导时自动打开浏览器。
export async function maybeOpenSetup() {
  const claim = await claimAutoSetup({ host: 'openclaw' })
  if (!claim.open) return false
  try {
    const running = existingSetupServer()
    if (running) {
      openSetupUrl(running.url)
      await confirmAutoSetup(claim.claimId, { host: 'openclaw' })
      return true
    }
    if (!spawnSetupServer({ open: true })) {
      await releaseAutoSetup(claim.claimId)
      return false
    }
    const ready = await waitForSetupServer()
    if (!ready) return false
    await confirmAutoSetup(claim.claimId, { host: 'openclaw' })
    return true
  } catch (error) {
    try { await releaseAutoSetup(claim.claimId) } catch {}
    throw error
  }
}
