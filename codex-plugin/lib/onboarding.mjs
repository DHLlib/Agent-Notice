// 首次启用插件后的配置页引导（全机器级 marker）。
//
// 页面由共享 setup-server 提供；Codex hook 在 Windows 上通过 WMI 启动后台进程，
// 避免被 hook 的 job 一并杀掉。每个安装身份不再各自弹页；未配置状态下全机器只弹一次。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir, pluginEnv, pluginRoot } from './core.mjs'
import { launchBackground } from './background.mjs'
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

async function waitForServer(timeoutMs = 1800) {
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

export async function maybeOpenSetup() {
  const claim = await claimAutoSetup({ host: 'codex' })
  if (!claim.open) return false
  try {
    const running = existingServer()
    if (running) {
      openSetupUrl(running.url)
      await confirmAutoSetup(claim.claimId, { host: 'codex' })
      return true
    }
    if (!spawnSetupServer()) {
      await releaseAutoSetup(claim.claimId)
      return false
    }
    const ready = await waitForServer()
    if (!ready) return false
    await confirmAutoSetup(claim.claimId, { host: 'codex' })
    return true
  } catch (error) {
    try { await releaseAutoSetup(claim.claimId) } catch {}
    throw error
  }
}
