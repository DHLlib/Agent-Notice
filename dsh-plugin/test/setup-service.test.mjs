import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { apply } from '../index.js'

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

test('passport_setup starts an independent loopback setup service', async () => {
  const previousNoOpen = process.env.AGENT_NOTICE_NO_OPEN
  process.env.AGENT_NOTICE_NO_OPEN = '1'
  const { ctx, tools, records } = createMockContext()

  try {
    apply(ctx)
    const setupTool = tools.get('passport_setup')
    assert.ok(setupTool, 'passport_setup tool is registered')

    const message = await setupTool.execute()
    const match = /http:\/\/127\.0\.0\.1:\d+\/passport/.exec(message)
    assert.ok(match, `tool result contains the setup URL: ${message}`)

    const setupUrl = match[0]
    const setupOrigin = new URL(setupUrl).origin

    const page = await fetch(setupUrl)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /name="passport-host"/)

    const health = await (await fetch(`${setupUrl}/api/health`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.plugin, 'passport-dsh')
    assert.equal(health.configured, false)

    const rejected = await fetch(`${setupUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ deviceUrl: 'http://192.168.1.50:8080', token: '' }),
    })
    assert.equal(rejected.status, 403)
    assert.equal(records.has('passport-dsh/device'), false)

    const saved = await fetch(`${setupUrl}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: setupOrigin },
      body: JSON.stringify({ deviceUrl: 'http://192.168.1.50:8080', token: '' }),
    })
    assert.equal(saved.status, 200)
    assert.deepEqual(await saved.json(), {
      ok: true,
      configured: true,
      deviceUrl: 'http://192.168.1.50:8080',
    })

    const configured = await (await fetch(`${setupUrl}/api/health`)).json()
    assert.equal(configured.configured, true)
    assert.equal(configured.deviceUrl, 'http://192.168.1.50:8080')

    const flasher = await fetch(`${setupUrl}/flasher/`)
    assert.equal(flasher.status, 200)
  } finally {
    ctx.dispose()
    if (previousNoOpen === undefined) delete process.env.AGENT_NOTICE_NO_OPEN
    else process.env.AGENT_NOTICE_NO_OPEN = previousNoOpen
  }
})

test('DSH settings API stops serving the page but opens the loopback service', async () => {
  const previousNoOpen = process.env.AGENT_NOTICE_NO_OPEN
  process.env.AGENT_NOTICE_NO_OPEN = '1'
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

    const openResponse = await fetch(`${hostOrigin}/passport/api/open`, { method: 'POST' })
    assert.equal(openResponse.status, 200)
    const opened = await openResponse.json()
    assert.equal(opened.ok, true)
    assert.equal(opened.opened, false)
    assert.match(opened.url, /^http:\/\/127\.0\.0\.1:\d+\/passport$/)

    const setupPage = await fetch(opened.url)
    assert.equal(setupPage.status, 200)
  } finally {
    if (hostServer) {
      const closed = new Promise((resolve) => hostServer.close(resolve))
      hostServer.closeAllConnections?.()
      await closed
    }
    ctx.dispose()
    if (previousNoOpen === undefined) delete process.env.AGENT_NOTICE_NO_OPEN
    else process.env.AGENT_NOTICE_NO_OPEN = previousNoOpen
  }
})
