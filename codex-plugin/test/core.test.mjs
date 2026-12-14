import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.AGENT_NOTICE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-codex-data-'))
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-codex-home-'))
const { applyHook, buildSessions, daemonIdentity, normalizeDeviceUrl, pluginStillInstalled } = await import('../lib/core.mjs')
const { stripAgentNoticeSections, removeLegacyAgentNoticeHandlers } = await import('../lib/cleanup.mjs')

function blank() {
  return { version: 1, updatedAt: 0, sessions: {} }
}

test('Codex lifecycle events update the board state', () => {
  const state = blank()
  const base = { session_id: 's1', cwd: 'D:\\Project\\Demo\\login-page' }

  applyHook(state, { ...base, hook_event_name: 'SessionStart' })
  assert.equal(state.sessions.s1.state, 'idle')

  applyHook(state, { ...base, hook_event_name: 'UserPromptSubmit', prompt: '把登录页改成左右分栏的布局' })
  assert.equal(state.sessions.s1.state, 'running')
  assert.equal(state.sessions.s1.session, '把登录页改成左右分栏的')

  applyHook(state, { ...base, hook_event_name: 'Stop' })
  assert.equal(state.sessions.s1.state, 'done')

  applyHook(state, { ...base, hook_event_name: 'Interrupt' })
  assert.equal(state.sessions.s1.state, 'idle')
})

test('the first user prompt becomes the label and is truncated to 11 characters', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 's2', cwd: 'D:\\Project\\Demo\\app' })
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

test('a session without a prompt keeps the id placeholder label', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'abcdef0123456', cwd: 'D:\\Project\\Demo\\app' })
  assert.equal(state.sessions.abcdef0123456.session, '#abcdef01')
  assert.equal(state.sessions.abcdef0123456.labelSource, 'id')
})

test('project name uses the last path segment for both Windows and POSIX paths', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'w', prompt: 'p', cwd: 'D:\\Project\\Demo\\win-proj' })
  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'u', prompt: 'p', cwd: '/home/me/posix-proj' })
  assert.equal(state.sessions.w.project, 'win-proj')
  assert.equal(state.sessions.u.project, 'posix-proj')
})

test('idle sessions never reach the board snapshot', () => {
  const state = blank()
  applyHook(state, { hook_event_name: 'SessionStart', session_id: 'i1', cwd: 'D:\\Project\\Demo\\app' })
  assert.deepEqual(buildSessions(state), [])

  applyHook(state, { hook_event_name: 'UserPromptSubmit', session_id: 'i1', prompt: '跑测试', cwd: 'D:\\Project\\Demo\\app' })
  assert.equal(buildSessions(state).length, 1)
})

test('daemon identity follows the package version', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(daemonIdentity(), manifest.version)
  assert.equal(pluginStillInstalled(), true)
  assert.equal(normalizeDeviceUrl('192.168.1.20:8080'), 'http://192.168.1.20:8080')
})

test('the Codex plugin manifest and bundled hooks stay in sync', () => {
  const pluginManifest = JSON.parse(fs.readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'))
  const packageManifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pluginManifest.name, 'agent-notice')
  assert.equal(pluginManifest.version, packageManifest.version)
  assert.equal(pluginManifest.hooks, './hooks/hooks.json')

  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8')).hooks
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'Interrupt']) {
    const handler = hooks[event]?.[0]?.hooks?.[0]
    assert.equal(handler?.type, 'command')
    assert.match(handler.command, /^\S+ \$\{PLUGIN_ROOT\}\/hooks\/agent-notice\.mjs$/)
  }
  // Codex 把 Interrupt hook 的 timeout 上限钉在 3 秒；配置更大值会触发加载告警。
  assert.equal(hooks.Interrupt[0].hooks[0].timeout, 3)
})

test('uninstall strips only agent-notice sections from config.toml', () => {
  const sample = [
    'model = "gpt"',
    '',
    '[marketplaces.agent-notice]',
    'source_type = "local"',
    "source = 'D:\\\\repo'",
    '',
    '[plugins."agent-notice@agent-notice"]',
    'enabled = true',
    '',
    '[hooks.state]',
    '',
    '[hooks.state."agent-notice@agent-notice:hooks/hooks.json:stop:0:0"]',
    'trusted_hash = "sha256:abc"',
    '',
    "[projects.'d:\\\\demo']",
    'trust_level = "trusted"',
    '',
  ].join('\n')
  const { text, removed } = stripAgentNoticeSections(sample)
  assert.equal(removed, 4)
  assert.equal(text.includes('agent-notice'), false)
  assert.ok(text.includes('model = "gpt"'))
  assert.ok(text.includes("[projects.'d:\\\\demo']"))
  // 空的 [hooks.state] 父表也被移除了
  assert.equal(text.includes('[hooks.state]'), false)
})

test('uninstall removes only agent-notice handlers from legacy hooks.json', () => {
  const content = JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: 'node C:\\repo\\codex-plugin\\hooks\\agent-notice.mjs' }] },
        { hooks: [{ type: 'command', command: 'node C:\\other\\hook.mjs' }] },
      ],
    },
  })
  const { text, removed } = removeLegacyAgentNoticeHandlers(content)
  assert.equal(removed, 1)
  const parsed = JSON.parse(text)
  assert.equal(parsed.hooks.Stop.length, 1)
  assert.match(parsed.hooks.Stop[0].hooks[0].command, /other/)
})
