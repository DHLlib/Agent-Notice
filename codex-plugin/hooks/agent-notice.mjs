#!/usr/bin/env node
import {
  applyHook,
  ensureDaemon,
  maybeStartDiscovery,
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

  const state = await withState((next) => applyHook(next, payload))
  const hasSessions = Object.keys(state.sessions).length > 0
  if (hasSessions) {
    maybeStartDiscovery()
    ensureDaemon()
  }
  if (payload.hook_event_name === 'SessionStart') maybeOpenSetup()
}

main().then(() => {
  // 显式退出：daemon / setup-web 是 detached 子进程，不能因为它们的存在拖住 hook 的退出。
  process.exit(0)
}, (error) => {
  // Hooks must fail open: never block Codex because the device is offline.
  console.error(`[agent-notice] ${error?.message || error}`)
  process.exit(0)
})
