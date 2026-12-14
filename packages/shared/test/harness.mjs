// packages/shared/test/harness.mjs
//
// 行为快照骨架（P0）：用同一组宿主无关的看板用例，跑**当前各宿主实现**，
// 把结果录成 golden。重构之后同一份用例必须产出同样结果，任何差异都会显式暴露。
//
// 这里不引入新的实现，只做「翻译 + 归一化」，所以 P0 阶段不改动任何宿主行为。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const repoRoot = path.resolve(here, '..', '..', '..')
export const casesPath = path.join(repoRoot, 'packages', 'conformance', 'board-cases.json')

const realNow = Date.now
let frozenAt = null

function fakeNow() {
  return frozenAt ?? realNow.call(Date)
}

export function freezeClock(ms) {
  frozenAt = ms
  Date.now = fakeNow
}

export function unfreezeClock() {
  frozenAt = null
  Date.now = realNow
}

export function loadCases() {
  return JSON.parse(fs.readFileSync(casesPath, 'utf8'))
}

/** 只保留跨宿主可比的四个字段，与固件 agent_notify_session_t 对齐。 */
function normalizeSessions(sessions) {
  return (sessions ?? []).map((session) => ({
    id: session.id,
    project: session.project,
    session: session.session,
    state: session.state,
  }))
}

function makeTempHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-notice-${prefix}-`))
}

// ---------------------------------------------------------------- OpenClaw

async function loadOpenclaw() {
  const mod = await import(pathToFileURL(path.join(repoRoot, 'openclaw-plugin', 'lib', 'board.mjs')).href)
  return mod
}

const OPENCLAW_EVENTS = {
  start: 'SessionStart',
  run: 'Running',
  done: 'Done',
  error: 'Error',
  end: 'End',
}

function runOpenclawCase(board, applyEvent, buildSnapshot, caseDef, base, pruneBoard) {
  for (const step of caseDef.steps) {
    const eventName = OPENCLAW_EVENTS[step.type]
    // OpenClaw 没有 "回到 idle" 这类事件，记成 unsupported 而不是伪造等价物。
    if (!eventName) return { supported: false, reason: `no event for step type "${step.type}"` }
    freezeClock(base + step.at)
    const event = {}
    if (step.prompt) event.prompt = step.prompt
    if (step.title) event.session_title = step.title
    applyEvent(board, eventName, event, { sessionKey: step.id, workspaceDir: step.cwd })
  }
  freezeClock(base + (caseDef.snapshotAt ?? 0))
  // 与 pushSnapshot 的真实顺序一致：先清理过期会话，再取快照。
  pruneBoard(board)
  return { supported: true, snapshot: buildSnapshot(board) }
}

// ----------------------------------------------------------- Kimi / Claude

// Kimi 与 Claude 的 hook 事件名**已经漂移**了：Kimi 用 TurnStarted 表示开跑，
// Claude 用 UserPromptSubmit。P2 统一之前，这里如实各用各的词汇。
const KIMI_EVENTS = {
  start: 'SessionStart',
  run: 'TurnStarted',
  done: 'Stop',
  error: 'StopFailure',
  idle: 'Interrupt',
  end: 'SessionEnd',
}

const CLAUDE_EVENTS = {
  start: 'SessionStart',
  run: 'UserPromptSubmit',
  done: 'Stop',
  error: 'StopFailure',
  idle: 'Interrupt',
  end: 'SessionEnd',
}

// Codex 只有这四个生命周期事件：没有单独的错误事件，也没有 SessionEnd。
const CODEX_EVENTS = {
  start: 'SessionStart',
  run: 'UserPromptSubmit',
  done: 'Stop',
  idle: 'Interrupt',
}

async function loadKimiFamily(host) {
  const pluginDir = host === 'kimi' ? 'kimi-code-plugin' : 'claude-code-plugin'
  return import(pathToFileURL(path.join(repoRoot, pluginDir, 'lib', 'core.mjs')).href)
}

function runKimiFamilyCase(core, caseDef, base, events) {
  const state = { version: 1, updatedAt: 0, sessions: {} }
  for (const step of caseDef.steps) {
    const hookEvent = events[step.type]
    if (!hookEvent) return { supported: false, reason: `no hook event for step type "${step.type}"` }
    freezeClock(base + step.at)
    const payload = { hook_event_name: hookEvent, session_id: step.id, cwd: step.cwd }
    if (step.prompt) payload.prompt = step.prompt
    if (step.title) payload.session_title = step.title
    core.applyHook(state, payload)
  }
  freezeClock(base + (caseDef.snapshotAt ?? 0))
  return { supported: true, snapshot: { sessions: core.buildSessions(state) } }
}

// ------------------------------------------------------------------- runner

export async function runAll() {
  const { baseTimeMs, cases } = loadCases()
  const openclaw = await loadOpenclaw()

  // Kimi / Claude 的模块在 import 期就会解析 home 路径，所以先隔离环境再加载。
  const kimiHome = makeTempHome('kimi')
  const claudeHome = makeTempHome('claude')
  const codexHome = makeTempHome('codex')
  const previous = {
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
    AGENT_NOTICE_HOME: process.env.AGENT_NOTICE_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA,
    CODEX_HOME: process.env.CODEX_HOME,
  }
  process.env.KIMI_CODE_HOME = kimiHome
  process.env.AGENT_NOTICE_HOME = path.join(kimiHome, 'agent-notice')
  process.env.CLAUDE_CONFIG_DIR = claudeHome
  process.env.CLAUDE_PLUGIN_DATA = path.join(claudeHome, 'agent-notice')

  try {
    const kimi = await loadKimiFamily('kimi')
    const claude = await loadKimiFamily('claude')
    process.env.CODEX_HOME = codexHome
    process.env.AGENT_NOTICE_HOME = path.join(codexHome, 'agent-notice')
    const codex = await import(pathToFileURL(path.join(repoRoot, 'codex-plugin', 'lib', 'core.mjs')).href)

    const result = { openclaw: {}, kimi: {}, claude: {}, codex: {} }
    for (const caseDef of cases) {
      result.openclaw[caseDef.name] = normalizeResult(
        runOpenclawCase(openclaw.createBoard(), openclaw.applyEvent, openclaw.buildSnapshot, caseDef, baseTimeMs, openclaw.pruneBoard),
      )
      result.kimi[caseDef.name] = normalizeResult(runKimiFamilyCase(kimi, caseDef, baseTimeMs, KIMI_EVENTS))
      result.claude[caseDef.name] = normalizeResult(runKimiFamilyCase(claude, caseDef, baseTimeMs, CLAUDE_EVENTS))
      result.codex[caseDef.name] = normalizeResult(runKimiFamilyCase(codex, caseDef, baseTimeMs, CODEX_EVENTS))
    }
    return result
  } finally {
    unfreezeClock()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(kimiHome, { recursive: true, force: true })
    fs.rmSync(claudeHome, { recursive: true, force: true })
    fs.rmSync(codexHome, { recursive: true, force: true })
  }
}

function normalizeResult(result) {
  if (!result.supported) return { supported: false, reason: result.reason }
  return { supported: true, sessions: normalizeSessions(result.snapshot.sessions) }
}
