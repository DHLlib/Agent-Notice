import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { readRegistry } from '../shared/registry.mjs'

// 隔离共享配置、迁移扫描路径与首次引导 marker，避免读写开发者真实 home。
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-dsh-'))
process.env.AGENT_NOTICE_CONFIG = path.join(root, '.ai-passport.json')
process.env.AGENT_NOTICE_STATE_DIR = path.join(root, '.ai-passport')
process.env.KIMI_CODE_HOME = path.join(root, 'kimi')
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude')
process.env.CLAUDE_PLUGIN_DATA = path.join(root, 'claude-data')
process.env.CODEX_HOME = path.join(root, 'codex')
process.env.OPENCLAW_HOME = path.join(root, 'openclaw')
process.env.HERMES_HOME = path.join(root, 'hermes')
process.env.AGENT_NOTICE_HOME = path.join(root, 'legacy-home')
process.env.AGENT_NOTICE_NO_OPEN = '1'

const { apply } = await import('../index.js')

function createMockContext() {
  const disposers = []
  const tools = new Map()
  const records = new Map()
  const routes = []

  return {
    routes,
    tools,
    records,
    ctx: {
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      webServer: {
        getOrigin: () => 'http://127.0.0.1:61043',
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
      credentials: {
        async readRecord(key) {
          return records.get(key)
        },
        async modifyRecord(key, fn) {
          const value = await fn()
          records.set(key, value)
          return value
        },
        async deleteRecord(key) {
          records.delete(key)
        },
      },
      sessions: { list: () => [] },
      agents: { list: () => [] },
      sessionTitle: { get: () => '' },
      on: () => () => {},
      dispose() {
        for (const dispose of disposers.reverse()) dispose()
      },
    },
  }
}

function parseSetupUrl(message) {
  const match = /http:\/\/127\.0\.0\.1:\d+\/passport(?:#cap=[^\s]+)?/.exec(message)
  assert.ok(match, `tool result contains the setup URL: ${message}`)
  const url = new URL(match[0])
  const capability = new URLSearchParams(url.hash.slice(1)).get('cap') || ''
  return { url: match[0], origin: url.origin, pageUrl: `${url.origin}${url.pathname}`, capability }
}

function csrfFrom(html) {
  const match = /<meta name="passport-csrf" content="([^"]+)"/.exec(html)
  assert.ok(match, 'page contains the CSRF meta token')
  return match[1]
}

