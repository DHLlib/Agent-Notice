import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { dataDir, kimiHome, pluginRoot } from './core.mjs'
import {
  claimAutoSetup,
  confirmAutoSetup,
  openSetupUrl,
  releaseAutoSetup,
} from '../shared/onboarding.mjs'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForServer(timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const running = existingServer()
    if (running) return running
    await sleep(100)
  }
  return null
}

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
    const child = spawn(process.execPath, [setupWebPath, '--open'], {
      cwd: dataDir,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        KIMI_CODE_HOME: kimiHome,
        AGENT_NOTICE_HOME: dataDir,
      },
    })
    child.unref()
    return true
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    fs.rmSync(lockPath, { force: true })
  }
}

// 全机器级 marker：多个宿主同时安装时，只有第一个在未配置状态下自动弹页。
export async function maybeOpenSetup() {
  const claim = await claimAutoSetup({ host: 'kimi' })
  if (!claim.open) return false
  try {
    const running = existingServer()
    if (running) {
      openSetupUrl(running.url)
      await confirmAutoSetup(claim.claimId, { host: 'kimi' })
      return true
    }
    if (!spawnSetupServer()) {
      await releaseAutoSetup(claim.claimId)
      return false
    }
    const ready = await waitForServer()
    if (!ready) {
      // 保留 pending claim，由 TTL 回收；不要在服务未确认可用时写 shownAt。
      return false
    }
    await confirmAutoSetup(claim.claimId, { host: 'kimi' })
    return true
  } catch (error) {
    try { await releaseAutoSetup(claim.claimId) } catch {}
    throw error
  }
}

export function openExistingSetup() {
  const running = existingServer()
  if (!running) return null
  openSetupUrl(running.url)
  return running.url
}
