import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  applyEvent as applyBoardEvent,
  buildSnapshot as buildBoardSnapshot,
  projectLabel,
  pruneBoard,
} from '../shared/board.mjs'
import { loadActiveDeviceConfig } from '../shared/host-config.mjs'
import { hostMigrationReported, runMigration } from '../shared/migration.mjs'
import { createBoardPusher, normalizeDeviceUrl } from '../shared/protocol.mjs'
import { launchBackground } from './background.mjs'

export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
export const dataDir = process.env.AGENT_NOTICE_HOME || path.join(codexHome, 'agent-notice')
// 旧版宿主私有配置路径；只作为迁移输入保留，不再由新版写入。
export const configPath = path.join(dataDir, 'config.json')
export const statePath = path.join(dataDir, 'state.json')
export const lockPath = path.join(dataDir, 'state.lock')
export const daemonLockPath = path.join(dataDir, 'daemon.lock')
export const daemonPidPath = path.join(dataDir, 'daemon.pid')
export const daemonVersionPath = path.join(dataDir, 'daemon.version')
export const daemonPath = path.join(pluginRoot, 'daemon.mjs')
export const onboardingMarkerPath = path.join(dataDir, 'onboarding.json')

const LOCK_STALE_MS = 10 * 1000
const LOCK_WAIT_MS = 2000
const SESSION_LABEL_MAX = 11
const PROJECT_LABEL_MAX = 14

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// 后台子进程需要的环境：Codex 的 WMI 启动方式不会继承 hook 的环境变量，必须显式传入。
// 只允许必要项，避免把任意环境变量写进临时 wrapper；token 会在 wrapper 启动后立即删除。
const BACKGROUND_ENV_KEYS = [
  'CODEX_HOME',
  'AGENT_NOTICE_HOME',
  'AGENT_NOTICE_CONFIG',
  'AGENT_NOTICE_STATE_DIR',
  'AGENT_NOTICE_DEVICE_URL',
  'AGENT_NOTICE_TOKEN',
  'AGENT_NOTICE_NO_OPEN',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PATH',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'USERNAME',
  'USERDOMAIN',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'KIMI_CODE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_DATA',
  'OPENCLAW_HOME',
  'HERMES_HOME',
  'XDG_CONFIG_HOME',
]

export function pluginEnv() {
  const env = { CODEX_HOME: codexHome, AGENT_NOTICE_HOME: dataDir }
  const wanted = new Set(BACKGROUND_ENV_KEYS)
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (wanted.has(key) || wanted.has(key.toUpperCase())) env[key] = value
  }
  return env
}

function ensureDataDir() {
  fs.mkdirSync(dataDir, { recursive: true })
}

export function pluginStillInstalled() {
  return fs.existsSync(path.join(pluginRoot, 'package.json'))
}

export function daemonIdentity() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
    return manifest.version || '0'
  } catch {
    return '0'
  }
}

function stopDaemon(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {}
  } else {
    try { process.kill(pid) } catch {}
  }
}

function clampChars(value, maxChars) {
  return Array.from(String(value ?? '')).slice(0, maxChars).join('')
}

function labelText(value) {
  return String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim() ?? ''
}

function projectName(payload) {
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : ''
  // 按两种分隔符切分：Windows 路径在 Linux 上也能取到同一段末节。
  const name = cwd ? projectLabel(cwd) : ''
  return clampChars(name || '未命名', PROJECT_LABEL_MAX)
}

function sessionId(payload) {
  return typeof payload?.session_id === 'string' ? payload.session_id : ''
}

export { normalizeDeviceUrl }

// 每次调用都重新读取共享配置（~/.ai-passport.json 的 active 设备或完整 env 覆盖）。
export function loadConfig() {
  return loadActiveDeviceConfig()
}

export async function migrateHostConfigs({ retry = false } = {}) {
  if (!retry && hostMigrationReported('codex')) return { status: 'skipped' }
  return runMigration({ host: 'codex', retry })
}

export function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') {
      return { version: 1, updatedAt: 0, sessions: {} }
    }
    return { version: 1, updatedAt: Number(parsed.updatedAt) || 0, sessions: parsed.sessions }
  } catch {
    return { version: 1, updatedAt: 0, sessions: {} }
  }
}

