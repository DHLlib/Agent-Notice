import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildPendingRecord,
  commitPending,
  createPending,
  generateToken,
  listPendingSync,
  normalizeDeviceId,
  readPendingFile,
  readRegistry,
  removePending,
  resolveSharedPaths,
  updateRegistry,
  validateRegistry,
  validateToken,
  withLock,
  writeRegistrySync,
} from '../src/registry.mjs'
import {
  describeSharedConfig,
  inspectEnvOverride,
  loadActiveDeviceConfig,
} from '../src/host-config.mjs'
import { normalizeConfig } from '../src/config.mjs'
import {
  confirmMigrationCandidate,
  migrationSummary,
  readMigration,
  runMigration,
} from '../src/migration.mjs'
import {
  PAIRING_STATES,
  completeProvision,
  createProvisionIntent,
  evaluateActiveDevice,
  pairDevice,
  provisioningDeviceUrl,
  reconcilePending,
  scanLanDevices,
} from '../src/pairing.mjs'
import {
  clearDeviceIssue,
  formatDeviceIssue,
  handlePushResult,
  readDeviceIssue,
  recordDeviceIssue,
} from '../src/issues.mjs'
import {
  claimAutoSetup,
  confirmAutoSetup,
  detectLocalSetupSupport,
  hasGraphicalSession,
  openSetupUrlDetailed,
  quickSetupState,
  releaseAutoSetup,
} from '../src/onboarding.mjs'
import { parseHealth, checkAuth } from '../src/protocol.mjs'
import { scanDevices, scanTargets } from '../src/discovery.mjs'

const DEVICE_ID = '98:c3:77:f6:dd:a8'
const DEVICE_ID_2 = 'aa:bb:cc:dd:ee:01'

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-notice-core-'))
  const env = {
    ...process.env,
    AGENT_NOTICE_CONFIG: path.join(dir, '.ai-passport.json'),
    AGENT_NOTICE_STATE_DIR: path.join(dir, '.ai-passport'),
    KIMI_CODE_HOME: path.join(dir, 'kimi'),
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CLAUDE_PLUGIN_DATA: path.join(dir, 'claude-data'),
    CODEX_HOME: path.join(dir, 'codex'),
    OPENCLAW_HOME: path.join(dir, 'openclaw'),
    HERMES_HOME: path.join(dir, 'hermes'),
    AGENT_NOTICE_HOME: path.join(dir, 'legacy-home'),
  }
  delete env.AGENT_NOTICE_DEVICE_URL
  delete env.AGENT_NOTICE_TOKEN
  return { dir, env, paths: resolveSharedPaths(env) }
}

function cleanup(env) {
  env.dir && fs.rmSync(env.dir, { recursive: true, force: true })
}

function writeLegacy(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), 'utf8')
}

function form(init) {
  const headers = init?.headers ?? {}
  const get = (name) => headers[name] ?? headers[name.toLowerCase()] ?? ''
  return { headers, get, body: init?.body ? JSON.parse(init.body) : null }
}

function fakePassport({
  id = DEVICE_ID,
  token = 'secret-token',
  tokenRequired = true,
  tokenState = tokenRequired ? 'set' : 'none',
  apiVersion = 2,
  omitApiVersion = false,
  omitDeviceId = false,
  healthStatus = 200,
  authStatus = null,
  notifyStatus = 202,
  unreachable = false,
} = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url))
    calls.push({ path: parsed.pathname, method: init.method || 'GET', ...form(init) })
    if (unreachable) throw new Error('ECONNREFUSED')
    if (parsed.pathname === '/api/v1/health') {
      const payload = {
        device: 'AI Passport',
        firmware: '0.4.6',
        tokenState,
        tokenRequired,
      }
      if (!omitApiVersion) payload.apiVersion = apiVersion
      if (!omitDeviceId) payload.deviceId = id
      return new Response(JSON.stringify(payload), { status: healthStatus, headers: { 'Content-Type': 'application/json' } })
    }
    if (parsed.pathname === '/api/v1/auth') {
      const provided = form(init).get('X-Passport-Token')
      const status = authStatus ?? (!tokenRequired ? 200 : (provided === token ? 200 : 401))
      return new Response('{}', { status })
    }
    if (parsed.pathname === '/api/v1/notify') {
      return new Response('', { status: notifyStatus })
    }
    return new Response('', { status: 404 })
  }
  return { fetchImpl, calls }
}

