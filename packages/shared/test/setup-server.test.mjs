import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  MIGRATION_VERSION,
  PENDING_VERSION,
  REGISTRY_VERSION,
  TOKEN_ACTIONS,
  writeRegistrySync,
} from '../src/registry.mjs'
import { PAIRING_STATE_NAMES } from '../src/pairing.mjs'
import {
  SETUP_API_PATHS,
  SETUP_PROTOCOL_VERSION,
  allowedHostHeader,
  allowedOrigin,
  createSetupServer,
} from '../src/setup-server.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')
const contract = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'conformance', 'setup-contract.json'), 'utf8'))
const DEVICE_ID = '98:c3:77:f6:dd:a8'

function tempSetup(useDevice = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-setup-'))
  const env = {
    ...process.env,
    AGENT_NOTICE_CONFIG: path.join(dir, '.ai-passport.json'),
    AGENT_NOTICE_STATE_DIR: path.join(dir, '.ai-passport'),
  }
  delete env.AGENT_NOTICE_DEVICE_URL
  delete env.AGENT_NOTICE_TOKEN
  if (useDevice) {
    writeRegistrySync({
      version: 1,
      activeDeviceId: DEVICE_ID,
      devices: {
        [DEVICE_ID]: {
          deviceUrl: 'http://10.0.0.5:8080',
          token: 'saved-secret-token',
          firmware: '0.4.6',
        },
      },
    }, env.AGENT_NOTICE_CONFIG)
  }
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/api/v1/health') {
      return new Response(JSON.stringify({
        device: 'AI Passport',
        apiVersion: 2,
        deviceId: DEVICE_ID,
        tokenRequired: true,
        tokenState: 'set',
        firmware: '0.4.6',
      }), { status: 200 })
    }
    if (parsed.pathname === '/api/v1/auth') {
      const token = init.headers?.['X-Passport-Token'] ?? ''
      return new Response('', { status: token === 'saved-secret-token' ? 200 : 401 })
    }
    if (parsed.pathname === '/api/v1/notify') return new Response('', { status: 202 })
    return new Response('', { status: 404 })
  }
  return { dir, env, fetchImpl }
}

function headers(server, origin, extra = {}) {
  return {
    'X-Passport-Capability': server.capability,
    'X-Passport-CSRF': server.csrfToken,
    'Content-Type': 'application/json',
    Origin: origin,
    ...extra,
  }
}

test('JS setup-server contract constants match the shared JS/Python fixture', () => {
  assert.equal(SETUP_PROTOCOL_VERSION, contract.protocolVersion)
  assert.equal(REGISTRY_VERSION, contract.registryVersion)
  assert.equal(PENDING_VERSION, contract.pendingVersion)
  assert.equal(MIGRATION_VERSION, contract.migrationVersion)
  assert.deepEqual(SETUP_API_PATHS, contract.apiPaths)
  assert.deepEqual([...PAIRING_STATE_NAMES], contract.pairingStates)
  assert.deepEqual([...TOKEN_ACTIONS], contract.tokenActions)
})

