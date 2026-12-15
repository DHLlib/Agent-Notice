// packages/shared/src/cli.mjs
//
// 各 JS 宿主 setup.mjs 共用的显式配对 CLI。
// - 不再自动发现设备；
// - 网络配对只验证/保存已有 token（只读 auth + 一次测试通知），不改写设备 token；
// - 写入共享配置由配对内核在锁内完成，宿主不再写自己的旧配置文件。
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { normalizeDeviceUrl, parseHealth, probeHealth } from './protocol.mjs'
import { clearActiveDevice, pairDevice } from './pairing.mjs'
import { describeSharedConfig } from './host-config.mjs'
import { formatDeviceIssue, readDeviceIssue } from './issues.mjs'
import { normalizeDeviceId, resolveSharedPaths } from './registry.mjs'

function printStatus(shared) {
  const override = shared.override
  if (override?.mode === 'complete') {
    console.log(`Environment override (complete URL+token): ${override.deviceUrl} (token ${override.hasToken ? 'provided' : 'empty'})`)
    console.log('Shared config is not used for the active device while AGENT_NOTICE_DEVICE_URL + AGENT_NOTICE_TOKEN are set.')
  } else if (override?.mode === 'incomplete') {
    console.log(`WARNING: incomplete environment override (${override.kind}): ${override.reason}`)
    console.log('Set both AGENT_NOTICE_DEVICE_URL and AGENT_NOTICE_TOKEN, or unset both; hosts treat half overrides as unconfigured.')
  }
  const issue = readDeviceIssue()
  if (issue) console.log(formatDeviceIssue(issue))
  if (shared.status !== 'ok') {
    console.log(`Shared device config: ${shared.status}${shared.error ? ` (${shared.error})` : ''}`)
    return
  }
  console.log(`Shared device config: ${shared.path}`)
  if (!shared.active) {
    console.log('Active device: (none)')
  } else {
    console.log(`Active device (${shared.active.source === 'env' ? 'env override' : 'shared config'}): ${shared.active.deviceId || '(env override)'} -> ${shared.active.deviceUrl}`)
    console.log(`Token: ${shared.active.hasToken ? 'saved' : 'not set'}`)
  }
  for (const device of shared.devices) {
    console.log(`  - ${device.deviceId} ${device.deviceUrl}${device.active ? ' (active)' : ''}${device.hasToken ? ' [token saved]' : ''}`)
  }
}

function formatTest(test) {
  if (!test?.attempted) return ''
  if (test.accepted) return `Test notification queued (HTTP ${test.status || 202}); it is only queued, not guaranteed visible.`
  if (test.kind === 'queue-full') return 'Test notification rejected: device returned HTTP 503 (queue full/unavailable).'
  if (test.kind === 'unauthorized') return 'Test notification rejected: HTTP 401.'
  return `Test notification failed (${test.kind || 'unknown'}); it will not be retried automatically.`
}

/**
 * @returns {Promise<{ok:boolean, [key:string]: any}>} 调用方据此设置进程退出码。
 */
export async function runSetupCli({
  host = 'agent-notice',
  pluginLabel = 'Agent Notice',
  args = process.argv.slice(2),
  env = process.env,
  paths = resolveSharedPaths(env),
} = {}) {
  const argValue = (name) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
  }
  const has = (name) => args.includes(name)

  if (has('--help') || has('-h')) {
    console.log(`Usage: node setup.mjs --url http://<device-ip>:8080 [--token <token>] [--accept-open] [--no-test]`)
    console.log('       node setup.mjs --status')
    console.log('       node setup.mjs --clear          (clear the active selection only; saved devices/tokens are kept)')
    console.log('       node setup.mjs --interactive')
    console.log(`For USB provisioning (and changing/clearing the device token), open the ${pluginLabel} setup page.`)
    return { ok: true }
  }

  if (has('--status')) {
    printStatus(describeSharedConfig({ env, paths }))
    return { ok: true }
  }

  if (has('--clear')) {
    const result = await clearActiveDevice({ env, paths })
    if (!result.ok) {
      console.error(`Failed to clear active device: ${result.error || result.status}`)
      return { ok: false, error: result.error }
    }
    console.log(result.changed
      ? 'Cleared the active device selection. Saved devices and their tokens were kept.'
      : 'No active device was selected.')
    return result
  }

  let rawUrl = argValue('--url')
  let tokenDefined = args.includes('--token')
  let token = tokenDefined ? argValue('--token') : ''
  if (!rawUrl && has('--interactive')) {
    const rl = readline.createInterface({ input, output })
    try {
      rawUrl = await rl.question('Device URL (e.g. http://192.168.1.20:8080): ')
      if (!tokenDefined) token = await rl.question('Device token (leave empty if unset): ')
    } finally {
      rl.close()
    }
  }
  if (!rawUrl) {
    console.error(`No device URL given. Use the ${pluginLabel} setup page for USB provisioning and network pairing,`)
    console.error('or pass --url http://<device-ip>:8080 (optionally --token <token>).')
    printStatus(describeSharedConfig({ env, paths }))
    return { ok: false, error: 'device URL is required' }
  }

  let deviceUrl
  try {
    deviceUrl = normalizeDeviceUrl(rawUrl)
  } catch (error) {
    console.error(error.message)
    return { ok: false, error: error.message }
  }

  // 只读 health 先取得 deviceId；新固件能力字段缺失时按固件不支持处理。
  const health = await probeHealth({ deviceUrl, token: '' }, { timeoutMs: 3000 })
  if (!health.status) {
    console.error(`Health check failed: ${health.error || 'unreachable'}`)
    return { ok: false, error: health.error || 'unreachable' }
  }
  if (!health.ok) {
    console.error(`Health check failed: HTTP ${health.status}`)
    return { ok: false, error: `HTTP ${health.status}` }
  }
  const parsed = parseHealth(health.json)
  if (!parsed.ok) {
    console.error(`Firmware unsupported: ${parsed.reason || parsed.kind}. Upgrade the device firmware before pairing.`)
    return { ok: false, error: 'firmware unsupported' }
  }
  const deviceId = normalizeDeviceId(parsed.deviceId)
  if (!deviceId) {
    console.error('Firmware returned an invalid deviceId.')
    return { ok: false, error: 'invalid deviceId' }
  }

  const result = await pairDevice({
    deviceId,
    deviceUrl,
    token,
    makeActive: true,
    acceptOpen: has('--accept-open'),
    env,
    paths,
    sendTest: !has('--no-test'),
    testSummary: 'Pairing succeeded.',
  })
  if (!result.ok) {
    console.error(`Pairing failed (${result.state || 'unknown'}): ${result.error || ''}`.trim())
    if (result.state === 'device-open') {
      console.error('The device is open while a local token is saved. Re-run with --accept-open only if you accept clearing the local token.')
    }
    if (result.state === 'token-required') console.error('Pass the token with --token, or configure it over USB first.')
    return result
  }
  console.log(`Paired ${result.deviceId} at ${result.deviceUrl} (saved to shared config; active device updated).`)
  if (result.usedLocalToken) console.log('Used the token already saved for this deviceId.')
  const testText = formatTest(result.test)
  if (testText) console.log(testText)
  return result
}
