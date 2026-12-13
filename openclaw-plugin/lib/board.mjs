const SESSION_LABEL_MAX = 11
const PROJECT_LABEL_MAX = 14
const RUNNING_STALE_MS = 2 * 60 * 60 * 1000
const FINISHED_RETENTION_MS = 15 * 60 * 1000
const IDLE_RETENTION_MS = 60 * 60 * 1000

function cleanText(value) {
  if (Array.isArray(value)) {
    return value.map(cleanText).filter(Boolean).join(' ')
  }
  if (value && typeof value === 'object') {
    return cleanText(value.text ?? value.content ?? value.message ?? '')
  }
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function clampChars(value, max) {
  return Array.from(cleanText(value)).slice(0, max).join('')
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

function titleOf(event, ctx) {
  const merged = unwrap(event, ctx)
  return cleanText(merged.session_title ?? merged.sessionTitle ?? merged.title)
}

function promptOf(event, ctx) {
  const merged = unwrap(event, ctx)
  return cleanText(merged.prompt ?? merged.userPrompt ?? merged.user_prompt ?? merged.message)
}

function labelOf(event, ctx, current) {
  const title = titleOf(event, ctx)
  if (title) return { label: clampChars(title, SESSION_LABEL_MAX), source: 'title' }
  const prompt = promptOf(event, ctx)
  if (prompt && (!current?.labelSource || current.labelSource === 'id')) {
    return { label: clampChars(prompt, SESSION_LABEL_MAX), source: 'prompt' }
  }
  return null
}

export function createBoard() {
  return { sessions: new Map() }
}

export function pruneBoard(board, now = Date.now()) {
  let changed = false
  for (const [id, session] of board.sessions) {
    const age = now - (Number(session.updatedAt) || 0)
    const expired = (session.state === 'running' && age > RUNNING_STALE_MS) ||
      ((session.state === 'done' || session.state === 'error') && age > FINISHED_RETENTION_MS) ||
      (session.state === 'idle' && age > IDLE_RETENTION_MS)
    if (expired) {
      board.sessions.delete(id)
      changed = true
    }
  }
  return changed
}

export function applyEvent(board, eventName, event, ctx) {
  const id = sessionId(event, ctx)
  if (!id) return
  const now = Date.now()

  if (eventName === 'End') {
    board.sessions.delete(id)
    return
  }

  let session = board.sessions.get(id)
  if (!session) {
    session = { id, project: '未命名', session: '', labelSource: '', state: 'idle', updatedAt: now }
    board.sessions.set(id, session)
  }

  const project = projectName(event, ctx)
  if (project) session.project = project

  const label = labelOf(event, ctx, session)
  if (label) {
    session.session = label.label
    session.labelSource = label.source
  }
  if (!session.session) {
    session.session = `#${id.slice(0, 8)}`
    session.labelSource = 'id'
  }
  session.updatedAt = now

  if (eventName === 'SessionStart') session.state = 'idle'
  else if (eventName === 'Running') session.state = 'running'
  else if (eventName === 'Done') session.state = 'done'
  else if (eventName === 'Error') session.state = 'error'
}

export function buildSnapshot(board) {
  const sessions = [...board.sessions.values()]
    .filter((session) => session.state !== 'idle')
    .map(({ labelSource, ...session }) => session)
  const counts = { running: 0, done: 0, error: 0, idle: 0 }
  for (const session of sessions) {
    if (session.state in counts) counts[session.state] += 1
  }
  return { source: 'OpenClaw', sessions, counts }
}
