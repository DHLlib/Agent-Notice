import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.AGENT_NOTICE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-test-'))
process.env.KIMI_CODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-kimi-'))
const { applyHook, buildSessions, daemonIdentity, loadConfig, normalizeDeviceUrl, pluginStillInstalled, refreshSessionTitles } = await import('../lib/core.mjs')

function blank() {
  return { version: 1, updatedAt: 0, sessions: {} }
}

test('state transitions follow Kimi Code events', () => {
  const state = blank()
  const base = {
    session_id: 's1',
    cwd: 'D:\\Project\\Demo\\login-page',
  }

  applyHook(state, { ...base, hook_event_name: 'SessionStart' })
  assert.equal(state.sessions.s1.state, 'idle')

  applyHook(state, { ...base, hook_event_name: 'TurnStarted', prompt: '把登录页改成左右分栏' })
  assert.equal(state.sessions.s1.state, 'running')
  assert.equal(state.sessions.s1.session, '把登录页改成左右分栏')

  applyHook(state, { ...base, hook_event_name: 'Stop' })
  assert.equal(state.sessions.s1.state, 'done')

  applyHook(state, { ...base, hook_event_name: 'StopFailure', error: 'provider_error' })
  assert.equal(state.sessions.s1.state, 'error')

  applyHook(state, { ...base, hook_event_name: 'Interrupt' })
  assert.equal(state.sessions.s1.state, 'idle')
})

test('state keeps the first prompt and truncates to 11 characters', () => {
  const state = blank()
  applyHook(state, {
    hook_event_name: 'SessionStart',
    session_id: 's2',
    cwd: 'D:\\Project\\Demo\\app',
  })
  applyHook(state, {
    hook_event_name: 'TurnStarted',
    session_id: 's2',
    prompt: '这是第一段真正的用户输入，应该被截断',
    cwd: 'D:\\Project\\Demo\\app',
  })
  applyHook(state, {
    hook_event_name: 'TurnStarted',
    session_id: 's2',
    prompt: '第二段不应该覆盖',
    cwd: 'D:\\Project\\Demo\\app',
  })
  assert.equal(Array.from(state.sessions.s2.session).length, 11)
  assert.equal(state.sessions.s2.session, '这是第一段真正的用户输')
})

test('sessions are grouped by project and SessionEnd removes one', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'a', cwd: 'D:\\Project\\A' })
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'b', cwd: 'D:\\Project\\B' })
  applyHook(state, { hook_event_name: 'TurnStarted', session_id: 'a', cwd: 'D:\\Project\\A', prompt: '任务 A' })
  applyHook(state, { hook_event_name: 'TurnStarted', session_id: 'b', cwd: 'D:\\Project\\B', prompt: '任务 B' })
  applyHook(state, { hook_event_name: 'Stop', session_id: 'b', cwd: 'D:\\Project\\B' })

  const board = buildSessions(state)
  assert.equal(board.length, 2)
  assert.deepEqual(new Set(board.map((session) => session.id)), new Set(['a', 'b']))

  applyHook(state, { hook_event_name: 'SessionEnd', session_id: 'a', cwd: 'D:\\Project\\A' })
  assert.equal(buildSessions(state).length, 1)
  assert.equal(buildSessions(state)[0].id, 'b')
})

test('idle sessions are hidden from the board', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'idle', cwd: 'D:\\Project\\idle' })
  assert.equal(buildSessions(state).length, 0)
  applyHook(state, { hook_event_name: 'TurnStarted', session_id: 'idle', cwd: 'D:\\Project\\idle', prompt: '开始' })
  assert.equal(buildSessions(state).length, 1)
  applyHook(state, { hook_event_name: 'Interrupt', session_id: 'idle', cwd: 'D:\\Project\\idle' })
  assert.equal(buildSessions(state).length, 0)
})

test('object and array prompts become text, never [object Object]', () => {
  const state = blank()
  applyHook(state, {
    hook_event_name: 'TurnStarted',
    session_id: 's3',
    prompt: [{ type: 'text', text: '修复支付回调' }, { type: 'text', text: '重复入账' }],
    cwd: 'D:\\Project\\Demo\\payments',
  })
  assert.equal(state.sessions.s3.session, '修复支付回调重复入账')
  assert.ok(!state.sessions.s3.session.includes('object'))
})

test('session title wins over the first prompt and replaces a prompt label later', () => {
  const state = blank()
  const base = {
    session_id: 'titled',
    cwd: 'D:\\Project\\Demo\\login-page',
  }

  applyHook(state, { ...base, hook_event_name: 'SessionStart' })
  applyHook(state, { ...base, hook_event_name: 'TurnStarted', prompt: '把登录页改成左右分栏' })
  assert.equal(state.sessions.titled.session, '把登录页改成左右分栏')

  applyHook(state, { ...base, hook_event_name: 'SessionHeartbeat', session_title: '登录页布局' })
  assert.equal(state.sessions.titled.session, '登录页布局')
  assert.equal(state.sessions.titled.labelSource, 'title')

  applyHook(state, { ...base, hook_event_name: 'TurnStarted', prompt: '第二条用户输入' })
  assert.equal(state.sessions.titled.session, '登录页布局')
})

