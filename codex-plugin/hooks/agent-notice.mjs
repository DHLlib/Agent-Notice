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

  await migrateHostConfigs()
  const state = await withState((next) => applyHook(next, payload))
  const hasSessions = Object.keys(state.sessions).length > 0
  if (hasSessions) {
    ensureDaemon()
  }
  // 安装/更新后的第一次事件就打开配置页：继续一个旧会话时不会触发 SessionStart，
  // 只挂在 SessionStart 上会漏掉 onboarding（marker 保证每个安装身份只弹一次）。
  await maybeOpenSetup()
}

main().then(() => {
  // 显式退出：daemon / setup-web 是 detached 子进程，不能因为它们的存在拖住 hook 的退出。
  process.exit(0)
}, (error) => {
  // Hooks must fail open: never block Codex because the device is offline.
  console.error(`[agent-notice] ${error?.message || error}`)
  process.exit(0)
})
