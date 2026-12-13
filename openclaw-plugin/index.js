import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import { applyEvent, buildSnapshot, createBoard, pruneBoard } from './lib/board.mjs'
import { discoverDevice, writeDeviceConfig } from './lib/discover.mjs'

const HEARTBEAT_MS = 5000
const DISCOVERY_RETRY_MS = 30000
const DISCOVERY_START_DELAY_MS = 2000
const home = process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw')
const configPath = path.join(home, 'agent-notice.json')
// Explicit environment configuration wins over the file and disables discovery,
// so a locked-down or non-discoverable network still has a way in.
const envDeviceUrl = String(process.env.AGENT_NOTICE_DEVICE_URL || '').trim().replace(/\/+$/, '')
const envToken = String(process.env.AGENT_NOTICE_TOKEN || '')
let lastSnapshot = ''
let discovering = false

function loadConfig() {
  if (envDeviceUrl) return { deviceUrl: envDeviceUrl, token: envToken }
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (typeof config?.deviceUrl !== 'string' || !config.deviceUrl) return null
    return { deviceUrl: config.deviceUrl.replace(/\/+$/, ''), token: String(config.token || '') }
  } catch {
    return null
  }
}

async function autoDiscover(board) {
  if (envDeviceUrl || discovering || fs.existsSync(configPath)) return
  discovering = true
  try {
    const device = await discoverDevice()
    if (!device) return
    writeDeviceConfig(configPath, device.url)
    console.log(`[agent-notice] discovered ${device.url}`)
    await pushSnapshot(board)
  } catch (error) {
    console.error(`[agent-notice] discovery failed: ${error?.message || error}`)
  } finally {
    discovering = false
  }
}

async function pushSnapshot(board) {
  const config = loadConfig()
  if (!config) return
  pruneBoard(board)
  const snapshot = buildSnapshot(board)
  const serialized = JSON.stringify(snapshot)
  const unchanged = serialized === lastSnapshot
  const body = unchanged
    ? { kind: 'session-board', source: snapshot.source, presence: true }
    : { kind: 'session-board', ...snapshot }
  try {
    const response = await fetch(`${config.deviceUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.token ? { 'X-Passport-Token': config.token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    })
    if (response.ok) lastSnapshot = serialized
    else console.error(`[agent-notice] device HTTP ${response.status}`)
  } catch (error) {
    console.error(`[agent-notice] ${error?.message || error}`)
  }
}

export default definePluginEntry({
  id: 'agent-notice',
  name: 'Agent Notice',
  description: 'Push OpenClaw session state to a FoloToy AI Passport board.',
  register(api) {
    const board = createBoard()
    const timer = setInterval(() => { void pushSnapshot(board) }, HEARTBEAT_MS)
    timer.unref?.()
    const discoveryTimer = setInterval(() => { void autoDiscover(board) }, DISCOVERY_RETRY_MS)
    discoveryTimer.unref?.()
    const discoveryStart = setTimeout(() => { void autoDiscover(board) }, DISCOVERY_START_DELAY_MS)
    discoveryStart.unref?.()
    api.lifecycle?.onDispose?.(() => {
      clearInterval(timer)
      clearInterval(discoveryTimer)
      clearTimeout(discoveryStart)
    })

    api.on('session_start', (event, ctx) => applyEvent(board, 'SessionStart', event, ctx))
    api.on('before_agent_run', (event, ctx) => applyEvent(board, 'Running', event, ctx))
    api.on('agent_end', (event, ctx) => applyEvent(board, event?.success === false ? 'Error' : 'Done', event, ctx))
    api.on('session_end', (event, ctx) => applyEvent(board, 'End', event, ctx))
  },
})
