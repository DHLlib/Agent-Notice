import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  dataDir,
  kimiHome,
  loadConfig,
  onboardingMarkerPath,
  pluginRoot,
} from './core.mjs'

const descriptorPath = path.join(dataDir, 'setup-web.json')
const markerPath = onboardingMarkerPath
const lockPath = path.join(dataDir, 'setup-web.lock')
const setupWebPath = path.join(pluginRoot, 'setup-web.mjs')
const LOCK_STALE_MS = 30_000
const NO_OPEN = process.env.AGENT_NOTICE_NO_OPEN === '1'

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

function existingServer() {
  try {
    const info = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'))
    if (isAlive(Number(info.pid)) && typeof info.url === 'string') return info
  } catch {}
  try { fs.rmSync(descriptorPath, { force: true }) } catch {}
  return null
}

function alreadyShown() {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    return Boolean(marker.shownAt)
  } catch {
    return false
  }
}

function markShown() {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(markerPath, JSON.stringify({
    shownAt: new Date().toISOString(),
    version: '0.1.4',
  }, null, 2))
}

export function maybeOpenSetup() {
  if (loadConfig()) return false
  if (alreadyShown()) return false

  const running = existingServer()
  if (running) {
    openBrowser(running.url)
    markShown()
    return true
  }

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
    markShown()
    return true
  } finally {
    try { fs.closeSync(lockFd) } catch {}
    fs.rmSync(lockPath, { force: true })
  }
}
