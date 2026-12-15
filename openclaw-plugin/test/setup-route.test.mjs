import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveSetupUrl } from '../lib/setup-route.mjs'

function tempConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-openclaw-'))
  const file = path.join(dir, 'openclaw.json')
  fs.writeFileSync(file, JSON.stringify(content), 'utf8')
  return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('setup URL follows the Gateway port injected by the service', () => {
  const url = resolveSetupUrl({ env: { OPENCLAW_GATEWAY_PORT: '19001' } })
  assert.equal(url, 'http://127.0.0.1:19001/passport')
})

test('setup URL falls back to gateway.port in the config file', () => {
  const { file, cleanup } = tempConfig({ gateway: { port: 18790 } })
  try {
    assert.equal(resolveSetupUrl({ env: {}, configFile: file }), 'http://127.0.0.1:18790/passport')
  } finally {
    cleanup()
  }
})

test('environment wins over the config file', () => {
  const { file, cleanup } = tempConfig({ gateway: { port: 18790 } })
  try {
    const url = resolveSetupUrl({ env: { OPENCLAW_GATEWAY_PORT: '19002' }, configFile: file })
    assert.equal(url, 'http://127.0.0.1:19002/passport')
  } finally {
    cleanup()
  }
})

test('missing or broken config still yields the default gateway port', () => {
  assert.equal(resolveSetupUrl({ env: {}, configFile: 'Z:\\nope\\openclaw.json' }), 'http://127.0.0.1:18789/passport')
  assert.equal(resolveSetupUrl({ env: {} }), 'http://127.0.0.1:18789/passport')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-openclaw-bad-'))
  const file = path.join(dir, 'openclaw.json')
  fs.writeFileSync(file, '{ not json', 'utf8')
  try {
    assert.equal(resolveSetupUrl({ env: {}, configFile: file }), 'http://127.0.0.1:18789/passport')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Gateway does not expose a /passport redirect that would leak the setup capability', () => {
  const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.equal(indexSource.includes('registerHttpRoute'), false)
  assert.equal(indexSource.includes("path: '/passport'"), false)
  const routeSource = fs.readFileSync(new URL('../lib/setup-route.mjs', import.meta.url), 'utf8')
  assert.equal(routeSource.includes('createSetupRedirectRoute'), false)
  assert.equal(routeSource.includes('cap='), false)
})
