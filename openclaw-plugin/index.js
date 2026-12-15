import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import {
  isAgentLifecycleYieldedWaiting,
  resolveAgentRunLifecycleTerminalFacts,
} from 'openclaw/plugin-sdk/agent-lifecycle'
import { applyEvent, buildSnapshot, createBoard, pruneBoard, settledLifecycleState } from './lib/board.mjs'
import { ensureSetupServer, maybeOpenSetup } from './lib/onboarding.mjs'
import { describeSharedConfig, loadActiveDeviceConfig } from './shared/host-config.mjs'
import { formatDeviceIssue, handlePushResult, readDeviceIssue } from './shared/issues.mjs'
import { hostMigrationReported, runMigration } from './shared/migration.mjs'
import { createBoardPusher } from './shared/protocol.mjs'

const HEARTBEAT_MS = 5000
const pushSnapshotBoard = createBoardPusher({ source: 'OpenClaw' })

// 每次推送都重新读取共享配置的当前设备；宿主不再自动发现或写入设备配置。
function loadConfig() {
  return loadActiveDeviceConfig()
}

async function pushSnapshot(board) {
  const config = loadConfig()
  if (!config) return
  pruneBoard(board)
  const snapshot = buildSnapshot(board)
  try {
    const result = await pushSnapshotBoard(config, snapshot.sessions)
    await handlePushResult(config, result, { host: 'openclaw' }).catch(() => {})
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
    api.lifecycle?.onDispose?.(() => {
      clearInterval(timer)
    })

    // 最早可用时机：迁移旧配置，未配置时按全机器级 marker 启动一次 setup 流程。
    void (async () => {
      try {
        if (!hostMigrationReported('openclaw')) await runMigration({ host: 'openclaw' })
      } catch (error) {
        console.error(`[agent-notice] migration skipped: ${error?.message || error}`)
      }
      try {
        await maybeOpenSetup()
      } catch (error) {
        console.error(`[agent-notice] onboarding skipped: ${error?.message || error}`)
      }
    })()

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

    // 配网页由按需启动的共享 loopback setup-server 提供。不要在 Gateway 上注册
    // /passport：把带 #cap 的 URL 返回给未经能力认证的本机调用方会绕过会话能力保护。
    console.log('[agent-notice] setup page: run `openclaw agent-notice url` (local loopback setup-server)')

    // Gateway 常常是后台服务，日志不一定会被用户看到；给它一个能主动问的命令。
    // 命令必须在清单的 cliCommands 里声明，否则 root CLI 在加载插件前就拒绝这个名字。
    api.registerCli?.(({ program, config }) => {
      const agentNotice = program
        .command('agent-notice')
        .description('AI Passport 配置页地址与状态')
      agentNotice
        .command('url')
        .description('启动/读取本机 setup-server 并打印配网页地址')
        .action(async () => {
          const info = await ensureSetupServer({ open: false })
          if (info?.url) {
            console.log(info.url)
          } else {
            console.error('AI Passport setup service could not be started on this host. Run OpenClaw on the same Windows/macOS/Linux login session as the device and browser.')
            process.exitCode = 1
          }
        })
      agentNotice
        .command('status')
        .description('打印共享设备配置与认证问题摘要（不含 token）')
        .action(() => {
          const shared = describeSharedConfig()
          if (shared.override?.mode === 'complete') {
            console.log(`Environment override (complete URL+token): ${shared.override.deviceUrl} (token ${shared.override.hasToken ? 'provided' : 'empty'})`)
          } else if (shared.override?.mode === 'incomplete') {
            console.log(`WARNING: incomplete environment override (${shared.override.kind}): ${shared.override.reason}`)
          }
          if (shared.status !== 'ok') {
            console.log(`Shared device config: ${shared.status}${shared.error ? ` (${shared.error})` : ''}`)
          } else if (shared.active) {
            console.log(`Active device (${shared.active.source === 'env' ? 'env override' : 'shared config'}): ${shared.active.deviceId || '(env override)'} -> ${shared.active.deviceUrl}`)
            console.log(`Token: ${shared.active.hasToken ? 'saved' : 'not set'}`)
          } else {
            console.log('Active device: (none)')
          }
          const issue = readDeviceIssue()
          if (issue) console.log(formatDeviceIssue(issue))
        })
    }, {
      descriptors: [{ name: 'agent-notice', description: 'AI Passport 配置页地址与状态', hasSubcommands: true }],
    })
  },
})
