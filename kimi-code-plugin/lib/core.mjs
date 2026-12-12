import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const kimiHome = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code')
export const dataDir = process.env.AGENT_NOTICE_HOME || path.join(kimiHome, 'agent-notice')
export const configPath = path.join(dataDir, 'config.json')
export const statePath = path.join(dataDir, 'state.json')
export const lockPath = path.join(dataDir, 'state.lock')
export const daemonLockPath = path.join(dataDir, 'daemon.lock')
export const daemonPidPath = path.join(dataDir, 'daemon.pid')
export const daemonVersionPath = path.join(dataDir, 'daemon.version')
export const daemonPath = path.join(pluginRoot, 'daemon.mjs')
export const onboardingMarkerPath = path.join(dataDir, 'onboarding.json')

const SESSION_RETENTION_MS = 15 * 60 * 1000
const RUNNING_STALE_MS = 10 * 60 * 1000
const LOCK_STALE_MS = 10 * 1000
const LOCK_WAIT_MS = 2000
const BOARD_MAX_SESSIONS = 8
const SESSION_LABEL_MAX = 11
const PROJECT_LABEL_MAX = 14
const DEVICE_TIMEOUT_MS = 2000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function ensureDataDir() {
  fs.mkdirSync(dataDir, { recursive: true })
}

export function pluginStillInstalled() {
  if (!fs.existsSync(path.join(pluginRoot, 'kimi.plugin.json'))) return false
  const installedPath = path.join(kimiHome, 'plugins', 'installed.json')
  const managed = pluginRoot.split(path.sep).includes('managed')
  if (!fs.existsSync(installedPath)) return !managed
  try {
    const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'))
    const entry = Array.isArray(installed.plugins)
      ? installed.plugins.find((plugin) => plugin?.id === 'agent-notice')
      : null
    if (!entry) return false
    return entry.enabled !== false
  } catch {
    return false
  }
}

export function daemonIdentity() {
  let version = '0'
  try {
    version = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'kimi.plugin.json'), 'utf8')).version || '0'
  } catch {}
  let installedAt = ''
  try {
    const installed = JSON.parse(fs.readFileSync(path.join(kimiHome, 'plugins', 'installed.json'), 'utf8'))
    const entry = Array.isArray(installed.plugins)
      ? installed.plugins.find((plugin) => plugin?.id === 'agent-notice')
      : null
    installedAt = entry?.installedAt || ''
  } catch {}
  return `${version}:${installedAt}`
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

function textValue(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    return value.map(textValue).filter(Boolean).join('')
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'content', 'parts', 'blocks', 'segments', 'value', 'prompt', 'message', 'title', 'label']) {
      if (key in value) {
        const text = textValue(value[key])
        if (text) return text
      }
    }
  }
  return ''
}

function cleanLabel(value) {
  return textValue(value)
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
  const name = cwd ? path.basename(cwd) : ''
  return clampChars(name || '未命名', PROJECT_LABEL_MAX)
}

function readSessionTitle(id) {
  if (!id) return ''
  const root = path.join(kimiHome, 'sessions')
  try {
    for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const file = path.join(root, workspace.name, id, 'state.json')
      try {
        const state = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (state?.id === id && typeof state.title === 'string') return state.title
      } catch {}
    }
  } catch {}
  return ''
}

function sessionId(payload) {
  return typeof payload?.session_id === 'string' ? payload.session_id : ''
}

export function normalizeDeviceUrl(value) {
  let raw = String(value ?? '').trim()
  if (!raw) throw new Error('device URL is required')
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('device URL must start with http:// or https://')
  }
  if (!url.port) url.port = '8080'
  url.hash = ''
  url.search = ''
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

export function loadConfig() {
  let stored = {}
  try {
    stored = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    stored = {}
  }
  const deviceUrl = process.env.AGENT_NOTICE_DEVICE_URL || stored.deviceUrl
  if (!deviceUrl) return null
  try {
    return {
      deviceUrl: normalizeDeviceUrl(deviceUrl),
      token: process.env.AGENT_NOTICE_TOKEN || (typeof stored.token === 'string' ? stored.token : ''),
    }
  } catch {
    return null
  }
}

