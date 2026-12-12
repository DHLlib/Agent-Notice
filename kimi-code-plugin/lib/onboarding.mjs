import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
  dataDir,
  kimiHome,
  onboardingMarkerPath,
  pluginRoot,
} from './core.mjs'

const descriptorPath = path.join(dataDir, 'setup-web.json')
const markerPath = onboardingMarkerPath
const lockPath = path.join(dataDir, 'setup-web.lock')
const setupWebPath = path.join(pluginRoot, 'setup-web.mjs')
const installedJsonPath = path.join(kimiHome, 'plugins', 'installed.json')
const LOCK_STALE_MS = 30_000
const NO_OPEN = process.env.AGENT_NOTICE_NO_OPEN === '1'

function pluginVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginRoot, 'kimi.plugin.json'), 'utf8')).version || '0'
  } catch {
    return '0'
  }
}

function installIdentity() {
  try {
    const installed = JSON.parse(fs.readFileSync(installedJsonPath, 'utf8'))
    const entry = Array.isArray(installed.plugins)
      ? installed.plugins.find((plugin) => plugin?.id === 'agent-notice')
      : null
    if (entry?.installedAt) return `install:${entry.installedAt}:version:${pluginVersion()}`
  } catch {}
  return `version:${pluginVersion()}`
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

function alreadyShown() {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    return Boolean(marker.shownAt) && marker.installId === installIdentity()
  } catch {
    return false
  }
}

function markShown() {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(markerPath, JSON.stringify({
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

export function openExistingSetup() {
  const running = existingServer()
  if (!running) return null
  openBrowser(running.url)
  return running.url
}