test('deviceId normalization and token validation reject unsafe input', () => {
  assert.equal(normalizeDeviceId('AA-BB-CC-DD-EE-01'), DEVICE_ID_2)
  assert.equal(normalizeDeviceId('aabbccddee01'), DEVICE_ID_2)
  assert.equal(normalizeDeviceId('00:00:00:00:00:00'), null)
  assert.equal(normalizeDeviceId('not-a-mac'), null)

  assert.equal(validateToken('').ok, true)
  assert.equal(validateToken('a'.repeat(79)).ok, true)
  assert.equal(validateToken('a'.repeat(80)).ok, false)
  assert.equal(validateToken('!'.repeat(79)).ok, true)
  assert.equal(validateToken('~'.repeat(79)).ok, true)
  assert.equal(validateToken('has space').ok, false)
  assert.equal(validateToken('has\ttab').ok, false)
  assert.equal(validateToken('del\u007f').ok, false)
  assert.equal(validateToken('密码').ok, false)
  assert.equal(validateToken('bad\n').ok, false)
  const generated = generateToken()
  assert.equal(generated.length, 43)
  assert.match(generated, /^[A-Za-z0-9_-]+$/)
})

test('registry writes atomically with private permissions and refuses corrupt files', async () => {
  const env = makeEnv()
  try {
    const config = {
      version: 1,
      activeDeviceId: DEVICE_ID,
      devices: {
        [DEVICE_ID]: { deviceUrl: 'http://10.0.0.5:8080', token: 'secret-token', firmware: '0.4.6' },
      },
      updatedAt: null,
    }
    writeRegistrySync(config, env.paths.configFile)
    const read = readRegistry(env.paths.configFile)
    assert.equal(read.status, 'ok')
    assert.equal(read.config.activeDeviceId, DEVICE_ID)
    assert.equal(read.config.devices[DEVICE_ID].token, 'secret-token')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(env.paths.configFile).mode & 0o777, 0o600)
      assert.equal(fs.statSync(env.paths.stateDir).mode & 0o777, 0o700)
    }

    fs.writeFileSync(env.paths.configFile, '{ broken', 'utf8')
    assert.equal(readRegistry(env.paths.configFile).status, 'corrupt')
    await assert.rejects(
      updateRegistry((draft) => { draft.activeDeviceId = DEVICE_ID }, { env, paths: env.paths }),
      /corrupt/,
    )
    assert.equal(fs.readFileSync(env.paths.configFile, 'utf8'), '{ broken')

    const unsupported = validateRegistry({ version: 99, activeDeviceId: '', devices: {} })
    assert.equal(unsupported.status, 'unsupported-version')
  } finally {
    cleanup(env)
  }
})

test('file lock serializes processes and clears stale locks', async () => {
  const env = makeEnv()
  try {
    const order = []
    const first = withLock(env.paths.lockFile, async () => {
      order.push('a')
      await new Promise((resolve) => setTimeout(resolve, 80))
      order.push('b')
    })
    const second = withLock(env.paths.lockFile, async () => { order.push('c') })
    await Promise.all([first, second])
    assert.deepEqual(order, ['a', 'b', 'c'])

    fs.mkdirSync(path.dirname(env.paths.lockFile), { recursive: true })
    fs.writeFileSync(env.paths.lockFile, JSON.stringify({
      version: 1, pid: 99999, hostname: 'x', owner: 'x', nonce: 'x',
      acquiredAt: new Date().toISOString(), expiresAt: Date.now() - 10,
    }))
    const release = await new Promise((resolve, reject) => {
      withLock(env.paths.lockFile, async () => {
        resolve(true)
      }).catch(reject)
    })
    assert.equal(release, true)

    // release 只删除自己的锁：若锁已被其他进程替换，绝不能误删。
    const other = {
      version: 1, pid: 123, hostname: 'other', owner: 'other', nonce: 'other-nonce',
      acquiredAt: new Date().toISOString(), expiresAt: Date.now() + 60_000,
    }
    await withLock(env.paths.lockFile, async () => {
      fs.writeFileSync(env.paths.lockFile, JSON.stringify(other), 'utf8')
    })
    assert.equal(JSON.parse(fs.readFileSync(env.paths.lockFile, 'utf8')).nonce, 'other-nonce')
    fs.rmSync(env.paths.lockFile, { force: true })
    fs.rmSync(`${env.paths.lockFile}.reclaim`, { force: true })
  } finally {
    cleanup(env)
  }
})

