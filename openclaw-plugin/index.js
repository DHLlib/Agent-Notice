import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import { applyEvent, buildSnapshot, createBoard } from './lib/board.mjs'

const HEARTBEAT_MS = 5000
const home = process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw')
const configPath = path.join(home, 'agent-notice.json')

function loadConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (typeof config?.deviceUrl !== 'string' || !config.deviceUrl) return null
    return { deviceUrl: config.deviceUrl.replace(/\/+$/, ''), token: String(config.token || '') }
  } catch {
    return null
  }
}

async function pushSnapshot(board) {
  const config = loadConfig()
  if (!config) return
  const snapshot = buildSnapshot(board)
  try {
    const response = await fetch(`${config.deviceUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.token ? { 'X-Passport-Token': config.token } : {}),
      },
      body: JSON.stringify({ kind: 'session-board', ...snapshot }),
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) console.error(`[agent-notice] device HTTP ${response.status}`)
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

    api.on('session_start', (event) => applyEvent(board, 'SessionStart', event))
    api.on('before_agent_run', (event) => applyEvent(board, 'Running', event))
    api.on('agent_end', (event) => applyEvent(board, event?.success === false ? 'Error' : 'Done', event))
    api.on('session_end', (event) => applyEvent(board, 'End', event))
  },
})
