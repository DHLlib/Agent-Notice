#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  configPath,
  loadConfig,
  normalizeDeviceUrl,
  pluginRoot,
  saveConfig,
} from './lib/core.mjs'

const PAGE_ROOT = path.join(pluginRoot, 'setup-page')
const DEFAULT_PORT = 8787
const MAX_BODY = 16 * 1024

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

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

async function handleApi(request, response, pathname) {
  if (pathname === '/passport/api/health' && request.method === 'GET') {
    const config = loadConfig()
    sendJson(response, 200, {
      ok: true,
      version: '0.1.1',
      configured: Boolean(config),
      deviceUrl: config?.deviceUrl || '',
    })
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

  return false
}

async function handleRequest(request, response) {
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
    console.log(`Agent Notice setup page: http://127.0.0.1:${port}/passport`)
    console.log('Use Chrome or Edge on this computer; Web Serial requires localhost.')
  })
}

listen(requestedPort, 10)