test('pending transactions are device-serialized, committed atomically and protected', async () => {
  const env = makeEnv()
  try {
    const record = buildPendingRecord({
      deviceId: DEVICE_ID,
      operation: 'provision',
      tokenAction: 'generate',
      token: 'new-token',
      deviceUrl: 'http://10.0.0.5:8080',
    })
    await createPending(record, { env, paths: env.paths })
    assert.equal(listPendingSync(env.paths).entries.length, 1)
    await assert.rejects(
      createPending(buildPendingRecord({
        deviceId: DEVICE_ID,
        operation: 'provision',
        tokenAction: 'generate',
        token: 'another-token',
      }), { env, paths: env.paths }),
      /already has an incomplete transaction/,
    )
    const committed = await commitPending(record.txId, (draft) => {
      draft.devices[DEVICE_ID] = { deviceUrl: 'http://10.0.0.5:8080', token: 'new-token' }
      draft.activeDeviceId = DEVICE_ID
    }, { env, paths: env.paths })
    assert.equal(committed.config.devices[DEVICE_ID].token, 'new-token')
    assert.equal(listPendingSync(env.paths).entries.length, 0)
    assert.equal(readRegistry(env.paths.configFile).config.activeDeviceId, DEVICE_ID)

    // Existing files are not silently migrated when env only supplies the URL.
    const active = loadActiveDeviceConfig({ env: env.env, paths: env.paths })
    assert.equal(active.token, 'new-token')
    const urlOnlyEnv = { ...env.env, AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080' }
    const urlOnly = loadActiveDeviceConfig({ env: urlOnlyEnv, paths: env.paths })
    assert.equal(urlOnly, null)
    const tokenOnly = loadActiveDeviceConfig({
      env: { ...env.env, AGENT_NOTICE_TOKEN: 'stray-token' },
      paths: env.paths,
    })
    assert.equal(tokenOnly, null)
    assert.equal(normalizeConfig({ deviceUrl: '10.0.0.5', token: 'file-token' }, urlOnlyEnv), null)
    assert.equal(inspectEnvOverride({
      AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080',
      AGENT_NOTICE_TOKEN: '',
    }).mode, 'complete')
    assert.equal(inspectEnvOverride({ AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080' }).kind, 'url-only')
    assert.equal(inspectEnvOverride({ AGENT_NOTICE_TOKEN: 'stray-token' }).kind, 'token-only')
    assert.equal(inspectEnvOverride({ AGENT_NOTICE_TOKEN: '' }).mode, 'none')
    const summary = describeSharedConfig({ env: env.env, paths: env.paths })
    assert.equal(summary.devices[0].hasToken, true)
    assert.equal(JSON.stringify(summary).includes('new-token'), false)
    const overrideSummary = describeSharedConfig({
      env: { ...env.env, AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080', AGENT_NOTICE_TOKEN: 'env-secret' },
      paths: env.paths,
    })
    assert.equal(overrideSummary.active.source, 'env')
    assert.equal(overrideSummary.override.mode, 'complete')
    assert.equal(JSON.stringify(overrideSummary).includes('env-secret'), false)
  } finally {
    cleanup(env)
  }
})

test('migration verifies deviceId and token, keeps candidates, never overwrites a confirmed token', async () => {
  const env = makeEnv()
  try {
    const kimiFile = path.join(env.env.KIMI_CODE_HOME, 'agent-notice', 'config.json')
    writeLegacy(kimiFile, { deviceUrl: 'http://10.0.0.5:8080', token: 'legacy-token' })
    const passport = fakePassport({ token: 'legacy-token' })
    const result = await runMigration({
      host: 'kimi', env: env.env, paths: env.paths, fetchImpl: passport.fetchImpl, retry: true,
    })
    assert.equal(result.status, 'ok')
    assert.equal(result.applied.length, 1)
    const registry = readRegistry(env.paths.configFile).config
    assert.equal(registry.activeDeviceId, DEVICE_ID)
    assert.equal(registry.devices[DEVICE_ID].token, 'legacy-token')
    assert.equal(fs.existsSync(kimiFile), true)
    assert.equal(migrationSummary(env.paths).candidates.length, 0)
    assert.equal(migrationSummary(env.paths).hosts.kimi.reportedAt !== undefined, true)
    assert.ok(migrationSummary(env.paths).pendingAdapters.includes('dsh'))
    await runMigration({
      host: 'dsh', env: env.env, paths: env.paths, fetchImpl: passport.fetchImpl, retry: true,
    })
    assert.equal(migrationSummary(env.paths).pendingAdapters.includes('dsh'), false)

    // A legacy token that does not authenticate becomes a conflict candidate, not an overwrite.
    const conflictEnv = makeEnv()
    try {
      writeRegistrySync({
        version: 1,
        activeDeviceId: DEVICE_ID,
        devices: { [DEVICE_ID]: { deviceUrl: 'http://10.0.0.5:8080', token: 'current-token' } },
      }, conflictEnv.paths.configFile)
      writeLegacy(path.join(conflictEnv.env.CODEX_HOME, 'agent-notice', 'config.json'), {
        deviceUrl: 'http://10.0.0.5:8080', token: 'wrong-token',
      })
      const conflicting = await runMigration({
        host: 'codex', env: conflictEnv.env, paths: conflictEnv.paths,
        fetchImpl: fakePassport({ token: 'current-token' }).fetchImpl, retry: true,
      })
      assert.equal(conflicting.applied.length, 0)
      assert.equal(readRegistry(conflictEnv.paths.configFile).config.devices[DEVICE_ID].token, 'current-token')
      assert.ok(migrationSummary(conflictEnv.paths).candidates.some((entry) => entry.status === 'conflict'))
    } finally {
      cleanup(conflictEnv)
    }

    // Unreachable URL-only entry stays a candidate, and no token is written for it.
    const weakEnv = makeEnv()
    try {
      writeLegacy(path.join(weakEnv.env.OPENCLAW_HOME, 'agent-notice.json'), {
        deviceUrl: 'http://10.0.0.5:8080', token: 'weak-token',
      })
      const weak = await runMigration({
        host: 'openclaw', env: weakEnv.env, paths: weakEnv.paths,
        fetchImpl: async () => { throw new Error('offline') }, retry: true,
      })
      assert.equal(weak.applied.length, 0)
      assert.equal(readRegistry(weakEnv.paths.configFile).status, 'missing')
      const summary = migrationSummary(weakEnv.paths)
      assert.ok(summary.candidates.length >= 1)
      assert.equal(summary.candidates[0].weak, true)
    } finally {
      cleanup(weakEnv)
    }
  } finally {
    cleanup(env)
  }
})

test('health/auth classification does not confuse unsupported or storage errors with token errors', async () => {
  const env = makeEnv()
  try {
    writeRegistrySync({
      version: 1,
      activeDeviceId: DEVICE_ID,
      devices: { [DEVICE_ID]: { deviceUrl: 'http://10.0.0.5:8080', token: 'tok' } },
    }, env.paths.configFile)
    const cases = [
      [{ authStatus: 401 }, PAIRING_STATES.tokenInvalid],
      [{ authStatus: 503 }, PAIRING_STATES.tokenStorageError],
      [{ authStatus: 404 }, PAIRING_STATES.firmwareUnsupported],
      [{ omitApiVersion: true }, PAIRING_STATES.firmwareUnsupported],
      [{ apiVersion: 99 }, PAIRING_STATES.firmwareUnsupported],
      [{ tokenRequired: false, tokenState: 'none' }, PAIRING_STATES.deviceOpen],
      [{ unreachable: true }, PAIRING_STATES.deviceOffline],
      [{ tokenState: 'error', tokenRequired: true }, PAIRING_STATES.tokenStorageError],
    ]
    for (const [options, expected] of cases) {
      const passport = fakePassport(options)
      const result = await evaluateActiveDevice({
        env: env.env, paths: env.paths, fetchImpl: passport.fetchImpl, timeoutMs: 200,
      })
      assert.equal(result.state, expected, JSON.stringify(options))
    }
    assert.equal(parseHealth({ device: 'AI Passport' }).ok, false)
    const auth = await checkAuth({ deviceUrl: 'http://10.0.0.5:8080', token: 'x' }, {
      fetchImpl: fakePassport({ authStatus: 404 }).fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(auth.kind, 'unsupported')
  } finally {
    cleanup(env)
  }
})

test('pairing verifies identity/token, preserves config on 401, requires explicit open downgrade, and never writes device config', async () => {
  const env = makeEnv()
  try {
    const good = fakePassport({ token: 'device-token' })
    const failed = await pairDevice({
      deviceId: DEVICE_ID,
      deviceUrl: 'http://10.0.0.5:8080',
      token: 'wrong-token',
      env: env.env,
      paths: env.paths,
      fetchImpl: good.fetchImpl,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.state, PAIRING_STATES.tokenInvalid)
    assert.equal(readRegistry(env.paths.configFile).status, 'missing')

    const success = await pairDevice({
      deviceId: DEVICE_ID,
      deviceUrl: 'http://10.0.0.5:8080',
      token: 'device-token',
      env: env.env,
      paths: env.paths,
      fetchImpl: good.fetchImpl,
    })
    assert.equal(success.ok, true)
    assert.equal(success.test.accepted, true)
    const registry = readRegistry(env.paths.configFile).config
    assert.equal(registry.activeDeviceId, DEVICE_ID)
    assert.equal(registry.devices[DEVICE_ID].token, 'device-token')
    assert.equal(good.calls.filter((call) => call.path === '/api/v1/notify').length, 1)
    assert.equal(good.calls.some((call) => call.path === '/api/v1/auth'), true)
    assert.equal(good.calls.some((call) => call.path.includes('config.set') || call.path.includes('token.clear')), false)

    // Additional devices are only added; the active device changes only on explicit confirmation.
    const second = fakePassport({ id: DEVICE_ID_2, tokenRequired: false, tokenState: 'none' })
    const pairedSecond = await pairDevice({
      deviceId: DEVICE_ID_2,
      deviceUrl: 'http://10.0.0.6:8080',
      env: env.env,
      paths: env.paths,
      fetchImpl: second.fetchImpl,
    })
    assert.equal(pairedSecond.ok, true)
    assert.equal(pairedSecond.active, false)
    assert.equal(readRegistry(env.paths.configFile).config.activeDeviceId, DEVICE_ID)

    // A 503 test notification is reported separately and not retried.
    const queueFull = fakePassport({ id: DEVICE_ID_2, tokenRequired: false, tokenState: 'none', notifyStatus: 503 })
    const queued = await pairDevice({
      deviceId: DEVICE_ID_2,
      deviceUrl: 'http://10.0.0.6:8080',
      env: env.env,
      paths: env.paths,
      fetchImpl: queueFull.fetchImpl,
      makeActive: true,
    })
    assert.equal(queued.ok, true)
    assert.equal(queued.test.accepted, false)
    assert.equal(queued.test.kind, 'queue-full')
    assert.equal(queueFull.calls.filter((call) => call.path === '/api/v1/notify').length, 1)
    assert.equal(readRegistry(env.paths.configFile).config.activeDeviceId, DEVICE_ID_2)

    // Device is open while local token exists: refuse unless explicitly accepted.
    writeRegistrySync({
      version: 1,
      activeDeviceId: DEVICE_ID,
      devices: { [DEVICE_ID]: { deviceUrl: 'http://10.0.0.5:8080', token: 'old-token' } },
    }, env.paths.configFile)
    const openDevice = fakePassport({ tokenRequired: false, tokenState: 'none' })
    const downgrade = await pairDevice({
      deviceId: DEVICE_ID,
      deviceUrl: 'http://10.0.0.5:8080',
      env: env.env,
      paths: env.paths,
      fetchImpl: openDevice.fetchImpl,
    })
    assert.equal(downgrade.state, PAIRING_STATES.deviceOpen)
    assert.equal(readRegistry(env.paths.configFile).config.devices[DEVICE_ID].token, 'old-token')
    const accepted = await pairDevice({
      deviceId: DEVICE_ID,
      deviceUrl: 'http://10.0.0.5:8080',
      env: env.env,
      paths: env.paths,
      fetchImpl: openDevice.fetchImpl,
      acceptOpen: true,
    })
    assert.equal(accepted.ok, true)
    assert.equal(readRegistry(env.paths.configFile).config.devices[DEVICE_ID].token, '')
  } finally {
    cleanup(env)
  }
})

test('provisioning validates private IPv4, protects pending tokens, and commits after device verification', async () => {
  assert.throws(() => provisioningDeviceUrl('8.8.8.8'), /private IPv4/)
  assert.equal(provisioningDeviceUrl('192.168.3.78'), 'http://192.168.3.78:8080')
  assert.throws(() => provisioningDeviceUrl('127.0.0.1'), /private IPv4/)

  const env = makeEnv()
  try {
    const publicIntent = await createProvisionIntent({
      deviceId: DEVICE_ID,
      tokenAction: 'generate',
      ip: '8.8.8.8',
      paths: env.paths,
    })
    assert.equal(publicIntent.ok, false)
    assert.equal(publicIntent.code, 'INVALID_IP')

    const passport = fakePassport({ token: /generated/ })
    // Use a fetch that accepts the generated token recorded in the pending transaction.
    const dynamic = { token: null }
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(String(url))
      if (parsed.pathname === '/api/v1/auth') {
        const provided = form(init).get('X-Passport-Token')
        return new Response('', { status: provided === dynamic.token ? 200 : 401 })
      }
      return passport.fetchImpl(url, init)
    }
    const intent = await createProvisionIntent({
      deviceId: DEVICE_ID,
      tokenAction: 'generate',
      ip: '10.0.0.5',
      paths: env.paths,
    })
    assert.equal(intent.ok, true)
    assert.equal(intent.token.length, 43)
    dynamic.token = intent.token
    const mismatch = await completeProvision({
      txId: intent.txId,
      ip: '10.0.0.6',
      env: env.env,
      paths: env.paths,
      fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(mismatch.code, 'IP_MISMATCH')
    assert.equal(listPendingSync(env.paths).entries.length, 1)

    const completed = await completeProvision({
      txId: intent.txId,
      ip: '10.0.0.5',
      env: env.env,
      paths: env.paths,
      fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(completed.ok, true)
    const registry = readRegistry(env.paths.configFile).config
    assert.equal(registry.activeDeviceId, DEVICE_ID)
    assert.equal(registry.devices[DEVICE_ID].token, intent.token)
    assert.equal(listPendingSync(env.paths).entries.length, 0)

    // A pending token that cannot be verified stays on disk and blocks a silent overwrite.
    const failedIntent = await createProvisionIntent({
      deviceId: DEVICE_ID_2,
      tokenAction: 'generate',
      ip: '10.0.0.6',
      paths: env.paths,
    })
    const failing = await completeProvision({
      txId: failedIntent.txId,
      ip: '10.0.0.6',
      env: env.env,
      paths: env.paths,
      fetchImpl: async (url, init = {}) => {
        const parsed = new URL(String(url))
        if (parsed.pathname === '/api/v1/health') {
          return new Response(JSON.stringify({
            device: 'AI Passport', apiVersion: 2, deviceId: DEVICE_ID_2,
            tokenRequired: true, tokenState: 'set', firmware: '0.4.6',
          }), { status: 200 })
        }
        if (parsed.pathname === '/api/v1/auth') return new Response('', { status: 401 })
        return new Response('', { status: 404 })
      },
      timeoutMs: 200,
    })
    assert.equal(failing.ok, false)
    const remaining = listPendingSync(env.paths).entries
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].phase, 'device-written')
    assert.equal(remaining[0].token, failedIntent.token)
    assert.equal(readPendingFile(path.join(env.paths.pendingDir, `${failedIntent.txId}.json`)).ok, true)
  } finally {
    cleanup(env)
  }
})

test('startup reconciliation commits a verifiable pending transaction and keeps an unverifiable one', async () => {
  const env = makeEnv()
  try {
    const recoverable = buildPendingRecord({
      deviceId: DEVICE_ID,
      operation: 'provision',
      tokenAction: 'generate',
      token: 'recovered-token',
      deviceUrl: 'http://10.0.0.5:8080',
    })
    recoverable.phase = 'device-written'
    await createPending(recoverable, { env, paths: env.paths })
    const passport = fakePassport({ token: 'recovered-token' })
    const report = await reconcilePending({
      env: env.env,
      paths: env.paths,
      fetchImpl: passport.fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(report.committed.length, 1)
    assert.equal(readRegistry(env.paths.configFile).config.devices[DEVICE_ID].token, 'recovered-token')
    assert.equal(listPendingSync(env.paths).entries.length, 0)

    const unknown = buildPendingRecord({
      deviceId: DEVICE_ID_2,
      operation: 'provision',
      tokenAction: 'generate',
      token: 'unverified-token',
      deviceUrl: 'http://10.0.0.6:8080',
    })
    unknown.phase = 'device-written'
    await createPending(unknown, { env, paths: env.paths })
    const kept = await reconcilePending({
      env: env.env,
      paths: env.paths,
      fetchImpl: async () => { throw new Error('offline') },
      timeoutMs: 200,
    })
    assert.equal(kept.kept.length, 1)
    assert.equal(listPendingSync(env.paths).entries[0].token, 'unverified-token')
  } finally {
    cleanup(env)
  }
})

test('keep/open verification failures stay intent and remain cancellable', async () => {
  const env = makeEnv()
  try {
    const keepIntent = await createProvisionIntent({
      deviceId: DEVICE_ID,
      tokenAction: 'keep',
      currentToken: 'wrong-current-token',
      ip: '10.0.0.5',
      paths: env.paths,
    })
    assert.equal(keepIntent.ok, true)
    const rejected = fakePassport({ token: 'real-token' })
    const keepResult = await completeProvision({
      txId: keepIntent.txId,
      ip: '10.0.0.5',
      env: env.env,
      paths: env.paths,
      fetchImpl: rejected.fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(keepResult.ok, false)
    let entries = listPendingSync(env.paths).entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].phase, 'intent')
    assert.equal(entries[0].tokenAction, 'keep')
    assert.equal(await removePending(keepIntent.txId, { env: env.env, paths: env.paths }), true)

    const openIntent = await createProvisionIntent({
      deviceId: DEVICE_ID_2,
      tokenAction: 'open',
      ip: '10.0.0.6',
      paths: env.paths,
    })
    assert.equal(openIntent.ok, true)
    // Device still requires a token, so the "open" action fails verification.
    const openResult = await completeProvision({
      txId: openIntent.txId,
      ip: '10.0.0.6',
      env: env.env,
      paths: env.paths,
      fetchImpl: fakePassport({ id: DEVICE_ID_2, tokenRequired: true }).fetchImpl,
      timeoutMs: 200,
    })
    assert.equal(openResult.ok, false)
    entries = listPendingSync(env.paths).entries
    assert.equal(entries[0].phase, 'intent')
  } finally {
    cleanup(env)
  }
})

test('scan returns all candidates and excludes virtual/VPN interfaces with a warning', async () => {
  const targets = scanTargets({
    wifi: [{ address: '192.168.50.2', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.20.0.2', family: 'IPv4', internal: false }],
  })
  assert.deepEqual(targets.subnets, ['192.168.50'])
  assert.equal(targets.skipped.length, 1)
  const fetchImpl = async (url) => {
    const healthFor = {
      '192.168.50.7': { deviceId: DEVICE_ID, tokenRequired: true, tokenState: 'set' },
      '192.168.50.9': { deviceId: DEVICE_ID_2, tokenRequired: false, tokenState: 'none' },
      '192.168.50.11': { firmware: '0.4.5' },
    }
    const ip = new URL(url).hostname
    const extra = healthFor[ip]
    if (!extra) throw new Error('refused')
    return new Response(JSON.stringify({
      device: 'AI Passport', apiVersion: 2, firmware: '0.4.6', ...extra,
    }), { status: 200 })
  }
  const result = await scanLanDevices({
    interfaces: {
      wifi: [{ address: '192.168.50.2', family: 'IPv4', internal: false }],
      'vEthernet (WSL)': [{ address: '172.20.0.2', family: 'IPv4', internal: false }],
    },
    fetchImpl,
    timeoutMs: 50,
  })
  assert.equal(result.total, 254)
  assert.equal(result.devices.length, 3)
  const byIp = Object.fromEntries(result.devices.map((device) => [device.ip, device]))
  assert.equal(byIp['192.168.50.7'].deviceId, DEVICE_ID)
  assert.equal(byIp['192.168.50.7'].tokenRequired, true)
  assert.equal(byIp['192.168.50.9'].tokenRequired, false)
  assert.equal(byIp['192.168.50.11'].supported, false)
  assert.match(result.warnings.join(' '), /虚拟\/VPN/)
  const direct = await scanDevices({
    interfaces: { wifi: [{ address: '192.168.50.2', family: 'IPv4', internal: false }] },
    fetchImpl,
    timeoutMs: 50,
  })
  assert.equal(direct.devices.length, 3)
})

test('global onboarding marker is claimed once and unsupported environments are rejected', async () => {
  const env = makeEnv()
  try {
    const first = await claimAutoSetup({ host: 'kimi', env: env.env, paths: env.paths })
    if (!detectLocalSetupSupport(env.env).ok) {
      assert.equal(first.unsupported, true)
      return
    }
    assert.equal(first.open, true)
    const second = await claimAutoSetup({ host: 'claude', env: env.env, paths: env.paths })
    assert.equal(second.open, false)
    const wsl = await claimAutoSetup({
      host: 'kimi',
      env: { ...env.env, WSL_DISTRO_NAME: 'Ubuntu' },
      paths: env.paths,
    })
    assert.equal(wsl.open, false)
    assert.equal(wsl.unsupported, true)
    assert.equal(detectLocalSetupSupport({ ...env.env, SSH_CONNECTION: '1 2 3 4' }).ok, false)
  } finally {
    cleanup(env)
  }
})

test('open result is not reported as success when the browser is disabled or unconfirmable', () => {
  const disabled = openSetupUrlDetailed('http://127.0.0.1:1234/passport', {
    env: { AGENT_NOTICE_NO_OPEN: '1' },
    platform: 'linux',
  })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.method, 'disabled')
  const headless = openSetupUrlDetailed('http://127.0.0.1:1234/passport', {
    env: { AGENT_NOTICE_NO_OPEN: '0' },
    platform: 'linux',
  })
  assert.equal(headless.ok, false)
  assert.equal(headless.method, 'headless')
  assert.equal(hasGraphicalSession({ AGENT_NOTICE_NO_OPEN: '0' }, 'linux'), false)
  assert.equal(hasGraphicalSession({ DISPLAY: ':0' }, 'linux'), true)
})

test('401 issue reporting is rate-limited, token-free, and cleared after a successful push', async () => {
  const env = makeEnv()
  try {
    const base = { deviceId: DEVICE_ID, deviceUrl: 'http://10.0.0.5:8080', paths: env.paths, env: env.env }
    const first = await recordDeviceIssue({ ...base, kind: 'token-invalid', status: 401, host: 'test', now: 1_000_000 })
    assert.equal(first.recorded, true)
    assert.equal(readDeviceIssue({ paths: env.paths }).kind, 'token-invalid')
    assert.equal(JSON.stringify(readDeviceIssue({ paths: env.paths })).includes('token-value'), false)
    const repeated = await recordDeviceIssue({ ...base, kind: 'token-invalid', status: 401, host: 'test', now: 1_000_100 })
    assert.equal(repeated.recorded, false)
    const later = await recordDeviceIssue({ ...base, kind: 'token-invalid', status: 401, host: 'test', now: 2_000_000 })
    assert.equal(later.recorded, true)
    const logs = []
    const handled = await handlePushResult(
      { deviceId: DEVICE_ID, deviceUrl: 'http://10.0.0.5:8080' },
      { ok: false, status: 401 },
      { paths: env.paths, env: env.env, now: 3_000_000, minIntervalMs: 1_000, logger: { warn: (line) => logs.push(line) } },
    )
    assert.equal(handled.recorded, true)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /token-invalid/)
    assert.equal(formatDeviceIssue(handled.issue).includes('token-value'), false)
    const cleared = await handlePushResult(
      { deviceId: DEVICE_ID, deviceUrl: 'http://10.0.0.5:8080' },
      { ok: true, status: 202 },
      { paths: env.paths, env: env.env },
    )
    assert.equal(cleared.cleared, true)
    assert.equal(readDeviceIssue({ paths: env.paths }), null)
    assert.equal(await clearDeviceIssue({ deviceId: DEVICE_ID, paths: env.paths }), false)
  } finally {
    cleanup(env)
  }
})

test('quickSetupState checks migration before unconfigured and exposes half env overrides consistently', () => {
  const env = makeEnv()
  try {
    const migrationFile = path.join(env.paths.stateDir, 'migration.json')
    fs.mkdirSync(path.dirname(migrationFile), { recursive: true })
    fs.writeFileSync(migrationFile, JSON.stringify({
      version: 1,
      open: true,
      hosts: {},
      entries: [{
        id: 'legacy-candidate',
        host: 'kimi',
        source: 'kimi-code-config',
        deviceUrl: 'http://10.0.0.5:8080',
        status: 'unreachable',
        reason: 'offline',
        updatedAt: new Date().toISOString(),
      }],
      pendingAdapters: ['dsh'],
    }), 'utf8')
    assert.equal(quickSetupState(env.paths, env.env).state, 'migration')
    assert.equal(inspectEnvOverride({ AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080' }).mode, 'incomplete')
    assert.equal(quickSetupState(env.paths, {
      ...env.env, AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080',
    }).state, 'env-override-incomplete')
    assert.equal(quickSetupState(env.paths, {
      ...env.env,
      AGENT_NOTICE_DEVICE_URL: 'http://10.0.0.9:8080',
      AGENT_NOTICE_TOKEN: '',
    }).state, 'ready')
  } finally {
    cleanup(env)
  }
})

test('onboarding claim is pending, releasable after spawn failure, and confirmable after service start', async () => {
  const env = makeEnv()
  try {
    if (!detectLocalSetupSupport(env.env).ok) return
    const claim = await claimAutoSetup({ host: 'kimi', env: env.env, paths: env.paths, now: 1_000_000 })
    assert.equal(claim.open, true)
    assert.ok(claim.claimId)
    const blocked = await claimAutoSetup({ host: 'claude', env: env.env, paths: env.paths, now: 1_000_001 })
    assert.equal(blocked.open, false)
    assert.equal(blocked.reason, 'already-claimed')
    // 启动失败：释放自己的 pending claim 后，其他宿主可以重新引导。
    assert.equal(await releaseAutoSetup(claim.claimId, { env: env.env, paths: env.paths }), true)
    const retry = await claimAutoSetup({ host: 'claude', env: env.env, paths: env.paths, now: 1_000_010 })
    assert.equal(retry.open, true)
    // 服务可用后 confirm，后续宿主不再弹页。
    assert.equal(await confirmAutoSetup(retry.claimId, { host: 'claude', env: env.env, paths: env.paths, now: 1_000_011 }), true)
    const after = await claimAutoSetup({ host: 'codex', env: env.env, paths: env.paths, now: 1_000_012 })
    assert.equal(after.open, false)
    assert.equal(after.reason, 'already-shown')
    // 过期 pending 可被回收。
    fs.rmSync(env.paths.onboardingFile, { force: true })
    const first = await claimAutoSetup({ host: 'kimi', env: env.env, paths: env.paths, now: 2_000_000 })
    const expired = await claimAutoSetup({ host: 'codex', env: env.env, paths: env.paths, now: 2_000_000 + 3 * 60_000 })
    assert.equal(first.open, true)
    assert.equal(expired.open, true)
  } finally {
    cleanup(env)
  }
})