function saveState(state) {
  ensureDataDir()
  const temp = `${statePath}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, statePath)
}

async function acquireLock() {
  ensureDataDir()
  const started = Date.now()
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      fs.writeFileSync(fd, String(process.pid))
      return () => {
        try { fs.closeSync(fd) } catch {}
        fs.rmSync(lockPath, { force: true })
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs
        if (age > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true })
          continue
        }
      } catch {}
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error('state lock timeout')
      await sleep(50)
    }
  }
}

export async function withState(mutator) {
  const release = await acquireLock()
  try {
    const state = loadState()
    await mutator(state)
    state.updatedAt = Date.now()
    saveState(state)
    return state
  } finally {
    release()
  }
}

// Codex 的 hook 名 → 统一事件类型。省略 type 表示只刷新时间与标签。
const HOOK_EVENT_TYPES = {
  SessionStart: 'idle',
  UserPromptSubmit: 'running',
  Stop: 'done',
  Interrupt: 'idle',
}

export function applyHook(state, payload) {
  const id = sessionId(payload)
  if (!id) return
  const event = payload?.hook_event_name
  const current = state.sessions[id]
  const project = projectName(payload)

  const prompt = event === 'UserPromptSubmit' || event === 'Stop'
    ? labelText(payload?.prompt)
    : ''
  const label = prompt ? clampChars(prompt, SESSION_LABEL_MAX) : null
  // 已有标题就不被后来的 prompt 覆盖；id 兜底的占位符则允许升级成真实标题。
  const takeLabel = label && (!current?.labelSource || current.labelSource === 'id')

  // 状态机、标签落库与时间戳统一走 shared，索引与排序规则和固件一致。
  applyBoardEvent(state, {
    id,
    type: HOOK_EVENT_TYPES[event],
    project: project && project !== '未命名' ? project : undefined,
    label: takeLabel ? label : undefined,
    labelSource: takeLabel ? 'prompt' : undefined,
    at: Date.now(),
  })
}

export function refreshSessionTitles() {
  // Codex hooks do not expose a session title store; labels come from the first prompt.
}

export function buildSessions(state) {
  // 过期清理 + 排序 + 截断都由 shared 负责，与固件 agent_board 的规则一致。
  pruneBoard(state, Date.now())
  return buildBoardSnapshot(state, {}).sessions
}

const pushBoardSnapshot = createBoardPusher({ source: 'Codex' })

export async function pushBoard(state, config = loadConfig()) {
  if (!config) return { skipped: true }
  return pushBoardSnapshot(config, buildSessions(state))
}

function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function ensureDaemon() {
  const identity = daemonIdentity()
  let oldPid = 0
  try {
    oldPid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
    if (isAlive(oldPid)) {
      let runningIdentity = ''
      try { runningIdentity = fs.readFileSync(daemonVersionPath, 'utf8').trim() } catch {}
      if (runningIdentity === identity) return false
      stopDaemon(oldPid)
    }
  } catch {}

  for (const file of [daemonPidPath, daemonLockPath, daemonVersionPath]) {
    try { fs.rmSync(file, { force: true }) } catch {}
  }

  ensureDataDir()
  let lockFd
  try {
    lockFd = fs.openSync(daemonLockPath, 'wx')
    fs.writeFileSync(lockFd, String(process.pid))
  } catch (error) {
    if (error?.code !== 'EEXIST') return false
    try {
      const age = Date.now() - fs.statSync(daemonLockPath).mtimeMs
      const pid = Number(fs.readFileSync(daemonPidPath, 'utf8'))
      if (age > 30000 && !isAlive(pid)) {
        fs.rmSync(daemonLockPath, { force: true })
        fs.rmSync(daemonPidPath, { force: true })
      }
    } catch {}
    return false
  }

  try {
    fs.writeFileSync(daemonVersionPath, identity)
    const launched = launchBackground({
      name: 'daemon',
      scriptPath: daemonPath,
      directory: dataDir,
      env: pluginEnv(),
    })
    if (!launched) {
      fs.rmSync(daemonLockPath, { force: true })
      fs.rmSync(daemonPidPath, { force: true })
      fs.rmSync(daemonVersionPath, { force: true })
      return false
    }
    if (process.platform === 'win32') {
      // WMI 启动的是 cmd 包装进程，真正的 node 进程会自己写 daemon.pid；
      // 等它出现再释放锁，避免紧接着的 hook 再拉一个 daemon。
      for (let index = 0; index < 30; index += 1) {
        if (fs.existsSync(daemonPidPath)) break
        sleepSync(100)
      }
    } else {
      fs.writeFileSync(daemonPidPath, String(launched))
    }
    return true
  } catch {
    fs.rmSync(daemonLockPath, { force: true })
    fs.rmSync(daemonPidPath, { force: true })
    fs.rmSync(daemonVersionPath, { force: true })
    return false
  } finally {
    try { fs.closeSync(lockFd) } catch {}
  }
}

export function readStdin() {
  return new Promise((resolve, reject) => {
    let input = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { input += chunk })
    process.stdin.on('end', () => resolve(input))
    process.stdin.on('error', reject)
  })
}
