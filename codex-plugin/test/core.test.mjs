import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.AGENT_NOTICE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-codex-data-'))
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-codex-home-'))
const { applyHook, buildSessions, daemonIdentity, loadConfig, normalizeDeviceUrl, pluginStillInstalled } = await import('../lib/core.mjs')
const { stripAgentNoticeSections, removeLegacyAgentNoticeHandlers } = await import('../lib/cleanup.mjs')
const { pluginEnv } = await import('../lib/core.mjs')
const { launchBackground } = await import('../lib/background.mjs')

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

test('loadConfig reads the shared active device and never mixes a URL-only env override with the file token', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-codex-shared-'))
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

test('pluginEnv carries shared paths and browser/PATH environment for WMI-launched processes', () => {
  const previous = {
    AGENT_NOTICE_CONFIG: process.env.AGENT_NOTICE_CONFIG,
    AGENT_NOTICE_STATE_DIR: process.env.AGENT_NOTICE_STATE_DIR,
    AGENT_NOTICE_TOKEN: process.env.AGENT_NOTICE_TOKEN,
    AGENT_NOTICE_DEVICE_URL: process.env.AGENT_NOTICE_DEVICE_URL,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH,
  }
  try {
    process.env.AGENT_NOTICE_CONFIG = 'C:\\tmp\\shared.json'
    process.env.AGENT_NOTICE_STATE_DIR = 'C:\\tmp\\shared-state'
    process.env.AGENT_NOTICE_TOKEN = 'env-token'
    process.env.AGENT_NOTICE_DEVICE_URL = 'http://10.0.0.5:8080'
    process.env.HOME = 'C:\\Users\\tester'
    process.env.USERPROFILE = 'C:\\Users\\tester'
    process.env.PATH = 'C:\\Windows\\System32'
    const env = pluginEnv()
    assert.equal(env.AGENT_NOTICE_CONFIG, 'C:\\tmp\\shared.json')
    assert.equal(env.AGENT_NOTICE_STATE_DIR, 'C:\\tmp\\shared-state')
    assert.equal(env.AGENT_NOTICE_TOKEN, 'env-token')
    assert.equal(env.AGENT_NOTICE_DEVICE_URL, 'http://10.0.0.5:8080')
    assert.equal(env.USERPROFILE, 'C:\\Users\\tester')
    assert.equal(env.HOME, 'C:\\Users\\tester')
    assert.equal(env.PATH ?? env.Path, 'C:\\Windows\\System32')
    assert.equal(env.CODEX_HOME, process.env.CODEX_HOME)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Windows background launch passes explicit env and removes the token-bearing wrapper', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-bg-'))
  try {
    let capturedWrapper = ''
    let capturedScript = ''
    const fakeSpawnSync = (_command, args) => {
      const cmdFiles = fs.readdirSync(tmp).filter((name) => name.endsWith('.cmd'))
      assert.equal(cmdFiles.length, 1)
      capturedWrapper = fs.readFileSync(path.join(tmp, cmdFiles[0]), 'utf8')
      capturedScript = args[3]
      return { status: 0, stdout: '4242\r\n', stderr: '' }
    }
    const pid = launchBackground({
      name: 'daemon',
      scriptPath: 'C:\\plugin\\daemon.mjs',
      args: [],
      env: {
        AGENT_NOTICE_CONFIG: 'C:\\tmp\\shared.json',
        AGENT_NOTICE_STATE_DIR: 'C:\\tmp\\shared-state',
        AGENT_NOTICE_TOKEN: 'super-secret-token',
        PATH: 'C:\\Windows\\System32',
      },
      directory: tmp,
      platform: 'win32',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      spawnSyncImpl: fakeSpawnSync,
    })
    assert.equal(pid, 4242)
    assert.match(capturedWrapper, /set "AGENT_NOTICE_CONFIG=C:\\tmp\\shared\.json"/)
    assert.match(capturedWrapper, /set "AGENT_NOTICE_STATE_DIR=C:\\tmp\\shared-state"/)
    assert.match(capturedWrapper, /set "PATH=C:\\Windows\\System32"/)
    assert.match(capturedWrapper, /start "" \/b "C:\\Program Files\\nodejs\\node\.exe" "C:\\plugin\\daemon\.mjs"/)
    assert.match(capturedWrapper, /AGENT_NOTICE_TOKEN=super-secret-token/)
    assert.equal(capturedScript.includes('super-secret-token'), false)
    assert.equal(fs.readdirSync(tmp).filter((name) => name.endsWith('.cmd')).length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('POSIX background launch receives explicit environment', () => {
  let seen = null
  const pid = launchBackground({
    name: 'setup-web',
    scriptPath: '/plugin/setup-web.mjs',
    env: {
      AGENT_NOTICE_CONFIG: '/tmp/shared.json',
      AGENT_NOTICE_STATE_DIR: '/tmp/shared-state',
      PATH: '/usr/bin',
    },
    directory: '/tmp',
    platform: 'linux',
    nodePath: '/usr/bin/node',
    spawnImpl: (_command, _args, options) => {
      seen = options
      return { pid: 321, unref() {} }
    },
    processEnv: { HOME: '/home/tester', PATH: '/usr/bin' },
  })
  assert.equal(pid, 321)
  assert.equal(seen.env.AGENT_NOTICE_CONFIG, '/tmp/shared.json')
  assert.equal(seen.env.AGENT_NOTICE_STATE_DIR, '/tmp/shared-state')
  assert.equal(seen.env.HOME, '/home/tester')
  assert.equal(seen.detached, true)
})