test('setup-server enforces loopback host/origin, capability, CSRF, content type and limits', async () => {
  const temp = tempSetup(false)
  const server = createSetupServer({
    version: 'test',
    plugin: 'agent-notice-test',
    host: 'test',
    pageRoot: path.join(repoRoot, 'dsh-plugin', 'web'),
    flasherRoot: path.join(repoRoot, 'dsh-plugin', 'flasher'),
    dataDir: path.join(temp.dir, 'data'),
    env: temp.env,
    fetchImpl: temp.fetchImpl,
    runMigration: false,
  })
  try {
    const info = await server.listen({ listenPort: 0, attempts: 0 })
    const origin = `http://127.0.0.1:${info.port}`
    assert.equal(allowedHostHeader(`127.0.0.1:${info.port}`, info.port), true)
    assert.equal(allowedHostHeader(`localhost:${info.port}`, info.port), true)
    assert.equal(allowedHostHeader(`evil.example:${info.port}`, info.port), false)
    assert.equal(allowedHostHeader(`127.0.0.1:${info.port + 1}`, info.port), false)
    assert.equal(allowedOrigin(origin, info.port), true)
    assert.equal(allowedOrigin('http://evil.example', info.port), false)
    assert.equal(allowedOrigin('', info.port), true)

    const page = await fetch(`${origin}/passport`)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /name="passport-host"/)
    assert.equal(html.includes('__CSRF_TOKEN__'), false)
    assert.equal(html.includes(server.csrfToken), true)
    assert.match(page.headers.get('content-security-policy') || '', /default-src 'none'/)
    assert.equal(page.headers.get('cache-control'), 'no-store')

    const flasher = await fetch(`${origin}/passport/flasher/`)
    assert.equal(flasher.status, 200)
    const flasherHtml = await flasher.text()
    assert.match(flasherHtml, /<html/i)

    const noCapability = await fetch(`${origin}/passport/api/health`)
    assert.equal(noCapability.status, 401)
    assert.equal((await noCapability.json()).code, 'CAPABILITY_REQUIRED')

    const health = await fetch(`${origin}/passport/api/health`, {
      headers: { 'X-Passport-Capability': server.capability },
    })
    assert.equal(health.status, 200)
    const healthJson = await health.json()
    assert.equal(healthJson.ok, true)
    assert.equal(healthJson.protocolVersion, 2)
    assert.equal(healthJson.configured, false)
    assert.equal(healthJson.plugin, 'agent-notice-test')

    const wrongOrigin = await fetch(`${origin}/passport/api/provision/intent`, {
      method: 'POST',
      headers: headers(server, 'http://evil.example'),
      body: JSON.stringify({ deviceId: DEVICE_ID, tokenAction: 'open' }),
    })
    assert.equal(wrongOrigin.status, 403)
    assert.equal((await wrongOrigin.json()).code, 'ORIGIN_NOT_ALLOWED')

    const wrongCsrf = await fetch(`${origin}/passport/api/provision/intent`, {
      method: 'POST',
      headers: headers(server, origin, { 'X-Passport-CSRF': 'wrong' }),
      body: JSON.stringify({ deviceId: DEVICE_ID, tokenAction: 'open' }),
    })
    assert.equal(wrongCsrf.status, 403)
    assert.equal((await wrongCsrf.json()).code, 'CSRF_REQUIRED')

    const textPlain = await fetch(`${origin}/passport/api/provision/intent`, {
      method: 'POST',
      headers: headers(server, origin, { 'Content-Type': 'text/plain' }),
      body: JSON.stringify({ deviceId: DEVICE_ID, tokenAction: 'open' }),
    })
    assert.equal(textPlain.status, 415)

    const target = await fetch(`${origin}/passport/api/scan`, {
      method: 'POST',
      headers: headers(server, origin),
      body: JSON.stringify({ target: '10.0.0.0/24' }),
    })
    assert.equal(target.status, 400)
    assert.equal((await target.json()).code, 'TARGET_NOT_ALLOWED')

    const pairWithoutScan = await fetch(`${origin}/passport/api/pair`, {
      method: 'POST',
      headers: headers(server, origin),
      body: JSON.stringify({ deviceId: DEVICE_ID, token: 'x' }),
    })
    assert.equal(pairWithoutScan.status, 409)
    assert.equal((await pairWithoutScan.json()).code, 'SCAN_REQUIRED')

    const publicIp = await fetch(`${origin}/passport/api/provision/intent`, {
      method: 'POST',
      headers: headers(server, origin),
      body: JSON.stringify({ deviceId: DEVICE_ID, tokenAction: 'generate', ip: '8.8.8.8' }),
    })
    assert.equal(publicIp.status, 400)
    assert.equal((await publicIp.json()).code, 'INVALID_IP')
  } finally {
    server.close()
    fs.rmSync(temp.dir, { recursive: true, force: true })
  }
})