export function saveConfig(config) {
  ensureDataDir()
  const temp = `${configPath}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, configPath)
}

export function clearConfig() {
  fs.rmSync(configPath, { force: true })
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

function looksLikeInjectedPrompt(value) {
  return /^You are\b/i.test(String(value ?? ''))
}

function isUserTurn(payload) {
  const origin = payload?.origin_kind
  return origin == null || origin === '' || origin === 'user'
}

function labelFromPayload(payload, event, stateTitle = '') {
  const title = cleanLabel(stateTitle) || cleanLabel(payload?.session_title ?? payload?.title)
  if (title && !looksLikeInjectedPrompt(title)) {
    return { label: clampChars(title, SESSION_LABEL_MAX), source: 'title' }
  }
  const promptAllowed = event === 'UserPromptSubmit' ||
    (event === 'TurnStarted' && isUserTurn(payload))
  const prompt = promptAllowed
    ? cleanLabel(payload?.prompt ?? payload?.user_prompt ?? payload?.prompt_text)
    : ''
  if (prompt) return { label: clampChars(prompt, SESSION_LABEL_MAX), source: 'prompt' }
  return null
}

export function applyHook(state, payload) {
  const id = sessionId(payload)
  if (!id) return
  const event = payload?.hook_event_name

  if (event === 'SessionEnd') {
    delete state.sessions[id]
    return
  }

  const now = Date.now()
  let session = state.sessions[id]
  if (!session) {
    session = {
      id,
      project: projectName(payload),
      session: '',
      labelSource: '',
      state: 'idle',
      updatedAt: now,
    }
    state.sessions[id] = session
  }

  session.project = projectName(payload) !== '未命名'
    ? projectName(payload)
    : (session.project || '未命名')
  session.updatedAt = now

  const label = labelFromPayload(payload, event, readSessionTitle(id))
  if (label && (!session.labelSource || session.labelSource === 'id' ||
    (label.source === 'title' && session.labelSource !== 'title'))) {
    session.session = label.label
    session.labelSource = label.source
  }
  if (!session.session) {
    session.session = `#${id.slice(0, 8)}`
    session.labelSource = 'id'
  }

  switch (event) {
    case 'SessionStart':
      session.state = 'idle'
      break
    case 'TurnStarted':
      session.state = 'running'
      break
    case 'Stop':
      session.state = 'done'
      break
    case 'StopFailure':
      session.state = 'error'
      break
    case 'Interrupt':
      session.state = 'idle'
      break
    case 'SessionHeartbeat':
      break
    case 'UserPromptSubmit':
      break
    default:
      break
  }
}

export function refreshSessionTitles(state) {
  for (const session of Object.values(state.sessions ?? {})) {
    if (!session || typeof session !== 'object') continue
    const title = cleanLabel(readSessionTitle(session.id))
    if (!title || looksLikeInjectedPrompt(title)) continue
    session.session = clampChars(title, SESSION_LABEL_MAX)
    session.labelSource = 'title'
  }
}

function stateRank(value) {
  if (value === 'running') return 0
  if (value === 'error') return 1
  if (value === 'done') return 2
  return 3
}

export function buildSessions(state) {
  const now = Date.now()
  const sessions = Object.values(state.sessions).filter((session) => {
    if (!session || typeof session !== 'object') return false
    if (session.state === 'idle') return false
    const age = now - (Number(session.updatedAt) || 0)
    if (session.state === 'running') return age <= RUNNING_STALE_MS
    return age <= SESSION_RETENTION_MS
  })

  const groups = new Map()
  for (const session of sessions) {
    if (!groups.has(session.project)) groups.set(session.project, [])
    groups.get(session.project).push(session)
  }

  const ordered = [...groups.entries()]
    .map(([project, list]) => {
      list.sort((left, right) =>
        stateRank(left.state) - stateRank(right.state) ||
        (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0))
      return {
        project,
        list,
        rank: stateRank(list[0].state),
        latest: Number(list[0].updatedAt) || 0,
      }
    })
    .sort((left, right) => left.rank - right.rank || right.latest - left.latest)

  const flat = []
  for (const group of ordered) {
    for (const session of group.list) {
      flat.push({
        id: session.id,
        project: session.project,
        session: session.session,
        state: session.state,
      })
    }
  }
  return flat.slice(0, BOARD_MAX_SESSIONS)
}

export async function pushBoard(state, config = loadConfig()) {
  if (!config) return { skipped: true }
  const sessions = buildSessions(state)
  const counts = { running: 0, done: 0, error: 0, idle: 0, total: sessions.length }
  for (const session of sessions) {
    if (counts[session.state] !== undefined) counts[session.state] += 1
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEVICE_TIMEOUT_MS)
  try {
    const response = await fetch(`${config.deviceUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.token ? { 'X-Passport-Token': config.token } : {}),
      },
      body: JSON.stringify({ kind: 'session-board', source: 'Kimi Code', sessions, counts }),
      signal: controller.signal,
    })
    const text = await response.text()
    return { ok: response.ok, status: response.status, body: text }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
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
  if (!loadConfig()) return false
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
    const child = spawn(process.execPath, [daemonPath], {
      cwd: dataDir,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        KIMI_CODE_HOME: kimiHome,
        AGENT_NOTICE_HOME: dataDir,
      },
    })
    child.unref()
    fs.writeFileSync(daemonPidPath, String(child.pid))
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
