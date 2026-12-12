import fs from 'node:fs'
import path from 'node:path'
import {
  daemonIdentity,
  daemonLockPath,
  daemonPidPath,
  daemonVersionPath,
  loadConfig,
  loadState,
  pluginStillInstalled,
  pushBoard,
  refreshSessionTitles,
} from './lib/core.mjs'

const HEARTBEAT_MS = 5000
// Keep a presence heartbeat while any session exists, including idle sessions.
// The device uses the 5 s snapshot to show the source as connected.
const IDLE_EXIT_MS = 24 * 60 * 60 * 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function cleanup() {
  try {
    const pid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
    if (pid !== process.pid) return
  } catch {
    return
  }
  fs.rmSync(daemonPidPath, { force: true })
  fs.rmSync(daemonLockPath, { force: true })
}

async function stopExisting() {
  try {
    const pid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
    if (pid && pid !== process.pid) {
      try { process.kill(pid) } catch {}
    }
  } catch {}
  fs.rmSync(daemonPidPath, { force: true })
  fs.rmSync(daemonLockPath, { force: true })
}

async function main() {
  if (process.argv.includes('--stop')) {
    await stopExisting()
    console.log('agent-notice daemon stopped')
    return
  }

  fs.mkdirSync(path.dirname(daemonPidPath), { recursive: true })
  fs.writeFileSync(daemonPidPath, String(process.pid))

  const stop = () => {
    cleanup()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)

  for (;;) {
    if (!pluginStillInstalled()) break
    try {
      if (fs.readFileSync(daemonVersionPath, 'utf8').trim() !== daemonIdentity()) break
    } catch {
      break
    }

    const config = loadConfig()
    if (!config) break

    const state = loadState()
    refreshSessionTitles(state)
    const sessions = Object.keys(state.sessions).length
    if (sessions === 0) {
      await pushBoard(state, config)
      break
    }

    const running = Object.values(state.sessions)
      .some((session) => session && session.state === 'running' &&
        Date.now() - (Number(session.updatedAt) || 0) <= 10 * 60 * 1000)

    if (!running && Date.now() - (Number(state.updatedAt) || 0) > IDLE_EXIT_MS) break

    await pushBoard(state, config)
    await sleep(HEARTBEAT_MS)
  }

  cleanup()
}

main().catch(() => {
  cleanup()
  process.exit(0)
})