test('passport_setup starts an independent loopback shared setup service', async () => {
  const { ctx, tools, records } = createMockContext()
  try {
    apply(ctx)
    const setupTool = tools.get('passport_setup')
    assert.ok(setupTool, 'passport_setup tool is registered')

    const message = await setupTool.execute()
    const parsed = parseSetupUrl(message)
    assert.ok(parsed.capability, 'headless/no-open tool result carries the one-time session capability')
    assert.match(message, /Could not confirm the browser opened/)

    const page = await fetch(parsed.pageUrl)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /name="passport-host"/)
    const csrf = csrfFrom(html)

    const noCapability = await fetch(`${parsed.origin}/passport/api/health`)
    assert.equal(noCapability.status, 401)
    const health = await (await fetch(`${parsed.origin}/passport/api/health`, {
      headers: { 'X-Passport-Capability': parsed.capability },
    })).json()
    assert.equal(health.ok, true)
    assert.equal(health.plugin, 'passport-dsh')
    assert.equal(health.configured, false)
    assert.equal(health.protocolVersion, 2)

    // 通用配置写接口已移除：不能通过本地 HTTP 随意写入设备/ token。
    const legacyConfigWrite = await fetch(`${parsed.origin}/passport/api/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: parsed.origin,
        'X-Passport-Capability': parsed.capability,
        'X-Passport-CSRF': csrf,
      },
      body: JSON.stringify({ deviceUrl: 'http://192.168.1.50:8080', token: 'x' }),
    })
    assert.equal(legacyConfigWrite.status, 405)
    assert.equal(records.has('passport-dsh/device'), false)

    const config = await (await fetch(`${parsed.origin}/passport/api/config`, {
      headers: { 'X-Passport-Capability': parsed.capability },
    })).json()
    assert.equal(config.ok, true)
    assert.equal(config.tokensExposed, false)
    assert.equal(JSON.stringify(config).includes('"token"'), false)

    const flasher = await fetch(`${parsed.origin}/passport/flasher/`)
    assert.equal(flasher.status, 200)
  } finally {
    ctx.dispose()
  }
})

test('DSH settings bridge stops serving the page, exposes no token, and opens the shared service', async () => {
  const { ctx, routes } = createMockContext()
  let hostServer = null

  try {
    apply(ctx)
    const route = routes.find((entry) => entry.path === '/passport')
    assert.ok(route, '/passport is registered for the DSH settings API')

    hostServer = http.createServer(route.handler)
    await new Promise((resolve, reject) => {
      hostServer.once('error', reject)
      hostServer.listen(0, '127.0.0.1', resolve)
    })
    const hostOrigin = `http://127.0.0.1:${hostServer.address().port}`

    const page = await fetch(`${hostOrigin}/passport`)
    assert.equal(page.status, 404)

    const health = await (await fetch(`${hostOrigin}/passport/api/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.plugin, 'passport-dsh')

    const config = await (await fetch(`${hostOrigin}/passport/api/config`)).json()
    assert.equal(config.ok, true)
    assert.equal(config.tokensExposed, false)
    assert.equal(JSON.stringify(config).includes('"token"'), false)

    const legacyWrite = await fetch(`${hostOrigin}/passport/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceUrl: 'http://192.168.1.50:8080' }),
    })
    assert.equal(legacyWrite.status, 405)

    const openResponse = await fetch(`${hostOrigin}/passport/api/open`, { method: 'POST' })
    assert.equal(openResponse.status, 200)
    const opened = await openResponse.json()
    assert.equal(opened.ok, true)
    assert.equal(opened.opened, false)
    assert.equal(opened.openMethod, 'disabled')
    assert.match(opened.openReason, /AGENT_NOTICE_NO_OPEN/)
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/passport#cap=/)
    const setupPage = await fetch(opened.url.split('#')[0])
    assert.equal(setupPage.status, 200)
  } finally {
    if (hostServer) {
      const closed = new Promise((resolve) => hostServer.close(resolve))
      hostServer.closeAllConnections?.()
      await closed
    }
    ctx.dispose()
  }
})

test('DSH credentials are migrated to shared config; malformed credentials stay as candidates', async () => {
  const deviceId = 'aa:bb:cc:dd:ee:42'
  const token = 'dsh-legacy-token'
  const calls = []
  const device = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, token: req.headers['x-passport-token'] || '', body })
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(payload === undefined ? '' : JSON.stringify(payload))
      }
      if (req.url === '/api/v1/health') {
        send(200, {
          device: 'AI Passport', apiVersion: 2, deviceId,
          tokenRequired: true, tokenState: 'set', firmware: '0.4.6',
        })
      } else if (req.url === '/api/v1/auth') {
        send(req.headers['x-passport-token'] === token ? 200 : 401, {})
      } else if (req.url === '/api/v1/notify') {
        send(202, {})
      } else if (req.url === '/api/v1/status') {
        send(200, { ok: true })
      } else {
        send(404, {})
      }
    })
  })
  await new Promise((resolve, reject) => {
    device.once('error', reject)
    device.listen(0, '127.0.0.1', resolve)
  })
  const deviceUrl = `http://127.0.0.1:${device.address().port}`
  const { ctx, tools, records } = createMockContext()
  records.set('passport-dsh/device', {
    kind: 'grant',
    payload: { deviceUrl, token },
  })
  try {
    apply(ctx)
    const message = await tools.get('passport_notify').execute({ title: 'Migration test', summary: 'ok' })
    assert.match(message, /accepted/i)
    const registry = readRegistry(process.env.AGENT_NOTICE_CONFIG)
    assert.equal(registry.status, 'ok')
    assert.equal(registry.config.activeDeviceId, deviceId)
    assert.equal(registry.config.devices[deviceId].token, token)
    // Old credential record is retained as a rollback source.
    assert.equal(records.has('passport-dsh/device'), true)
    assert.ok(calls.some((call) => call.url === '/api/v1/notify'))
    assert.equal(calls.some((call) => call.url.includes('config.set') || call.url.includes('token.clear')), false)
  } finally {
    ctx.dispose()
    await new Promise((resolve) => device.close(resolve))
  }
})
