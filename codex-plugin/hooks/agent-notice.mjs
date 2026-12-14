#!/usr/bin/env node
import {
  applyHook,
  ensureDaemon,
  maybeStartDiscovery,
  readStdin,
  withState,
} from '../lib/core.mjs'

async function main() {
  const input = await readStdin()
  if (!input.trim()) return
  const payload = JSON.parse(input)
  if (!payload || typeof payload !== 'object') return
  if (typeof payload.session_id !== 'string' || !payload.session_id) return

  const state = await withState((next) => applyHook(next, payload))
  const hasSessions = Object.keys(state.sessions).length > 0
  if (hasSessions) {
    maybeStartDiscovery()
    ensureDaemon()
  }
}

main().catch((error) => {
  // Hooks must fail open: never block Codex because the device is offline.
  console.error(`[agent-notice] ${error?.message || error}`)
  process.exitCode = 0
})
