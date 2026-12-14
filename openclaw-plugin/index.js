import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from 'openclaw/plugin-sdk/agent-lifecycle'
import { applyEvent, buildSnapshot, createBoard, pruneBoard, settledLifecycleState } from './lib/board.mjs'
import { discoverDevice, writeDeviceConfig } from './lib/discover.mjs'
import { createSetupRoute, resolveSetupUrl } from './lib/setup-route.mjs'
import { createFileConfigStore } from './shared/config.mjs'
import { createBoardPusher } from './shared/protocol.mjs'
import { readPluginVersion } from './shared/version.mjs'

const pluginDir = path.dirname(fileURLToPath(import.meta.url))
const packageVersion = readPluginVersion(pluginDir, ['package.json'])

const HEARTBEAT_MS = 5000
const DISCOVERY_RETRY_MS = 30000
const DISCOVERY_START_DELAY_MS = 2000
const home = process.env.OPENCLAW_HOME || path.join(os.homedir(), '.openclaw')
const configPath = path.join(home, 'agent-notice.json')
// 环境变量优先；显式配置会关闭自动发现，保证受限网络下仍能工作。
const envConfigured = String(process.env.AGENT_NOTICE_DEVICE_URL || '').trim() !== ''
const configStore = createFileConfigStore({ file: configPath })
const pushSnapshotBoard = createBoardPusher({ source: 'OpenClaw' })
let discovering = false

function loadConfig() {
  return configStore.load()
}

async function autoDiscover(board) {
  if (envConfigured || discovering || fs.existsSync(configPath)) return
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
  try {
    const result = await pushSnapshotBoard(config, snapshot.sessions)
    if (!result.ok && result.status) console.error(`[agent-notice] device HTTP ${result.status}`)
    else if (!result.ok) console.error(`[agent-notice] ${result.error}`)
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

    // OpenClaw 的 typed hook 是 attempt 级：一次执行重试/回退/等待子任务时
    // 会反复触发 before_agent_run 与 agent_end。若把每个 agent_end 当 done，
    // 看板就会在 running/done 之间跳。终态改由已结算的 lifecycle 事件决定。
    const hasSettledLifecycle = typeof api.agent?.events?.registerAgentEventSubscription === 'function'
    if (hasSettledLifecycle) {
      api.agent.events.registerAgentEventSubscription({
        id: 'session-board-lifecycle',
        streams: ['lifecycle'],
        phases: ['end', 'error'],
        handle(event) {
          const state = settledLifecycleState(event, {
            isYieldedWaiting: isAgentLifecycleYieldedWaiting,
            terminalStatus: (data) =>
              resolveAgentRunLifecycleTerminalFacts({ phase: data.phase, data }).status,
          })
          if (!state) return
          applyEvent(board, state === 'done' ? 'Done' : 'Error', event)
        },
      })
    } else {
      console.warn('[agent-notice] OpenClaw lacks lifecycle subscriptions; falling back to agent_end states')
    }

    api.on('session_start', (event, ctx) => applyEvent(board, 'SessionStart', event, ctx))
    api.on('before_agent_run', (event, ctx) => applyEvent(board, 'Running', event, ctx))
    api.on('agent_end', (event, ctx) => {
      if (hasSettledLifecycle) {
        applyEvent(board, 'Observe', event, ctx)
        return
      }
      applyEvent(board, event?.success === false ? 'Error' : 'Done', event, ctx)
    })
    api.on('session_end', (event, ctx) => applyEvent(board, 'End', event, ctx))

    // 配置页挂在 Gateway 自己的 HTTP 服务上，用 plugin 级鉴权 + 回环校验。
    const handleSetupRoute = createSetupRoute({
      pageRoot: path.join(pluginDir, 'web'),
      version: packageVersion,
      store: configStore,
    })
    const gatewayUrl = resolveSetupUrl({ configFile: path.join(home, 'openclaw.json') })
    api.registerHttpRoute?.({
      path: '/passport',
      auth: 'plugin',
      match: 'prefix',
      handler: handleSetupRoute,
    })
    // Gateway 对未知路径有 SPA 兜底，装没装都返回 200，用户看不出入口在哪；
    // 启动时把地址打出来，至少能在日志里找到。
    console.log(`[agent-notice] setup page: ${gatewayUrl}`)

    // Gateway 常常是后台服务，日志不一定会被用户看到；给它一个能主动问的命令。
    // 命令必须在清单的 cliCommands 里声明，否则 root CLI 在加载插件前就拒绝这个名字。
    api.registerCli?.(({ program, config }) => {
      program
        .command('agent-notice')
        .description('AI Passport 配置页地址')
        .command('url')
        .description('打印本机配置页地址')
        .action(() => {
          console.log(resolveSetupUrl({ config }))
        })
    }, {
      descriptors: [{ name: 'agent-notice', description: 'AI Passport 配置页地址', hasSubcommands: true }],
    })
  },
})