test('Kimi session state title wins over a stale hook title', () => {
  const id = 'session_state_title'
  const dir = path.join(process.env.KIMI_CODE_HOME, 'sessions', 'wd_demo', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ id, title: '测试' }))

  const state = blank()
  applyHook(state, {
    hook_event_name: 'SessionStart',
    session_id: id,
    session_title: '/agent-notice:setup',
    cwd: 'D:\\Project\\Demo',
  })
  assert.equal(state.sessions[id].session, '测试')
  assert.equal(state.sessions[id].labelSource, 'title')

  state.sessions[id].session = '/agent-noti'
  refreshSessionTitles(state)
  assert.equal(state.sessions[id].session, '测试')
})

test('subagent turn prompts do not replace the user label', () => {
  const state = blank()
  const base = {
    session_id: 'sub',
    session_title: '塔防小游戏',
    cwd: 'D:\\Project\\BGYJ',
  }

  applyHook(state, { ...base, hook_event_name: 'TurnStarted', origin_kind: 'task',
    prompt: 'You are a software engineering expert with many years of programming experience.' })
  assert.equal(state.sessions.sub.state, 'running')
  assert.equal(state.sessions.sub.session, '塔防小游戏')

  applyHook(state, { ...base, hook_event_name: 'UserPromptSubmit', origin_kind: 'user',
    prompt: '做一个塔防小游戏' })
  assert.equal(state.sessions.sub.session, '塔防小游戏')
})

test('an injected label is repaired from the session title', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'repair',
    session_title: '塔防小游戏', cwd: 'D:\\Project\\BGYJ' })
  state.sessions.repair.session = 'You are a s'
  state.sessions.repair.labelSource = 'prompt'

  applyHook(state, { hook_event_name: 'SessionHeartbeat', session_id: 'repair',
    session_title: '塔防小游戏', cwd: 'D:\\Project\\BGYJ' })
  assert.equal(state.sessions.repair.session, '塔防小游戏')
  assert.equal(state.sessions.repair.labelSource, 'title')
})

test('daemon install guard follows installed.json', () => {
  const installed = path.join(process.env.KIMI_CODE_HOME, 'plugins', 'installed.json')
  fs.mkdirSync(path.dirname(installed), { recursive: true })

  fs.writeFileSync(installed, JSON.stringify({
    version: 1,
    plugins: [{ id: 'agent-notice', enabled: true }],
  }))
  assert.equal(pluginStillInstalled(), true)

  fs.writeFileSync(installed, JSON.stringify({
    version: 1,
    plugins: [{ id: 'agent-notice', enabled: false }],
  }))
  assert.equal(pluginStillInstalled(), false)

  fs.writeFileSync(installed, JSON.stringify({ version: 1, plugins: [] }))
  assert.equal(pluginStillInstalled(), false)
})

test('daemon identity includes the plugin version and install identity', () => {
  const installed = path.join(process.env.KIMI_CODE_HOME, 'plugins', 'installed.json')
  fs.mkdirSync(path.dirname(installed), { recursive: true })

  fs.writeFileSync(installed, JSON.stringify({
    version: 1,
    plugins: [{ id: 'agent-notice', enabled: true, installedAt: '2026-01-01T00:00:00.000Z' }],
  }))
  const first = daemonIdentity()
  assert.match(first, /^\d+\.\d+\.\d+:/)
  assert.match(first, /2026-01-01T00:00:00\.000Z$/)

  fs.writeFileSync(installed, JSON.stringify({
    version: 1,
    plugins: [{ id: 'agent-notice', enabled: true, installedAt: '2026-01-02T00:00:00.000Z' }],
  }))
  assert.notEqual(daemonIdentity(), first)
})

test('device URL gets an explicit port', () => {
  assert.equal(normalizeDeviceUrl('192.168.1.20'), 'http://192.168.1.20:8080')
  assert.equal(normalizeDeviceUrl('http://192.168.1.20:8080/'), 'http://192.168.1.20:8080')
})

test('loadConfig reads the shared active device and never mixes a URL-only env override with the file token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-kimi-shared-'))
  const previous = {
    AGENT_NOTICE_CONFIG: process.env.AGENT_NOTICE_CONFIG,
    AGENT_NOTICE_STATE_DIR: process.env.AGENT_NOTICE_STATE_DIR,
    AGENT_NOTICE_DEVICE_URL: process.env.AGENT_NOTICE_DEVICE_URL,
    AGENT_NOTICE_TOKEN: process.env.AGENT_NOTICE_TOKEN,
  }
  try {
    process.env.AGENT_NOTICE_CONFIG = path.join(dir, '.ai-passport.json')
    process.env.AGENT_NOTICE_STATE_DIR = path.join(dir, '.ai-passport')
    delete process.env.AGENT_NOTICE_DEVICE_URL
    delete process.env.AGENT_NOTICE_TOKEN
    fs.writeFileSync(process.env.AGENT_NOTICE_CONFIG, JSON.stringify({
      version: 1,
      activeDeviceId: '98:c3:77:f6:dd:a8',
      devices: {
        '98:c3:77:f6:dd:a8': { deviceUrl: 'http://10.0.0.5:8080', token: 'shared-token' },
      },
    }), 'utf8')
    assert.deepEqual(loadConfig(), {
      deviceUrl: 'http://10.0.0.5:8080',
      token: 'shared-token',
      deviceId: '98:c3:77:f6:dd:a8',
      firmware: '',
      source: 'registry',
      override: false,
    })
    process.env.AGENT_NOTICE_DEVICE_URL = 'http://10.9.9.9:8080'
    // 半截覆盖（只有 URL 没有 token）视为未配置，不能借用文件里的 token。
    assert.equal(loadConfig(), null)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
