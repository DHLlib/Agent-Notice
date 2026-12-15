// packages/shared/test/protocol.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createFileConfigStore, normalizeConfig } from '../src/config.mjs'
import { createBoardPusher, normalizeDeviceUrl, pushBoard, pushPresence } from '../src/protocol.mjs'

function withFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null })
    return handler(url, init)
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const okResponse = () => new Response('{"ok":true}', { status: 202 })

test('device URL gets a scheme, the default port and no trailing slash', () => {
  assert.equal(normalizeDeviceUrl('192.168.3.78'), 'http://192.168.3.78:8080')
  assert.equal(normalizeDeviceUrl('http://192.168.3.78:8080/'), 'http://192.168.3.78:8080')
  assert.equal(normalizeDeviceUrl(' https://passport.local/x?y=1#z '), 'https://passport.local:8080/x')
  assert.throws(() => normalizeDeviceUrl(''), /device URL is required/)
  assert.throws(() => normalizeDeviceUrl('ftp://host'), /http/)
})

test('config accepts legacy field names and prefers environment values', () => {
  assert.deepEqual(normalizeConfig({ deviceUrl: '10.0.0.5', token: 't' }), {
    deviceUrl: 'http://10.0.0.5:8080',
    token: 't',
  })
  assert.equal(normalizeConfig({ url: '10.0.0.6' }).deviceUrl, 'http://10.0.0.6:8080')
  assert.equal(normalizeConfig({ device: '10.0.0.7' }).deviceUrl, 'http://10.0.0.7:8080')
  assert.equal(normalizeConfig({}), null)

  process.env.AGENT_NOTICE_DEVICE_URL = '10.9.9.9'
  process.env.AGENT_NOTICE_TOKEN = 'env-token'
  try {
    assert.deepEqual(normalizeConfig({ deviceUrl: '10.0.0.5', token: 'file' }), {
      deviceUrl: 'http://10.9.9.9:8080',
      token: 'env-token',
    })
  } finally {
    delete process.env.AGENT_NOTICE_DEVICE_URL
    delete process.env.AGENT_NOTICE_TOKEN
  }
})

test('config store writes atomically, reads legacy files and clears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-cfg-'))
  const file = path.join(dir, 'nested', 'config.json')
  const legacy = path.join(dir, 'old.json')
  try {
    fs.writeFileSync(legacy, JSON.stringify({ url: '10.1.1.1' }), 'utf8')
    const store = createFileConfigStore({ file, legacyFiles: [legacy] })
    assert.equal(store.load().deviceUrl, 'http://10.1.1.1:8080')

    store.save({ deviceUrl: '10.2.2.2:9000', token: 'abc' })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      deviceUrl: 'http://10.2.2.2:9000',
      token: 'abc',
    })
    assert.deepEqual(store.load(), { deviceUrl: 'http://10.2.2.2:9000', token: 'abc' })

    store.clear()
    assert.equal(fs.existsSync(file), false)
    assert.equal(store.load().deviceUrl, 'http://10.1.1.1:8080')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('pushBoard sends the board with counts and the token header', async () => {
  const { calls, restore } = withFetch(okResponse)
  try {
    const result = await pushBoard(
      { deviceUrl: 'http://10.0.0.1:8080', token: 'secret' },
      { source: 'Test', sessions: [{ id: 'a', state: 'running' }, { id: 'b', state: 'done' }] },
    )
    assert.equal(result.ok, true)
    assert.equal(calls[0].url, 'http://10.0.0.1:8080/api/v1/sessions')
    assert.equal(calls[0].init.headers['X-Passport-Token'], 'secret')
    assert.deepEqual(calls[0].body.counts, { running: 1, done: 1, error: 0, idle: 0, total: 2 })
  } finally {
    restore()
  }
})

test('pushPresence sends only the source heartbeat', async () => {
  const { calls, restore } = withFetch(okResponse)
  try {
    await pushPresence({ deviceUrl: 'http://10.0.0.1:8080', token: '' }, { source: 'Test' })
    assert.deepEqual(calls[0].body, { source: 'Test', presence: true })
    assert.equal('X-Passport-Token' in calls[0].init.headers, false)
  } finally {
    restore()
  }
})

test('pusher reuses presence, but re-sends the full board periodically', async () => {
  const { calls, restore } = withFetch(okResponse)
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const push = createBoardPusher({ source: 'Test', fullResendMs: 60_000 })
    const config = { deviceUrl: 'http://10.0.0.1:8080', token: '' }
    const sessions = [{ id: 'a', state: 'running' }]

    await push(config, sessions)
    assert.equal(calls.at(-1).body.presence, undefined)

    now += 5_000
    await push(config, sessions)
    assert.equal(calls.at(-1).body.presence, true)

    now += 5_000
    await push(config, [...sessions, { id: 'b', state: 'done' }])
    assert.equal(calls.at(-1).body.presence, undefined)
    assert.equal(calls.at(-1).body.sessions.length, 2)

    // 设备可能重启过：即使内容没变，超过窗口也要重发完整看板。
    now += 61_000
    await push(config, [...sessions, { id: 'b', state: 'done' }])
    assert.equal(calls.at(-1).body.presence, undefined)
    assert.equal(calls.at(-1).body.sessions.length, 2)
  } finally {
    Date.now = realNow
    restore()
  }
})

test('a failed full push is retried on the next tick', async () => {
  let fail = true
  const { calls, restore } = withFetch(() => (fail ? new Response('nope', { status: 500 }) : okResponse()))
  try {
    const push = createBoardPusher({ source: 'Test' })
    const config = { deviceUrl: 'http://10.0.0.1:8080', token: '' }
    const sessions = [{ id: 'a', state: 'running' }]

    const first = await push(config, sessions)
    assert.equal(first.ok, false)
    fail = false
    const second = await push(config, sessions)
    assert.equal(second.ok, true)
    // 第一次失败没有记录，所以第二次仍然是完整推送而不是 presence。
    assert.equal(calls.at(-1).body.presence, undefined)
  } finally {
    restore()
  }
})

test('switching the active device invalidates the pusher full-board cache', async () => {
  const { calls, restore } = withFetch(okResponse)
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const push = createBoardPusher({ source: 'Test', fullResendMs: 60_000 })
    const sessions = [{ id: 'a', state: 'running' }]
    const deviceA = { deviceUrl: 'http://10.0.0.1:8080', deviceId: 'aa:bb:cc:dd:ee:01' }
    const deviceB = { deviceUrl: 'http://10.0.0.2:8080', deviceId: 'aa:bb:cc:dd:ee:02' }

    await push(deviceA, sessions)
    assert.equal(calls.at(-1).body.presence, undefined)
    now += 5_000
    await push(deviceA, sessions)
    assert.equal(calls.at(-1).body.presence, true)

    now += 5_000
    await push(deviceB, sessions)
    assert.equal(calls.at(-1).url, 'http://10.0.0.2:8080/api/v1/sessions')
    assert.equal(calls.at(-1).body.presence, undefined)
    assert.equal(calls.at(-1).body.sessions.length, 1)
    now += 5_000
    await push(deviceB, sessions)
    assert.equal(calls.at(-1).body.presence, true)

    now += 5_000
    await push(deviceA, sessions)
    assert.equal(calls.at(-1).body.presence, undefined)
  } finally {
    Date.now = realNow
    restore()
  }
})
