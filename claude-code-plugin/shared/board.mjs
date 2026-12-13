// packages/shared/src/board.mjs
//
// 多来源会话看板的唯一实现，语义对齐固件 main/agent_board.c：
// - idle 永不上屏
// - 排序：项目优先级 → source → project → 状态优先级 → session → id
// - 上限：每来源 8 条、整板 12 条（固件 AGENT_NOTIFY_SOURCE_SESSIONS / AGENT_NOTIFY_SESSION_MAX）
//
// 与固件的差别只有一处：固件靠 20 秒来源 TTL 淘汰整条来源，宿主侧则保留
// 「已完成」会话一段时间再丢弃，否则任务结束后看板会立刻变空。

export const SESSION_LABEL_MAX = 11
export const PROJECT_LABEL_MAX = 14
export const SOURCE_SESSIONS_MAX = 8
export const BOARD_MAX_SESSIONS = 12

// 运行中的会话可能长达数小时，保留窗口要宽；完成/失败只需要留一会儿。
export const RUNNING_RETENTION_MS = 2 * 60 * 60 * 1000
export const FINISHED_RETENTION_MS = 15 * 60 * 1000

const STATE_RANK = { running: 0, error: 1, done: 2, idle: 3 }

export function createBoardState() {
  return { sessions: {} }
}

export function stateRank(state) {
  return STATE_RANK[state] ?? 3
}

/** 处理一次会话事件。type ∈ idle | running | done | error | end；省略 type 表示只刷新时间与标签。 */
export function applyEvent(board, { id, type, project, label, labelSource, at = Date.now() }) {
  if (!board || !id) return
  if (type === 'end') {
    delete board.sessions[id]
    return
  }

  let session = board.sessions[id]
  if (!session) {
    session = {
      id,
      project: project || '未命名',
      session: '',
      labelSource: '',
      state: 'idle',
      updatedAt: at,
    }
    board.sessions[id] = session
  }

  if (project) session.project = project
  if (label) {
    session.session = label
    session.labelSource = labelSource || 'prompt'
  }
  if (!session.session) {
    session.session = `#${id.slice(0, 8)}`
    session.labelSource = 'id'
  }
  session.updatedAt = at
  if (type) session.state = type
}

/** 丢弃超期会话：运行中 2 小时、完成/失败 15 分钟、idle 立即不再保留。 */
export function pruneBoard(board, now = Date.now()) {
  if (!board?.sessions) return
  for (const [id, session] of Object.entries(board.sessions)) {
    if (!session || typeof session !== 'object') {
      delete board.sessions[id]
      continue
    }
    const age = now - (Number(session.updatedAt) || 0)
    if (session.state === 'idle') {
      delete board.sessions[id]
      continue
    }
    const limit = session.state === 'running' ? RUNNING_RETENTION_MS : FINISHED_RETENTION_MS
    if (age > limit) delete board.sessions[id]
  }
}

/**
 * 生成上屏快照。排序与固件一致：先按项目优先级分组，
 * 组内按状态 → session → id 稳定排序。
 */
export function buildSnapshot(board, { source, now = Date.now() } = {}) {
  const live = Object.values(board?.sessions ?? {}).filter(
    (session) => session && typeof session === 'object' && session.state !== 'idle',
  )

  // 每个项目组的优先级取组内最高（数值最小）的状态，和固件 build_project_ranks 一致。
  const projectRank = new Map()
  for (const session of live) {
    const key = `${session.project}\u0000${session.source ?? ''}`
    const rank = stateRank(session.state)
    const current = projectRank.get(key)
    if (current === undefined || rank < current) projectRank.set(key, rank)
  }

  live.sort((left, right) => {
    const leftRank = projectRank.get(`${left.project}\u0000${left.source ?? ''}`) ?? 3
    const rightRank = projectRank.get(`${right.project}\u0000${right.source ?? ''}`) ?? 3
    if (leftRank !== rightRank) return leftRank - rightRank
    if ((left.source ?? '') !== (right.source ?? '')) return (left.source ?? '').localeCompare(right.source ?? '')
    if (left.project !== right.project) return left.project.localeCompare(right.project)
    if (stateRank(left.state) !== stateRank(right.state)) return stateRank(left.state) - stateRank(right.state)
    if (left.session !== right.session) return left.session.localeCompare(right.session)
    return String(left.id).localeCompare(String(right.id))
  })

  // 每来源再截到 8 条，避免固件侧静默丢弃。
  const perSource = new Map()
  const sessions = []
  for (const session of live) {
    const key = session.source ?? source ?? ''
    const used = perSource.get(key) ?? 0
    if (used >= SOURCE_SESSIONS_MAX) continue
    perSource.set(key, used + 1)
    sessions.push({
      id: session.id,
      project: session.project,
      session: session.session,
      state: session.state,
    })
    if (sessions.length >= BOARD_MAX_SESSIONS) break
  }

  const counts = { running: 0, done: 0, error: 0, idle: 0 }
  for (const session of sessions) {
    if (session.state in counts) counts[session.state] += 1
  }
  return { source, sessions, counts }
}

/** 从宿主 payload 里取第一条可用文本，用于标题/提示词。 */
export function cleanLabel(value) {
  if (value == null) return ''
  if (typeof value === 'string') {
    return value.split('\n').map((line) => line.trim()).find(Boolean)?.replace(/\s+/g, ' ').trim() ?? ''
  }
  if (Array.isArray(value)) return cleanLabel(value[0])
  if (typeof value === 'object') return cleanLabel(value.text ?? value.content ?? value.message ?? '')
  return String(value)
}

export function clampChars(value, maxChars) {
  return Array.from(String(value ?? '')).slice(0, maxChars).join('')
}

export function projectLabel(cwd) {
  if (typeof cwd !== 'string' || !cwd) return ''
  const parts = cwd.split(/[\\/]+/).filter(Boolean)
  return clampChars(parts[parts.length - 1] ?? '', PROJECT_LABEL_MAX)
}
