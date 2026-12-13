import test from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, buildSnapshot, createBoard, pruneBoard } from '../lib/board.mjs'

test('OpenClaw lifecycle events drive the board', () => {
  const board = createBoard()
  const base = { context: { sessionId: 's1', cwd: 'D:\\Project\\Demo\\app' } }
  applyEvent(board, 'SessionStart', base)
  assert.equal(buildSnapshot(board).sessions.length, 0)
  applyEvent(board, 'Running', { ...base, context: { ...base.context, prompt: '实现登录页' } })
  const running = buildSnapshot(board)
  assert.equal(running.sessions.length, 1)
  assert.equal(running.sessions[0].state, 'running')
  assert.equal(running.sessions[0].project, 'app')
  assert.equal(running.sessions[0].session, '实现登录页')
  applyEvent(board, 'Done', base)
  assert.equal(buildSnapshot(board).sessions[0].state, 'done')
  applyEvent(board, 'Error', base)
  assert.equal(buildSnapshot(board).sessions[0].state, 'error')
  applyEvent(board, 'End', base)
  assert.equal(buildSnapshot(board).sessions.length, 0)
})

test('OpenClaw keeps the first prompt and truncates to 11 characters', () => {
  const board = createBoard()
  const base = { context: { sessionId: 's2', cwd: 'D:\\Project\\Demo\\app' } }
  applyEvent(board, 'Running', { ...base, context: { ...base.context, prompt: '这是第一段真正的用户输入，应该被截断' } })
  applyEvent(board, 'Running', { ...base, context: { ...base.context, prompt: '第二段不应该覆盖' } })
  assert.equal(buildSnapshot(board).sessions[0].session, '这是第一段真正的用户输')
})

test('OpenClaw typed hook context supplies the session identity', () => {
  const board = createBoard()
  applyEvent(board, 'SessionStart', {}, {
    sessionKey: 'agent:main:dashboard:abc',
    workspaceDir: 'D:\\Project\\Demo\\app',
  })
  applyEvent(board, 'Running', { prompt: '实现登录页' }, {
    sessionKey: 'agent:main:dashboard:abc',
    workspaceDir: 'D:\\Project\\Demo\\app',
  })
  const sessions = buildSnapshot(board).sessions
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].project, 'app')
  assert.equal(sessions[0].session, '实现登录页')
})

test('OpenClaw session title wins over the first prompt', () => {
  const board = createBoard()
  const base = { context: { sessionId: 's3', cwd: 'D:\\Project\\Demo\\app', session_title: '登录页布局' } }
  applyEvent(board, 'Running', { ...base, context: { ...base.context, prompt: '实现登录页' } })
  assert.equal(buildSnapshot(board).sessions[0].session, '登录页布局')
  assert.equal(buildSnapshot(board).source, 'OpenClaw')
})

test('finished sessions expire so the eight-row device pool does not stay full', () => {
  const board = createBoard()
  const base = { context: { sessionId: 's4', cwd: 'D:\\Project\\Demo\\app' } }
  applyEvent(board, 'Running', { ...base, context: { ...base.context, prompt: '旧任务' } })
  applyEvent(board, 'Done', base)
  // 通过公开的 board.sessions 映射回写时间，不依赖内部容器类型。
  const session = Object.values(board.sessions)[0]
  session.updatedAt = Date.now() - 16 * 60 * 1000
  assert.equal(pruneBoard(board), true)
  assert.equal(buildSnapshot(board).sessions.length, 0)
})
