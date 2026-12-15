#!/usr/bin/env node
import {
  applyHook,
  ensureDaemon,
  migrateHostConfigs,
  readStdin,
  withState,
} from '../lib/core.mjs'
import { maybeOpenSetup } from '../lib/onboarding.mjs'

async function main() {
  const input = await readStdin()
  if (!input.trim()) return
  const payload = JSON.parse(input)
  if (!payload || typeof payload !== 'object') return
  if (typeof payload.session_id !== 'string' || !payload.session_id) return
  // Subagent hooks share the parent session_id; only the main session owns a board row.
  if (payload.agent_id && payload.agent_id !== 'main') return

  if (payload.hook_event_name === 'SessionStart') await migrateHostConfigs()
  const state = await withState((next) => applyHook(next, payload))
  const hasSessions = Object.keys(state.sessions).length > 0
  if (hasSessions) ensureDaemon()
  if (payload.hook_event_name === 'SessionStart') await maybeOpenSetup()
}

main().catch((error) => {
  // Hooks must fail open: never block Claude Code because the device is offline.
  console.error(`[agent-notice] ${error?.message || error}`)
  process.exitCode = 0
})