test('config metadata never exposes a saved token and token reveal is explicit, short-lived and single-use', async () => {
  const temp = tempSetup(true)
  const server = createSetupServer({
    version: 'test',
    plugin: 'agent-notice-test',
    host: 'test',
    pageRoot: path.join(repoRoot, 'dsh-plugin', 'web'),
    dataDir: path.join(temp.dir, 'data'),
    env: temp.env,
    fetchImpl: temp.fetchImpl,
    runMigration: false,
  })
  try {
    const info = await server.listen({ listenPort: 0, attempts: 0 })
    const origin = `http://127.0.0.1:${info.port}`
    const configResponse = await fetch(`${origin}/passport/api/config`, {
      headers: { 'X-Passport-Capability': server.capability },
    })
    assert.equal(configResponse.status, 200)
    const config = await configResponse.json()
    assert.equal(config.ok, true)
    assert.equal(config.tokensExposed, false)
    assert.equal(config.config.activeDeviceId, DEVICE_ID)
    assert.equal(config.config.devices[0].hasToken, true)
    assert.equal(JSON.stringify(config).includes('saved-secret-token'), false)
    assert.equal(config.pairing.state, 'auth-ok')
    assert.equal('token' in config.config, false)
    assert.equal('token' in config.config.devices[0], false)
    assert.equal(typeof config.environment.ok, 'boolean')

    const post = (body) => fetch(`${origin}/passport/api/token/reveal`, {
      method: 'POST',
      headers: headers(server, origin),
      body: JSON.stringify(body),
    })
    const grantResponse = await post({ deviceId: DEVICE_ID })
    const grant = await grantResponse.json()
    assert.equal(grant.ok, true)
    assert.equal(grant.stage, 'grant')
    assert.equal('token' in grant, false)
    const revealedResponse = await post({ deviceId: DEVICE_ID, grantId: grant.grantId })
    const revealed = await revealedResponse.json()
    assert.equal(revealed.ok, true)
    assert.equal(revealed.token, 'saved-secret-token')
    const replay = await post({ deviceId: DEVICE_ID, grantId: grant.grantId })
    assert.equal(replay.status, 403)
    const wrongDevice = await post({ deviceId: 'aa:bb:cc:dd:ee:01', grantId: grant.grantId })
    assert.equal(wrongDevice.status, 403)
  } finally {
    server.close()
    fs.rmSync(temp.dir, { recursive: true, force: true })
  }
})

test('startSetupServer listens and writes its descriptor before slow migration probes finish', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-startup-'))
  fs.mkdirSync(path.join(dir, 'codex', 'agent-notice'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'codex', 'agent-notice', 'config.json'), JSON.stringify({
    deviceUrl: 'http://10.0.0.5:8080',
    token: '',
  }), 'utf8')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startSetupServer } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, 'packages', 'shared', 'src', 'setup-server.mjs')).href)};
    await startSetupServer({
      version: 'test',
      plugin: 'agent-notice-test',
      host: 'test',
      pageRoot: ${JSON.stringify(path.join(repoRoot, 'dsh-plugin', 'web'))},
      dataDir: ${JSON.stringify(path.join(dir, 'data'))},
      descriptorPath: ${JSON.stringify(path.join(dir, 'setup-web.json'))},
      defaultPort: 0,
      argv: [],
      fetchImpl: () => new Promise(() => {}),
    });
  `], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_NOTICE_CONFIG: path.join(dir, '.ai-passport.json'),
      AGENT_NOTICE_STATE_DIR: path.join(dir, '.ai-passport'),
      CODEX_HOME: path.join(dir, 'codex'),
      KIMI_CODE_HOME: path.join(dir, 'kimi'),
      CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
      CLAUDE_PLUGIN_DATA: path.join(dir, 'claude-data'),
      OPENCLAW_HOME: path.join(dir, 'openclaw'),
      HERMES_HOME: path.join(dir, 'hermes'),
      AGENT_NOTICE_HOME: path.join(dir, 'legacy-home'),
      AGENT_NOTICE_NO_OPEN: '1',
    },
    stdio: 'ignore',
  })
  try {
    const descriptor = path.join(dir, 'setup-web.json')
    const deadline = Date.now() + 5_000
    while (!fs.existsSync(descriptor) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(fs.existsSync(descriptor), true, 'setup descriptor appeared before migration completed')
    const info = JSON.parse(fs.readFileSync(descriptor, 'utf8'))
    assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/passport#cap=/)
    const health = await fetch(`${info.origin}/passport/api/health`, {
      headers: { 'X-Passport-Capability': info.url.split('#cap=')[1] },
    })
    assert.equal(health.status, 200)
  } finally {
    child.kill()
    await new Promise((resolve) => setTimeout(resolve, 100))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
