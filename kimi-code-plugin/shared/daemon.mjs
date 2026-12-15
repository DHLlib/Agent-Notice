// packages/shared/src/daemon.mjs
//
// 插件后台守护进程的唯一实现。kimi-code 与 claude-code 的 daemon.mjs 原本逐字节相同，
// 差异全在各宿主的 lib/core.mjs 里：数据目录、daemon.pid / daemon.lock / daemon.version 路径、
// 安装判定、身份串、看板来源名。守护循环本身与宿主无关，所以只把核心模块当作参数。
//
// 注意：build.mjs 会把本文件原样复制成 <plugin>/shared/daemon.mjs。
// 同一份源码在 packages/shared/src 和 <plugin>/shared 下的相对深度不同，
// 所以 core 的位置不能写死成相对路径，必须由宿主用 import.meta.url 算出绝对地址传进来。

import fs from 'node:fs'
import path from 'node:path'
import { handlePushResult } from './issues.mjs'

const HEARTBEAT_MS = 5000
// 只要还有会话就继续 presence 心跳，包含空闲会话：
// 设备靠每 5 秒一次的完整快照把来源显示为「已连接」。
const IDLE_EXIT_MS = 24 * 60 * 60 * 1000

// 宿主核心必须提供的接口。缺一个就说明插件装坏了或版本不匹配；
// 旧版是 static import，会在加载阶段直接报错，这里保持同样「大声失败」的行为，
// 避免做成静默退出后无从排查。
const REQUIRED_CORE = [
  'daemonIdentity',
  'daemonLockPath',
  'daemonPidPath',
  'daemonVersionPath',
  'loadConfig',
  'loadState',
  'pluginStillInstalled',
  'pushBoard',
  'refreshSessionTitles',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 运行守护进程，直到应当退出为止（插件被卸载/禁用、安装身份变化、无配置、空闲超时）。
 *
 * @param {{ coreModulePath: string }} descriptor
 *   coreModulePath：宿主 lib/core.mjs 的绝对 file URL。其余行为全部由该模块决定。
 */
export async function runDaemon({ coreModulePath } = {}) {
  if (!coreModulePath) throw new Error('runDaemon requires coreModulePath')

  const core = await import(coreModulePath)
  for (const name of REQUIRED_CORE) {
    if (typeof core[name] === 'undefined') {
      throw new Error(`daemon core is missing export: ${name}`)
    }
  }
  const {
    daemonIdentity,
    daemonLockPath,
    daemonPidPath,
    daemonVersionPath,
    loadConfig,
    loadState,
    pluginStillInstalled,
    pushBoard,
    refreshSessionTitles,
  } = core

  function dropDaemonFiles() {
    fs.rmSync(daemonPidPath, { force: true })
    fs.rmSync(daemonLockPath, { force: true })
  }

  // 只清理自己写的 pid：并发启动时可能已经有新实例接管了 pid / lock，
  // 那时的文件属于新实例，删掉会让它变成没人管的后台进程。
  function cleanup() {
    try {
      const pid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
      if (pid !== process.pid) return
    } catch {
      return
    }
    dropDaemonFiles()
  }

  // --stop 供 setup / 卸载脚本使用：结束上一个实例并清掉它留下的文件。
  function stopExisting() {
    try {
      const pid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
      if (pid && pid !== process.pid) {
        try { process.kill(pid) } catch {}
      }
    } catch {}
    dropDaemonFiles()
  }

  async function main() {
    // --stop 必须先于写 pid 处理，否则会把自己写进去又立刻删掉，
    // 反而可能抹掉正在运行的实例的 pid 文件。
    if (process.argv.includes('--stop')) {
      stopExisting()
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
      if (!config) {
        // 未配置时不再退出：共享配置可能在另一个宿主完成配对后出现，
        // 守护进程每次循环重新读取活动设备（不缓存），下一次心跳就能开始推送。
        await sleep(HEARTBEAT_MS)
        continue
      }

      const state = loadState()
      refreshSessionTitles(state)
      const sessions = Object.keys(state.sessions).length
      // 没有会话时推一次空看板（把设备上的旧内容清掉）后退出，不留常驻进程。
      if (sessions === 0) {
        const result = await pushBoard(state, config)
        await handlePushResult(config, result, {}).catch(() => {})
        break
      }

      const running = Object.values(state.sessions)
        .some((session) => session && session.state === 'running' &&
          Date.now() - (Number(session.updatedAt) || 0) <= 10 * 60 * 1000)

      if (!running && Date.now() - (Number(state.updatedAt) || 0) > IDLE_EXIT_MS) break

      const result = await pushBoard(state, config)
      await handlePushResult(config, result, {}).catch(() => {})
      await sleep(HEARTBEAT_MS)
    }

    cleanup()
  }

  try {
    await main()
  } catch {
    // 守护进程由宿主 hook 在后台拉起，异常不能抛到宿主输出里，
    // 也不该以非 0 退出码留下错误记录；清理完按正常结束处理。
    cleanup()
    process.exit(0)
  }
}
