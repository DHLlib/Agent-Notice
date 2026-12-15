import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.CLAUDE_PLUGIN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-claude-data-'))
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-claude-home-'))
const { applyHook, buildSessions, daemonIdentity, loadConfig, normalizeDeviceUrl, pluginStillInstalled } = await import('../lib/core.mjs')

function blank() {
  return { version: 1, updatedAt: 0, sessions: {} }
}

test('Claude Code lifecycle events update the board state', () => {
  const state = blank()
  const base = {
    session_id: 's1',
    cwd: 'D:\\Project\\Demo\\login-page',
  }

  applyHook(state, { ...base, hook_event_name: 'SessionStart' })
  assert.equal(state.sessions.s1.state, 'idle')

  applyHook(state, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '把登录页改成左右分栏' })
  assert.equal(state.sessions.s1.state, 'running')
  assert.equal(state.sessions.s1.session, '把登录页改成左右分栏')

  applyHook(state, { ...base, hook_event_name: 'Stop' })
  assert.equal(state.sessions.s1.state, 'done')

  applyHook(state, { ...base, hook_event_name: 'StopFailure', error: 'provider_error' })
  assert.equal(state.sessions.s1.state, 'error')

  applyHook(state, { ...base, hook_event_name: 'SessionEnd' })
  assert.equal(state.sessions.s1, undefined)
})

test('the first user prompt becomes the label and is truncated to 11 characters', () => {
  const state = blank()
  applyHook(state, {
    hook_event_name: 'SessionStart',
    session_id: 's2',
    cwd: 'D:\\Project\\Demo\\app',
  })
  applyHook(state, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 's2',
    prompt: '这是第一段真正的用户输入，应该被截断',
    cwd: 'D:\\Project\\Demo\\app',
  })
  applyHook(state, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 's2',
    prompt: '第二段不应该覆盖',
    cwd: 'D:\\Project\\Demo\\app',
  })
  assert.equal(Array.from(state.sessions.s2.session).length, 11)
  assert.equal(state.sessions.s2.session, '这是第一段真正的用户输')
})

test('SessionStart session_title wins over the first prompt', () => {
  const state = blank()
  const base = {
    session_id: 'titled',
    cwd: 'D:\\Project\\Demo\\login-page',
  }

  applyHook(state, { ...base, hook_event_name: 'SessionStart', session_title: '登录页布局' })
  assert.equal(state.sessions.titled.session, '登录页布局')
  assert.equal(state.sessions.titled.labelSource, 'title')

  applyHook(state, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '把登录页改成左右分栏' })
  assert.equal(state.sessions.titled.session, '登录页布局')

  applyHook(state, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '第二条用户输入' })
  assert.equal(state.sessions.titled.session, '登录页布局')
})

test('sessions are grouped by project and SessionEnd removes one', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'a', cwd: 'D:\\Project\\A' })
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'b', cwd: 'D:\\Project\\B' })
  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'a', cwd: 'D:\\Project\\A', prompt: '任务 A' })
  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'b', cwd: 'D:\\Project\\B', prompt: '任务 B' })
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
  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'idle', cwd: 'D:\\Project\\idle', prompt: '开始' })
  assert.equal(buildSessions(state).length, 1)
  applyHook(state, { hook_event_name: 'Stop', session_id: 'idle', cwd: 'D:\\Project\\idle' })
  assert.equal(buildSessions(state).length, 1)
})

test('object and array prompts become text, never [object Object]', () => {
  const state = blank()
  applyHook(state, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 's3',
    prompt: [{ type: 'text', text: '修复支付回调' }, { type: 'text', text: '重复入账' }],
    cwd: 'D:\\Project\\Demo\\payments',
  })
  assert.equal(state.sessions.s3.session, '修复支付回调重复入账')
  assert.ok(!state.sessions.s3.session.includes('object'))
})

test('an injected title is ignored so it cannot become the label', () => {
  const state = blank()
  applyHook(state, {
    hook_event_name: 'SessionStart',
    session_id: 'injected',
    session_title: 'You are a software engineering expert',
    cwd: 'D:\\Project\\Demo',
  })
  applyHook(state, {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'injected',
    prompt: '修复登录回调',
    cwd: 'D:\\Project\\Demo',
  })
  assert.equal(state.sessions.injected.session, '修复登录回调')
})

test('daemon guard follows the installed plugin manifest', () => {
  assert.equal(pluginStillInstalled(), true)
})

test('daemon identity tracks the plugin manifest version', () => {
  assert.match(daemonIdentity(), /^\d+\.\d+\.\d+$/)
})

test('device URL gets an explicit port', () => {
  assert.equal(normalizeDeviceUrl('192.168.1.20'), 'http://192.168.1.20:8080')
  assert.equal(normalizeDeviceUrl('http://192.168.1.20:8080/'), 'http://192.168.1.20:8080')
})

test('loadConfig reads the shared active device and never mixes a URL-only env override with the file token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-claude-shared-'))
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
    assert.equal(loadConfig().token, 'shared-token')
    assert.equal(loadConfig().deviceId, '98:c3:77:f6:dd:a8')
    process.env.AGENT_NOTICE_DEVICE_URL = 'http://10.9.9.9:8080'
    assert.equal(loadConfig(), null)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
