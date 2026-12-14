#!/usr/bin/env node
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import {
  clearConfig,
  configPath,
  loadConfig,
  normalizeDeviceUrl,
  saveConfig,
} from './lib/core.mjs'
import { discoverDevice } from './shared/discovery.mjs'

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

async function checkDevice(url, token) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const headers = token ? { 'X-Passport-Token': token } : {}
    const response = await fetch(`${url}/api/v1/health`, { headers, signal: controller.signal })
    const body = await response.json().catch(() => ({}))
    return { ok: response.ok, status: response.status, body }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}

async function findDeviceOnLan() {
  console.log('No device URL given; scanning the local /24 ...')
  const found = await discoverDevice()
  if (found) console.log(`Found ${found.url}${found.firmware ? ` (firmware ${found.firmware})` : ''}`)
  return found
}

async function main() {
  if (process.argv.includes('--clear')) {
    clearConfig()
    console.log('Agent Notice configuration cleared.')
    return
  }

  const existing = loadConfig()
  let rawUrl = argValue('--url') || existing?.deviceUrl
  let token = argValue('--token') ?? existing?.token ?? ''

  if (!rawUrl && !process.argv.includes('--interactive')) {
    const found = await findDeviceOnLan()
    rawUrl = found?.url
  }

  if (!rawUrl) {
    const rl = readline.createInterface({ input, output })
    rawUrl = await rl.question('Device URL (e.g. http://192.168.1.20:8080): ')
    token = await rl.question('Device token (leave empty if unset): ')
    rl.close()
  }

  const deviceUrl = normalizeDeviceUrl(rawUrl)
  const result = await checkDevice(deviceUrl, token)
  if (!result.ok) {
    console.error(`Health check failed: ${result.error || `HTTP ${result.status}`}`)
    console.error(`URL: ${deviceUrl}/api/v1/health`)
    console.error('Make sure the device is on the same 2.4 GHz LAN, or pass the token with --token.')
    process.exitCode = 1
    return
  }

  saveConfig({ deviceUrl, token })
  console.log(`Saved: ${configPath}`)
  console.log(JSON.stringify(result.body))
  console.log('Run a Codex session; hooks installed by install.mjs will push board updates.')
}

main().catch((error) => {
  console.error(error?.message || error)
  process.exitCode = 1
})
