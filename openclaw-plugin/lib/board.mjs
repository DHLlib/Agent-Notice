const SESSION_LABEL_MAX = 11
const PROJECT_LABEL_MAX = 14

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

function unwrap(event) {
  return event?.context && typeof event.context === 'object' ? event.context : (event ?? {})
}

function sessionId(event) {
  const ctx = unwrap(event)
  return String(
    ctx.sessionId ?? ctx.session_id ?? ctx.session?.id ?? ctx.session_key ??
    ctx.sessionKey ?? ctx.threadId ?? ctx.thread_id ?? '',
  )
}

function projectName(event) {
  const ctx = unwrap(event)
  const cwd = String(ctx.cwd ?? ctx.workingDirectory ?? ctx.workspaceDir ??
    ctx.session?.cwd ?? ctx.session?.workspaceDir ?? '')
  if (!cwd) return ''
  const parts = cwd.replace(/[\\/]+$/, '').split(/[\\/]+/)
  return clampChars(parts[parts.length - 1] || '', PROJECT_LABEL_MAX)
}

function titleOf(event) {
  const ctx = unwrap(event)
  return cleanText(ctx.session_title ?? ctx.sessionTitle ?? ctx.title)
}

function promptOf(event) {
  const ctx = unwrap(event)
  return cleanText(ctx.prompt ?? ctx.userPrompt ?? ctx.user_prompt ?? ctx.message)
}

function labelOf(event, current) {
  const title = titleOf(event)
  if (title) return { label: clampChars(title, SESSION_LABEL_MAX), source: 'title' }
  const prompt = promptOf(event)
  if (prompt && (!current?.labelSource || current.labelSource === 'id')) {
    return { label: clampChars(prompt, SESSION_LABEL_MAX), source: 'prompt' }
  }
  return null
}

export function createBoard() {
  return { sessions: new Map() }
}

export function applyEvent(board, eventName, event) {
  const id = sessionId(event)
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

  const project = projectName(event)
  if (project) session.project = project

  const label = labelOf(event, session)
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
