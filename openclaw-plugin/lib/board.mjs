// openclaw-plugin/lib/board.mjs
//
// OpenClaw 侧只剩「宿主 payload → 统一事件」的翻译；状态机、排序、保留策略
// 全部来自 packages/shared/src/board.mjs（由 packages/shared/build.mjs 生成）。
import {
  applyEvent as applySharedEvent,
  buildSnapshot as buildSharedSnapshot,
  createBoardState,
  pruneBoard as pruneSharedBoard,
  PROJECT_LABEL_MAX,
  SESSION_LABEL_MAX,
  cleanLabel,
  clampChars,
} from '../shared/board.mjs'

const EVENT_TYPES = {
  SessionStart: 'idle',
  Running: 'running',
  Done: 'done',
  Error: 'error',
  End: 'end',
}

function unwrap(event, ctx) {
  const context = event?.context && typeof event.context === 'object' ? event.context : {}
  return { ...context, ...(ctx && typeof ctx === 'object' ? ctx : {}), ...(event ?? {}) }
}

function sessionId(event, ctx) {
  const merged = unwrap(event, ctx)
  return String(
    merged.sessionId ?? merged.session_id ?? merged.session?.id ?? merged.session_key ??
    merged.sessionKey ?? merged.threadId ?? merged.thread_id ?? '',
  )
}

function projectName(event, ctx) {
  const merged = unwrap(event, ctx)
  const cwd = String(merged.cwd ?? merged.workingDirectory ?? merged.workspaceDir ??
    merged.session?.cwd ?? merged.session?.workspaceDir ?? '')
  if (!cwd) return ''
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]+/)
  return clampChars(parts[parts.length - 1] || '', PROJECT_LABEL_MAX)
}

function labelOf(event, ctx, current) {
  const merged = unwrap(event, ctx)
  const title = cleanLabel(merged.session_title ?? merged.sessionTitle ?? merged.title)
  if (title) return { label: clampChars(title, SESSION_LABEL_MAX), source: 'title' }
  const prompt = cleanLabel(merged.prompt ?? merged.userPrompt ?? merged.user_prompt ?? merged.message)
  if (prompt && (!current?.labelSource || current.labelSource === 'id')) {
    return { label: clampChars(prompt, SESSION_LABEL_MAX), source: 'prompt' }
  }
  return null
}

export function createBoard() {
  return createBoardState()
}

export function pruneBoard(board, now = Date.now()) {
  const before = Object.keys(board.sessions).length
  pruneSharedBoard(board, now)
  return Object.keys(board.sessions).length !== before
}

export function applyEvent(board, eventName, event, ctx) {
  const id = sessionId(event, ctx)
  if (!id) return
  const type = EVENT_TYPES[eventName]
  if (!type) return

  const current = board.sessions[id]
  const label = type === 'end' ? null : labelOf(event, ctx, current)
  applySharedEvent(board, {
    id,
    type,
    project: projectName(event, ctx) || undefined,
    label: label?.label,
    labelSource: label?.source,
    at: Date.now(),
  })
}

export function buildSnapshot(board) {
  return buildSharedSnapshot(board, { source: 'OpenClaw' })
}
