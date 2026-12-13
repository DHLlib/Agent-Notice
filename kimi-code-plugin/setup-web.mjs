#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  clearConfig,
  configPath,
  dataDir,
  loadConfig,
  normalizeDeviceUrl,
  pluginRoot,
  saveConfig,
} from './lib/core.mjs'

const PAGE_ROOT = path.join(pluginRoot, 'setup-page')
const DEFAULT_PORT = 8787
const MAX_BODY = 16 * 1024
const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const DESCRIPTOR_PATH = path.join(dataDir, 'setup-web.json')
const OPEN_BROWSER = process.argv.includes('--open') && process.env.AGENT_NOTICE_NO_OPEN !== '1'

let lastActivity = Date.now()
let shutdownTimer = null

function touchActivity() {
  lastActivity = Date.now()
  if (shutdownTimer) {
    clearTimeout(shutdownTimer)
    shutdownTimer = null
  }
}

function scheduleShutdown(delayMs) {
  if (shutdownTimer) clearTimeout(shutdownTimer)
  shutdownTimer = setTimeout(() => {
    cleanupDescriptor()
    process.exit(0)
  }, delayMs)
}

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

function openBrowser(url) {
  if (!OPEN_BROWSER) return
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    // A headless environment can still use the printed URL.
  }
}

function writeDescriptor(port) {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(DESCRIPTOR_PATH, JSON.stringify({
    pid: process.pid,
    url: `http://127.0.0.1:${port}/passport`,
    port,
    startedAt: new Date().toISOString(),
  }, null, 2))
}

function cleanupDescriptor() {
  try {
    const current = JSON.parse(fs.readFileSync(DESCRIPTOR_PATH, 'utf8'))
    if (Number(current.pid) === process.pid) fs.rmSync(DESCRIPTOR_PATH, { force: true })
  } catch {}
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanupDescriptor()
    process.exit(0)
  })
}
process.on('exit', cleanupDescriptor)

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8'
  if (file.endsWith('.css')) return 'text/css; charset=utf-8'
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8'
  return 'application/octet-stream'
}

function serveFile(response, file) {
  try {
    const data = fs.readFileSync(path.join(PAGE_ROOT, file))
    response.writeHead(200, {
      'Content-Type': contentType(file),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    })
    response.end(data)
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('not found')
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > MAX_BODY) {
        reject(new Error('body too large'))
        request.destroy()
      }
    })
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch (error) { reject(error) }
    })
    request.on('error', reject)
  })
}

async function probeDevice(config) {
  if (!config?.deviceUrl) return { configured: false, online: false }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 1500)
  try {
    const response = await fetch(`${config.deviceUrl}/api/v1/health`, { signal: controller.signal })
    const health = await response.json().catch(() => ({}))
    return {
      configured: true,
      online: response.ok && health.device === 'AI Passport',
      deviceUrl: config.deviceUrl,
      firmware: health.firmware || '',
      wifi: Boolean(health.wifi),
    }
  } catch (error) {
    return { configured: true, online: false, deviceUrl: config.deviceUrl, error: error?.message || String(error) }
  } finally {
    clearTimeout(timeout)
  }
}

async function handleApi(request, response, pathname) {
  if (pathname === '/passport/api/health' && request.method === 'GET') {
    const config = loadConfig()
    sendJson(response, 200, {
      ok: true,
      version: '0.1.18',
      configured: Boolean(config),
      deviceUrl: config?.deviceUrl || '',
    })
    return true
  }

  if (pathname === '/passport/api/device' && request.method === 'GET') {
    const result = await probeDevice(loadConfig())
    sendJson(response, 200, { ok: true, ...result })
    return true
  }

  if (pathname === '/passport/api/close' && request.method === 'POST') {
    sendJson(response, 200, { ok: true })
    scheduleShutdown(3000)
    return true
  }

  if (pathname === '/passport/api/config' && request.method === 'POST') {
    try {
      const body = await readJson(request)
      const deviceUrl = normalizeDeviceUrl(body.deviceUrl)
      const token = typeof body.token === 'string' ? body.token.trim() : ''
      saveConfig({ deviceUrl, token })
      sendJson(response, 200, { ok: true, deviceUrl, configPath })
    } catch (error) {
      sendJson(response, 400, { ok: false, error: error?.message || String(error) })
    }
    return true
  }

  if (pathname === '/passport/api/clear' && request.method === 'POST') {
    try {
      clearConfig()
      sendJson(response, 200, { ok: true, configured: false })
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error?.message || String(error) })
    }
    return true
  }

  return false
}

async function handleRequest(request, response) {
  touchActivity()
  try {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname
    if (await handleApi(request, response, pathname)) return

    if (pathname === '/') {
      response.writeHead(302, { Location: '/passport' })
      response.end()
      return
    }
    if (pathname === '/passport' || pathname === '/passport/') {
      serveFile(response, 'index.html')
      return
    }
    if (pathname === '/passport/app.js') {
      serveFile(response, 'app.js')
      return
    }
    if (pathname === '/passport/style.css') {
      serveFile(response, 'style.css')
      return
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('not found')
  } catch (error) {
    sendJson(response, 500, { ok: false, error: error?.message || String(error) })
  }
}

const requestedPort = Number(argValue('--port')) || DEFAULT_PORT

function listen(port, attemptsLeft) {
  const server = http.createServer(handleRequest)
  server.once('error', (error) => {
    if (error?.code === 'EADDRINUSE' && attemptsLeft > 0) {
      server.close()
      listen(port + 1, attemptsLeft - 1)
      return
    }
    console.error(`Setup page failed: ${error.message}`)
    process.exitCode = 1
  })
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/passport`
    writeDescriptor(port)
    touchActivity()
    setInterval(() => {
      if (Date.now() - lastActivity > IDLE_TIMEOUT_MS) {
        cleanupDescriptor()
        process.exit(0)
      }
    }, 60_000).unref()
    console.log(`Agent Notice setup page: ${url}`)
    console.log('The background service stops when the page closes or after 30 minutes idle.')
    openBrowser(url)
  })
}

listen(requestedPort, 10)
